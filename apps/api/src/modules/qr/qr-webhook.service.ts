import { Inject, Injectable } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { channelAccounts, conversations, Database, qrAccounts } from '../../db';
import { NotFoundError } from '../../errors';
import { InvalidContextError, TenantContext } from '../../tenant';
import { AttachmentsService } from '../attachments';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { adThumbnailOf, errorLabel, parseEvolutionWebhook, WebhookEventsJob, WebhookEventsService } from '../channels';
import { QrRoutesService } from '../organizations';
import { adInfoOf } from '../ad-referrals';
import { AdCreativesService } from '../ads';
import { RealtimeService } from '../realtime';
import { QrConnectionsService } from './qr-connections.service';
import { parsePresenceWebhook } from './qr-presence';
import { parseWahaWebhook, type ParsedWaha } from './waha-webhook';

/**
 * Entrada de los avisos de Evolution (M9.6, ADR-54/ADR-31). PÚBLICA: la credencial es el identificador opaco de la dirección + el token (que solo existe como hash). Un identificador o token
 * desconocido responde 404 uniforme. Con el aviso autenticado: (1) los cambios de la sesión se aplican de inmediato (la pantalla y los envíos dependen de ello); (2) los mensajes, estados y reacciones se
 * GUARDAN ya sin la `apikey` ni la dirección del webhook (con su token) que Evolution repite en cada evento, y se procesan después con el mismo motor de avisos que Meta; (3) el archivo que llega en base64
 * dentro del aviso se guarda aparte en el almacenamiento (clave temporal) y el aviso queda con su referencia: no se guardan megabytes en la tabla de avisos.
 */
@Injectable()
export class QrWebhookService {
  constructor(
    @Inject(QrRoutesService) private readonly routes: QrRoutesService,
    @Inject(Database) private readonly db: Database,
    @Inject(WebhookEventsService) private readonly events: WebhookEventsService,
    @Inject(QrConnectionsService) private readonly connections: QrConnectionsService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(WebhookEventsJob) private readonly drainer: WebhookEventsJob,
    @Inject(AdCreativesService) private readonly ads: AdCreativesService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async ingest(routeId: string, token: string | undefined, body: unknown, now = new Date()): Promise<void> {
    const route = token ? await this.routes.resolve(routeId, token, now) : null;
    if (!route) throw new NotFoundError();
    const stored = await TenantContext.run({ organizationId: route.organizationId }, () => this.handle(route.organizationId, route.channelAccountId, body, now));
    // Procesamiento inmediato: el mensaje aparece sin esperar a la tarea de cada 5 s. Se hace FUERA del contexto de la empresa (`drain` abre el suyo por lote y los contextos no se anidan;
    // salir con `detach` no bastaba: tras el primer `await` interno la continuación recuperaba el contexto de fuera). Si falla, el aviso ya está guardado y la tarea lo recoge
    if (stored) await this.drainNow(route.organizationId, now);
  }

  private async drainNow(organizationId: string, now: Date): Promise<void> {
    try {
      await this.drainer.drain(organizationId, now);
    } catch (e) {
      // Solo la clase y el código del error (nunca su mensaje: podría llevar texto de un cliente o un teléfono)
      this.log.warn({ organization_id: organizationId, err: errorLabel(e), ...(e instanceof InvalidContextError ? { detail: e.message } : {}) }, 'no se pudo procesar al instante un aviso de WhatsApp por QR; lo hará la tarea periódica');
    }
  }

  /** Devuelve si guardó avisos de mensajes (para procesarlos al instante, ya fuera del contexto). */
  private async handle(organizationId: string, channelAccountId: string, body: unknown, now: Date): Promise<boolean> {
    const [channel] = await this.db.withTenant((tx) => tx.select({ provider: channelAccounts.provider }).from(channelAccounts).where(eq(channelAccounts.id, channelAccountId)).limit(1));
    if (!channel) return false;
    if (channel.provider === 'evolution' || channel.provider === 'waha') {
      const presence = parsePresenceWebhook(channel.provider, body);
      if (presence) {
        await this.handlePresence(organizationId, channelAccountId, presence.chatRaw, presence.composing);
        return false; // es efímero: no se guarda en `webhook_events` ni cuenta como mensaje
      }
    }
    let adaptedBody = body;
    if (channel.provider === 'waha' && typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const envelope = body as Record<string, unknown>;
      const payload = typeof envelope['payload'] === 'object' && envelope['payload'] !== null && !Array.isArray(envelope['payload']) ? envelope['payload'] as Record<string, unknown> : null;
      const media = payload && typeof payload['media'] === 'object' && payload['media'] !== null && !Array.isArray(payload['media']) ? payload['media'] as Record<string, unknown> : null;
      const mediaUrl = typeof media?.['url'] === 'string' ? media['url'] : null;
      if (mediaUrl) {
        const credentials = await this.connections.credentials('waha');
        const download = this.connections.adapter('waha').downloadMedia;
        const file = credentials && download ? await download.call(this.connections.adapter('waha'), credentials, mediaUrl, 25 * 1024 * 1024).catch(() => null) : null;
        if (payload && file) adaptedBody = { ...envelope, payload: { ...payload, __media_base64: file.base64 } };
      }
    }
    const parsed = channel.provider === 'waha' ? parseWahaWebhook(adaptedBody, now) : parseEvolutionWebhook(body, now);
    if (!parsed.instance) return false;
    const [q] = await this.db.withTenant((tx) => tx.select({ instance: qrAccounts.instanceName }).from(qrAccounts).where(eq(qrAccounts.channelAccountId, channelAccountId)).limit(1));
    if (!q || q.instance !== parsed.instance) return false; // un aviso de otra instancia no es de esta conexión
    if (parsed.connection) {
      await this.db.withTenant((tx) => this.connections.applyState(tx, channelAccountId, parsed.connection!, now));
    } else {
      await this.db.withTenant(async (tx) => {
        await tx.update(qrAccounts).set({ lastEventAt: now }).where(eq(qrAccounts.channelAccountId, channelAccountId));
        // v19 B1: lo que se ignora se cuenta por motivo (solo un contador; para «Salud de la conexión»)
        if (parsed.ignoredReason) await this.events.countIgnored(tx, channelAccountId, parsed.ignoredReason, now);
      });
    }
    if (parsed.events.length === 0) return false;
    const sourceEvent = String((body as Record<string, unknown>)['event']);
    const event = channel.provider === 'waha' ? (sourceEvent === 'session.status' ? 'connection.update' : sourceEvent === 'message.ack' ? 'messages.update' : ['message', 'message.any', 'message.reaction', 'message.edited', 'message.revoked'].includes(sourceEvent) ? 'messages.upsert' : sourceEvent) : sourceEvent;
    // Los archivos que traía el aviso: a una clave temporal del almacenamiento (el adjunto del mensaje los toma de ahí)
    const media_keys: Record<string, string> = {};
    for (const [messageId, b64] of parsed.inlineMedia) {
      const mime = parsed.events.flatMap((e) => e.event.messages).find((m) => m.externalId === messageId)?.media?.mimeType ?? 'application/octet-stream';
      const key = await this.files.putInbound(organizationId, Buffer.from(b64, 'base64'), mime.split(';')[0] ?? 'application/octet-stream');
      if (key) media_keys[messageId] = key;
    }
    // El anuncio de Meta que trae el mensaje (v20): se recuerda con su miniatura UNA vez; el aviso se guarda sin los bytes de la miniatura (la redacción los quita)
    const data = typeof (body as Record<string, unknown>)['data'] === 'object' && (body as Record<string, unknown>)['data'] !== null ? ((body as Record<string, unknown>)['data'] as Record<string, unknown>) : null;
    const thumb = 'adThumbnail' in parsed ? (parsed as ParsedWaha).adThumbnail : data ? adThumbnailOf(data) : null;
    for (const m of parsed.events.flatMap((e) => e.event.messages)) {
      const ad = adInfoOf(m.referral);
      if (ad) await this.ads.remember(ad, thumb && thumb.sourceId === ad.sourceId ? { bytes: thumb.bytes, mime: thumb.mime } : null, organizationId).catch(() => undefined);
    }
    for (const { raw } of parsed.events) await this.events.store(channelAccountId, parsed.instance, { __qr: 1, instance: parsed.instance, event, data: raw, media_keys }, now);
    return true;
  }

  /**
   * El CONTACTO está escribiendo (o dejó de hacerlo) — v34. Busca la conversación abierta de ese chat en esta conexión (igual al `peerId` que dejó su último mensaje, o por sus dígitos si el
   * formato no calza exacto) y solo entonces avisa por el tiempo real; sin conversación no hay a quién avisar y no se guarda nada. Nunca lanza.
   */
  private async handlePresence(organizationId: string, channelAccountId: string, chatRaw: string, composing: boolean): Promise<void> {
    try {
      const digits = chatRaw.replace(/@.*$/, '').replace(/\D/g, '');
      const [row] = await this.db.withTenant((tx) =>
        tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(and(eq(conversations.channelAccountId, channelAccountId), ne(conversations.status, 'closed'), eq(conversations.peerId, chatRaw)))
          .limit(1),
      );
      let conversationId = row?.id ?? null;
      if (!conversationId && digits) {
        const [byDigits] = await this.db.withTenant((tx) =>
          tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(eq(conversations.channelAccountId, channelAccountId), ne(conversations.status, 'closed'), eq(conversations.peerId, `${digits}@s.whatsapp.net`)))
            .limit(1),
        );
        conversationId = byDigits?.id ?? null;
        if (!conversationId) {
          const [byWaha] = await this.db.withTenant((tx) =>
            tx
              .select({ id: conversations.id })
              .from(conversations)
              .where(and(eq(conversations.channelAccountId, channelAccountId), ne(conversations.status, 'closed'), eq(conversations.peerId, `${digits}@c.us`)))
              .limit(1),
          );
          conversationId = byWaha?.id ?? null;
        }
      }
      if (!conversationId) return;
      this.realtime.contactTyping(organizationId, conversationId, composing);
    } catch (e) {
      this.log.warn({ organization_id: organizationId, err: errorLabel(e) }, 'no se pudo avisar de que el contacto escribe (indicador de escribiendo)');
    }
  }
}
