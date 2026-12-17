import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { channelAccounts, contactPhones, conversations, Database, messageAttachments, messages, qrAccounts } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { AttachmentsService } from '../attachments';
import type { MediaKind } from '../channels';
import { DEPENDENCY_WAIT_MS, PREVIOUS_FAILED_TEXT, previousMessageFailed, previousMessagePending } from '../conversations';
import { QrConnectionsService } from './qr-connections.service';
import { sendGate } from './qr-limits';
import { isRetryableQr, QrSessionError, type QrCredentials, type QrProviderName } from './qr-session.port';

/** Mientras un envío está en curso el mensaje queda reservado este tiempo (igual que en el envío oficial). */
const LEASE_MS = 60_000;
/** Intentos que SÍ cuentan (fallos del servidor de WhatsApp por QR); esperar una sesión caída o un límite no cuenta. */
const MAX_ATTEMPTS = 5;
/** Un mensaje que espera una sesión caída o un límite más de esto se da por fallido (no se queda para siempre ni sale días después). */
const MAX_WAIT_MS = 24 * 60 * 60_000;
const SESSION_RETRY_MS = 60_000;
/** Un texto anterior solo hace esperar a los siguientes si le toca salir dentro de este plazo (pausa mínima o sesión recién caída), no si espera horas. */
const HOLDS_ORDER_MS = 2 * 60_000;
const backoff = (attempts: number): number => Math.min(15_000 * 2 ** Math.max(attempts - 1, 0), 10 * 60_000);

const ERROR_TEXT: Readonly<Record<string, string>> = {
  channel_off: 'La conexión de WhatsApp por QR está desactivada o borrada. Actívala y vuelve a intentar',
  no_recipient: 'El contacto no tiene un teléfono al cual escribir',
  previous_failed: PREVIOUS_FAILED_TEXT,
  lid_no_phone: 'WhatsApp no nos entregó el teléfono de este contacto, así que por ahora solo podemos recibir sus mensajes. Podrás responderle cuando aparezca su teléfono o cuando se habilite el envío a estos contactos',
  qr_unsupported: 'Por WhatsApp por QR no se pueden enviar plantillas ni stickers',
  attachment_data: 'Faltan los datos del archivo: súbelo de nuevo e inténtalo',
  storage_unavailable: 'No pudimos leer el archivo del almacenamiento: inténtalo de nuevo en unos minutos',
  qr_session_down: 'La sesión de WhatsApp por QR estuvo caída más de 24 horas: vuelve a escanear el QR y envía el mensaje otra vez',
  qr_limit: 'No se pudo enviar dentro del límite diario de la conexión por QR (se está calentando el número): inténtalo mañana',
  qr_not_configured: 'WhatsApp por QR no está configurado en la plataforma',
  unavailable: 'No pudimos entregarlo a WhatsApp tras varios intentos. Inténtalo de nuevo en unos minutos',
  rate_limited: 'WhatsApp limitó los envíos de este número tras varios intentos. Inténtalo de nuevo en unos minutos',
  recipient_invalid: 'WhatsApp no pudo entregar el mensaje a este número. Revisa que sea correcto y que tenga WhatsApp',
  rejected: 'WhatsApp rechazó el mensaje',
  not_found: 'La sesión de WhatsApp por QR ya no existe: vuelve a crear la conexión',
  not_configured: 'El servidor de WhatsApp por QR rechazó la clave de la plataforma: avisa al administrador de la plataforma',
};

export type QrDispatch = { outcome: 'sent' } | { outcome: 'retry'; code: string } | { outcome: 'failed'; code: string } | { outcome: 'skipped' };

interface Plan {
  messageId: string;
  attempts: number;
  instance: string;
  provider: QrProviderName;
  to: string;
  text: string;
  sentAt: Date;
  attachment: { storageKey: string; mimeType: string; filename: string | null; kind: MediaKind } | null;
  /** Si es una respuesta citada (v13 S3.3): el mensaje citado. */
  replyTo: { externalId: string; fromMe: boolean; text: string | null } | null;
}

/**
 * Envío de los mensajes en cola por una sesión de WhatsApp por QR (M9.6, ADR-54/ADR-31). Mismo contrato que el envío oficial —«al menos una vez», el proveedor se llama FUERA de toda transacción,
 * nunca se registra el texto, el teléfono ni la clave—. Aquí la pausa mínima hace esperar mensajes que no han fallado, así que un TEXTO anterior que está por salir retiene a los siguientes (el cliente
 * los lee en orden); un archivo, un mensaje que ya falló o uno que espera horas no retienen a nadie. Además, tres diferencias propias del canal no oficial:
 *  1. **Sesión caída**: el mensaje NO falla ni gasta intentos; espera (cada minuto) a que se vuelva a escanear el QR, y solo pasadas 24 h se da por fallido. Nunca se reenvía por otra vía.
 *  2. **Calentamiento y pausa mínima** entre mensajes ({@link sendGate}): lo que excede el límite del día espera.
 *  3. Sin plantillas ni stickers; los archivos salen en base64 por Evolution.
 */
@Injectable()
export class QrOutboundService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QrConnectionsService) private readonly connections: QrConnectionsService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async attempt(messageId: string, now: Date): Promise<QrDispatch> {
    const claimed = await this.claim(messageId, now);
    if (claimed.kind !== 'plan') return claimed.kind === 'skipped' ? { outcome: 'skipped' } : claimed.kind === 'wait' ? { outcome: 'retry', code: claimed.code } : { outcome: 'failed', code: claimed.code };
    const plan = claimed.plan;

    const creds = await this.connections.credentials(plan.provider);
    if (!creds) return this.defer(plan, now, 'qr_not_configured', SESSION_RETRY_MS);
    let bytes: Buffer | null = null;
    if (plan.attachment) {
      try {
        bytes = await this.files.read(plan.attachment.storageKey);
      } catch {
        return this.fail(plan.messageId, 'storage_unavailable');
      }
    }
    try {
      const provider = this.connections.adapter(plan.provider);
      const sent = plan.attachment && bytes ? await provider.sendMedia(creds, plan.instance, { to: plan.to, kind: plan.attachment.kind, bytes, mimeType: plan.attachment.mimeType, filename: plan.attachment.filename, caption: plan.text || null }) : await provider.sendText(creds, plan.instance, { to: plan.to, text: plan.text, replyTo: plan.replyTo ?? undefined });
      // El chat donde quedó se guarda para poder editarlo o eliminarlo después (solo en el servidor)
      const jid = sent.remoteJid ? { meta: sql`${messages.meta} || ${JSON.stringify({ remote_jid: sent.remoteJid })}::jsonb` } : {};
      await this.db.withTenant((tx) => tx.update(messages).set({ status: 'sent', externalId: sent.externalId, dispatchedAt: new Date(), nextAttemptAt: null, error: null, ...jid }).where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued'))));
      return { outcome: 'sent' };
    } catch (e) {
      return this.onError(e, plan, creds, now);
    }
  }

  private async onError(e: unknown, plan: Plan, creds: QrCredentials, now: Date): Promise<QrDispatch> {
    const code = e instanceof QrSessionError ? e.code : 'unavailable';
    this.log.warn({ message_id: plan.messageId, attempts: plan.attempts, code }, 'envío por WhatsApp por QR no salió');
    if (code === 'session_down') {
      // Evolution dice que la sesión no está abierta: se anota ya (sin esperar al latido) y el mensaje espera
      await this.markDown(plan.instance, creds).catch(() => undefined);
      return this.defer(plan, now, 'session_down', SESSION_RETRY_MS);
    }
    if (e instanceof QrSessionError && isRetryableQr(e.code) && plan.attempts < MAX_ATTEMPTS) {
      await this.db.withTenant((tx) => tx.update(messages).set({ nextAttemptAt: new Date(now.getTime() + backoff(plan.attempts)), meta: sql`${messages.meta} || '{"send_retry":true}'::jsonb` }).where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued'))));
      return { outcome: 'retry', code };
    }
    return this.fail(plan.messageId, ERROR_TEXT[code] ? code : 'rejected');
  }

  /** La sesión no está abierta: se anota en la conexión para que se vea en la pantalla sin esperar al latido. */
  private async markDown(instance: string, _creds: QrCredentials): Promise<void> {
    await this.db.withTenant(async (tx) => {
      const [q] = await tx.select({ channelAccountId: qrAccounts.channelAccountId }).from(qrAccounts).where(eq(qrAccounts.instanceName, instance)).limit(1);
      if (q) await this.connections.applyState(tx, q.channelAccountId, { state: 'closed', reason: null, phone: null, profileName: null });
    });
  }

  /** El mensaje espera (sesión caída, límite del día, plataforma sin configurar): NO gasta intentos; solo pasadas 24 h se da por fallido. */
  private async defer(plan: Plan, now: Date, code: string, afterMs: number): Promise<QrDispatch> {
    if (now.getTime() - plan.sentAt.getTime() > MAX_WAIT_MS) return this.fail(plan.messageId, code === 'session_down' ? 'qr_session_down' : code === 'qr_not_configured' ? 'qr_not_configured' : 'qr_limit');
    await this.db.withTenant((tx) =>
      tx
        .update(messages)
        .set({ attempts: sql`GREATEST(${messages.attempts} - 1, 0)`, nextAttemptAt: new Date(now.getTime() + afterMs) })
        .where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued'))),
    );
    return { outcome: 'retry', code };
  }

  private async fail(messageId: string, code: string): Promise<QrDispatch> {
    await this.db.withTenant((tx) =>
      tx
        .update(messages)
        .set({ status: 'failed', nextAttemptAt: null, error: ERROR_TEXT[code] ?? ERROR_TEXT['rejected']!, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: code })}::jsonb` })
        .where(and(eq(messages.id, messageId), eq(messages.status, 'queued'))),
    );
    return { outcome: 'failed', code };
  }

  /** Reserva el mensaje y reúne lo necesario; decide aquí lo local (conexión apagada, sin teléfono, sesión caída, límite del día). */
  private async claim(messageId: string, now: Date): Promise<{ kind: 'skipped' } | { kind: 'failed'; code: string } | { kind: 'wait'; code: string } | { kind: 'plan'; plan: Plan }> {
    return this.db.withTenant(async (tx) => {
      const rows = await tx
        .update(messages)
        .set({ nextAttemptAt: new Date(now.getTime() + LEASE_MS), attempts: sql`${messages.attempts} + 1` })
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.status, 'queued'),
            eq(messages.direction, 'out'),
            sql`${messages.kind} <> 'note'`,
            sql`${messages.nextAttemptAt} <= ${now.toISOString()}::timestamptz`,
            // Solo espera a un TEXTO anterior que no ha fallado y está por salir: nada se traba por un archivo o por un mensaje que no se envía
            sql`NOT EXISTS (SELECT 1 FROM messages o WHERE o.organization_id = ${messages.organizationId} AND o.conversation_id = ${messages.conversationId} AND o.direction = 'out' AND o.status = 'queued' AND o.kind = 'text' AND o.meta->>'send_retry' IS NULL AND o.next_attempt_at <= ${new Date(now.getTime() + HOLDS_ORDER_MS).toISOString()}::timestamptz AND (o.sent_at, o.id) < (${messages.sentAt}, ${messages.id}))`,
          ),
        )
        .returning({ id: messages.id, senderType: messages.senderType, conversationId: messages.conversationId, channelAccountId: messages.channelAccountId, body: messages.body, attempts: messages.attempts, kind: messages.kind, sentAt: messages.sentAt, replyToMessageId: messages.replyToMessageId, meta: messages.meta });
      const m = rows[0];
      if (!m) return { kind: 'skipped' as const };

      const [ctx] = await tx
        .select({
          peerId: conversations.peerId,
          inWindow: sql<boolean>`coalesce(${conversations.lastInboundAt} > ${new Date(now.getTime() - 24 * 60 * 60_000).toISOString()}::timestamptz, false)`,
          contactId: conversations.contactId,
          status: channelAccounts.status,
          deletedAt: channelAccounts.deletedAt,
          instance: qrAccounts.instanceName,
          provider: channelAccounts.provider,
          state: qrAccounts.state,
          firstConnectedAt: qrAccounts.firstConnectedAt,
          warmupWaived: qrAccounts.warmupWaived,
        })
        .from(conversations)
        .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
        .leftJoin(qrAccounts, and(eq(qrAccounts.organizationId, channelAccounts.organizationId), eq(qrAccounts.channelAccountId, channelAccounts.id)))
        .where(eq(conversations.id, m.conversationId))
        .limit(1);

      const failLocal = async (code: string) => {
        await tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: ERROR_TEXT[code] ?? ERROR_TEXT['rejected']!, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: code })}::jsonb` }).where(eq(messages.id, m.id));
        return { kind: 'failed' as const, code };
      };
      const waitLocal = async (code: string, afterMs: number) => {
        if (now.getTime() - m.sentAt.getTime() > MAX_WAIT_MS) return failLocal(code === 'session_down' ? 'qr_session_down' : 'qr_limit');
        await tx.update(messages).set({ attempts: sql`GREATEST(${messages.attempts} - 1, 0)`, nextAttemptAt: new Date(now.getTime() + afterMs) }).where(eq(messages.id, m.id));
        return { kind: 'wait' as const, code };
      };

      // V26 · 26.0: un mensaje que acompaña a otro no sale solo
      if (await previousMessageFailed(tx, m.meta)) return failLocal('previous_failed');
      if (await previousMessagePending(tx, m.meta)) {
        await tx.update(messages).set({ attempts: sql`GREATEST(${messages.attempts} - 1, 0)`, nextAttemptAt: new Date(now.getTime() + DEPENDENCY_WAIT_MS) }).where(eq(messages.id, m.id));
        return { kind: 'skipped' as const };
      }
      if (!ctx || ctx.deletedAt !== null || ctx.status !== 'active' || !ctx.instance) return failLocal('channel_off');
      if (m.kind === 'template' || m.kind === 'sticker') return failLocal('qr_unsupported');
      // ADR-73: un `…@lid` NO es un teléfono (sus dígitos son otro número): nunca se manda a esos dígitos. Se usa el teléfono del contacto si ya se conoce; si no, el mensaje falla con su motivo
      const peer = String(ctx.peerId ?? '');
      const isLid = /@lid$/.test(peer);
      let to = isLid ? '' : peer.replace(/@.*$/, '').replace(/:\d+$/, '').replace(/\D/g, '');
      if (to === '') {
        const [p] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, ctx.contactId), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true))).limit(1);
        to = p ? p.e164.replace(/^\+/, '') : '';
      }
      if (to === '' && isLid) return failLocal('lid_no_phone');
      const isMedia = m.kind === 'image' || m.kind === 'video' || m.kind === 'audio' || m.kind === 'document';
      if (to === '' || (!isMedia && m.body === null)) return failLocal('no_recipient');
      let attachment: Plan['attachment'] = null;
      if (isMedia) {
        const [att] = await tx.select({ storageKey: messageAttachments.storageKey, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, kind: messageAttachments.kind, state: messageAttachments.state }).from(messageAttachments).where(eq(messageAttachments.messageId, m.id)).limit(1);
        if (!att || att.state !== 'ready' || !att.storageKey) return failLocal('attachment_data');
        attachment = { storageKey: att.storageKey, mimeType: att.mimeType, filename: att.filename, kind: att.kind as MediaKind };
      }
      // Una respuesta citada (v13 S3.3): se busca el id que el proveedor le dio al mensaje citado
      let replyTo: Plan['replyTo'] = null;
      if (m.replyToMessageId && m.kind === 'text') {
        const [q] = await tx.select({ externalId: messages.externalId, direction: messages.direction, body: messages.body }).from(messages).where(eq(messages.id, m.replyToMessageId)).limit(1);
        if (q?.externalId) replyTo = { externalId: q.externalId, fromMe: q.direction === 'out', text: q.body };
      }
      // La sesión debe estar abierta; si no, el mensaje ESPERA (no falla, no gasta intentos)
      if (ctx.state !== 'open') return waitLocal('session_down', SESSION_RETRY_MS);
      // Calentamiento y pausa mínima: cuántos mensajes salieron ya por esta sesión en las últimas 24 h y cuándo fue el último
      const since = new Date(now.getTime() - 24 * 60 * 60_000);
      // V26 · 26.0: cuenta la hora del ENVÍO real, no la de escritura (varios mensajes creados a la vez saldrían sin pausa)
      const out = sql`coalesce(${messages.dispatchedAt}, ${messages.sentAt})`;
      const [stat] = await tx
        .select({ n: sql<number>`count(*)::int`, last: sql<Date | null>`max(${out})` })
        .from(messages)
        .where(and(eq(messages.channelAccountId, m.channelAccountId), eq(messages.direction, 'out'), inArray(messages.status, ['sent', 'delivered', 'read']), sql`${out} > ${since.toISOString()}::timestamptz`, sql`${messages.id} <> ${m.id}`, sql`coalesce(${messages.meta}->>'origin', '') <> 'device'`));
      // Lo escrito desde el TELÉFONO no se cuenta (no pasó por la plataforma ni es envío automático). Una respuesta a un cliente que escribió en las últimas 24 h no se frena con el límite del día (la campaña no cuenta como respuesta)
      const replyInWindow = m.senderType !== 'campaign' && ctx.inWindow;
      const gate = sendGate({ sentLast24h: stat?.n ?? 0, lastSentAt: stat?.last ? new Date(stat.last) : null, firstConnectedAt: ctx.firstConnectedAt, now, replyInWindow, warmupWaived: ctx.warmupWaived });
      if (!gate.ok) return waitLocal(gate.reason === 'daily' ? 'rate_limited' : 'rate_limited', Math.max(gate.retryAt.getTime() - now.getTime(), 1_000));
      return { kind: 'plan' as const, plan: { messageId: m.id, attempts: m.attempts, instance: ctx.instance, provider: ctx.provider as QrProviderName, to, text: m.body ?? '', sentAt: m.sentAt, attachment, replyTo } };
    });
  }
}
