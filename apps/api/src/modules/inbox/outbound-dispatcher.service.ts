import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, isNull, like, lte, ne, sql } from 'drizzle-orm';
import { channelAccounts, contactPhones, conversations, Database, messageAttachments, messages, whatsappAccounts } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { bsuidOf, ChannelVault, isRetryableError, noteTokenAccepted, noteTokenRejected, phonePeer, WHATSAPP_PROVIDER, WhatsAppProviderError, type MediaKind, type QuotedMessage, type TemplateHeaderFile, type TemplateSendComponent, type WhatsAppErrorCode, type WhatsAppProvider } from '../channels';
import { AttachmentsService } from '../attachments';
import { DEPENDENCY_WAIT_MS, messageErrorText, networkOf, PREVIOUS_FAILED_TEXT, previousMessageFailed, previousMessagePending } from '../conversations';
import { GhlError, GhlOutboundService, type GhlSendPlan } from '../ghl';
import { QrOutboundService } from '../qr';
import { RealtimeService } from '../realtime';
import { SOCIAL_CHANNEL_PROVIDER, SocialError, SocialOutboundService } from '../social';
import { attemptSocial, prepareSocial, SOCIAL_ERROR_TEXT, SOCIAL_RATE_GIVE_UP_MS, SOCIAL_RETRYABLE, socialFailureCode, type SocialPlan, NEW_SOCIAL_PEER } from './social-send';

/** Mientras un envío está en curso el mensaje queda «reservado» este tiempo: si el proceso muere a mitad, otra pasada lo retoma. Debe superar el tiempo máximo de espera al proveedor. */
export const SEND_LEASE_MS = 60_000;
/** Intentos de envío de un mensaje antes de darlo por fallido. */
export const SEND_MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Mensajes que una pasada de la tarea intenta enviar por empresa. */
export const SEND_BATCH = 20;

/** Espera antes del intento siguiente tras fallar el número `attempts`: 15 s, 30 s, 1 min, 2 min… hasta 10 min. */
export const backoffMs = (attempts: number): number => Math.min(15_000 * 2 ** Math.max(attempts - 1, 0), MAX_BACKOFF_MS);

/** Una persona con nombre de usuario de la que no tenemos el número: se puede recibir de ella, aún no escribirle (ADR-81; el envío por identificador llega en 81.2). */
export const BSUID_NO_PHONE_TEXT = 'WhatsApp no nos entregó el teléfono de este contacto, así que por ahora solo podemos recibir sus mensajes. Podrás responderle cuando tenga un teléfono en su ficha o cuando se habilite el envío a estos contactos';

/** Lo que se le muestra a la persona cuando un mensaje no salió (sin datos del cliente ni del proveedor). */
const ERROR_TEXT: Readonly<Record<string, string>> = {
  // Los fallos de la conexión llevan además su nombre: `messageErrorText`
  invalid_token: 'WhatsApp rechazó la conexión: el administrador debe actualizar el token en Configuración › Conexiones',
  number_not_found: 'La conexión de WhatsApp ya no existe en Meta: el administrador debe revisarla en Configuración › Conexiones',
  unavailable: 'No pudimos entregarlo a WhatsApp tras varios intentos. Inténtalo de nuevo en unos minutos',
  rate_limited: 'WhatsApp limitó los envíos de este número tras varios intentos. Inténtalo de nuevo en unos minutos',
  window_closed: 'Pasaron más de 24 horas desde el último mensaje del cliente: solo se puede escribirle con una plantilla aprobada',
  template_unavailable: 'La plantilla ya no está disponible en Meta (pausada, deshabilitada o borrada): sincroniza las plantillas y elige otra',
  template_params: 'Meta no aceptó los datos de la plantilla: revisa las variables e inténtalo de nuevo',
  recipient_invalid: 'WhatsApp no pudo entregar el mensaje a este número. Revisa que sea correcto y que tenga WhatsApp',
  rejected: 'WhatsApp rechazó el mensaje',
  media_rejected: 'WhatsApp no aceptó el archivo',
  media_unavailable: 'El archivo ya no está disponible',
  channel_off: 'La conexión de WhatsApp está desactivada o desconectada. Actívala y vuelve a intentar',
  previous_failed: PREVIOUS_FAILED_TEXT,
  credentials: 'No se pueden leer las credenciales de la conexión: el administrador debe volver a pegar el token',
  no_recipient: 'El contacto no tiene un teléfono al cual escribir',
  bsuid_no_phone: BSUID_NO_PHONE_TEXT,
  template_data: 'Faltan los datos de la plantilla: vuelve a elegirla y enviarla',
  attachment_data: 'Faltan los datos del archivo: súbelo de nuevo e inténtalo',
  storage_unavailable: 'No pudimos leer el archivo del almacenamiento: inténtalo de nuevo en unos minutos',
  ghl_credentials: 'GoHighLevel rechazó el token o la conexión no está activa: el administrador debe reconectarla en Configuración › GoHighLevel',
  ghl_no_contact: 'Este contacto no está vinculado a un contacto de GoHighLevel: no hay a quién escribirle por ahí',
  ghl_type_unknown: 'No sabemos por qué canal de GoHighLevel escribirle: incluye message_type en el Workflow o elige un canal por omisión en Configuración › GoHighLevel',
  ghl_unsupported: 'Por ahora, por GoHighLevel solo se pueden enviar mensajes de texto',
  ...SOCIAL_ERROR_TEXT,
  ghl_rejected: 'GoHighLevel rechazó el mensaje (revisa que el contacto exista allá y que el token tenga permiso de conversaciones)',
};
const CHANNEL_OFF = 'La conexión de WhatsApp está desactivada o desconectada. Actívala y vuelve a intentar';
const CREDENTIALS_UNREADABLE = 'No se pueden leer las credenciales de la conexión: el administrador debe volver a pegar el token';
const NO_RECIPIENT = 'El contacto no tiene un teléfono al cual escribir';
const TEMPLATE_DATA = 'Faltan los datos de la plantilla: vuelve a elegirla y enviarla';
const ATTACHMENT_DATA = 'Faltan los datos del archivo: súbelo de nuevo e inténtalo';
const GHL_UNSUPPORTED = 'Por ahora, por GoHighLevel solo se pueden enviar mensajes de texto';
const STORAGE_UNAVAILABLE = 'No pudimos leer el archivo del almacenamiento: inténtalo de nuevo en unos minutos';

export type DispatchResult =
  /** Salió: el mensaje quedó `sent` con el identificador del proveedor. */
  | { outcome: 'sent' }
  /** Falló de forma pasajera y volverá a intentarse más tarde. */
  | { outcome: 'retry'; code: string }
  /** Falló para siempre: quedó `failed` con su explicación. */
  | { outcome: 'failed'; code: string }
  /** No estaba pendiente, no le tocaba aún, hay un mensaje anterior de la conversación sin salir, o lo tomó otra instancia. */
  | { outcome: 'skipped' };

interface SendPlan {
  messageId: string;
  channelAccountId: string;
  attempts: number;
  text: string;
  to: string;
  phoneNumberId: string;
  accessToken: string;
  /** Si es una plantilla: lo que se manda en vez del texto. */
  template: { name: string; language: string; components: readonly TemplateSendComponent[]; /** El archivo del encabezado (imagen, video o documento), ya leído del almacenamiento (ADR-86). */ headerMedia?: TemplateHeaderFile } | null;
  /** Si es un adjunto: el archivo que se sube al proveedor y luego el mensaje que lo referencia. */
  media: { kind: MediaKind; mimeType: string; filename: string | null; bytes: Buffer; caption: string | null } | null;
  /** Si el canal es GoHighLevel (M7.4): token, contacto y canal de GHL por el que se responde. */
  ghl?: GhlSendPlan | null;
  /** Si es una respuesta citada (v13 S3.3): el mensaje citado (con el id que le dio el proveedor). */
  replyTo?: QuotedMessage | null;
  /** Si el canal es una cuenta conectada con Zernio (ADR-82, 82.3). */
  social?: SocialPlan | null;
  /** Si es el pedido del teléfono con el botón «Compartir contacto» (ADR-81, 81.2): se manda como mensaje interactivo en vez de texto. */
  contactRequest?: boolean;
}

/**
 * Envío de los mensajes en cola por el proveedor de WhatsApp (M5.4, ADR-50). Es «al menos una vez»:
 *  1. RESERVA el mensaje en una transacción (`UPDATE … WHERE status='queued' AND next_attempt_at <= ahora`, que solo gana una instancia) y le suma un intento;
 *  2. llama al proveedor FUERA de toda transacción (nunca se retiene una conexión de la base mientras se espera a la red);
 *  3. anota el resultado en otra transacción: `sent` con el id del proveedor, reintento con espera creciente (solo si el fallo fue pasajero) o `failed`.
 * NINGÚN mensaje espera a otro por haberse escrito antes (decisión del 2026-12-08): sale lo que está listo, así un archivo o un mensaje que no sale nunca traba el chat; cada respuesta se intenta al
 * guardarse, y por eso el orden de escritura se mantiene salvo cuando uno falla y se reintenta. La excepción es la dependencia declarada (`after_message_ids`: las fotos esperan a su texto).
 * Riesgo residual documentado: si el proceso muere —o falla la base— justo después de que el proveedor aceptó el mensaje y antes de anotarlo, otra pasada lo reenvía
 * al vencer la reserva (un mensaje repetido es preferible a uno perdido). Corre dentro del TenantContext que pone quien llama (una petición o la tarea periódica).
 * Nunca registra el texto, el teléfono ni el token.
 */
@Injectable()
export class OutboundDispatcher {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(ChannelVault) private readonly vault: ChannelVault,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    // GoHighLevel (M7.4): módulo global; sin él (pruebas de otros módulos) los mensajes de un canal de GHL fallan con su motivo
    @Optional() @Inject(GhlOutboundService) private readonly ghl?: GhlOutboundService,
    // WhatsApp por QR (M9.6): su envío tiene sus propias reglas (sesión caída que espera, calentamiento); los canales QR van por aquí
    @Optional() @Inject(QrOutboundService) private readonly qr?: QrOutboundService,
    // Messenger, Instagram y WhatsApp por Zernio (ADR-82); sin él (pruebas de otros módulos) esos mensajes fallan con su motivo
    @Optional() @Inject(SocialOutboundService) private readonly social?: SocialOutboundService,
  ) {}

  /** Intenta enviar UN mensaje ahora (si está pendiente y le toca). No lanza por un fallo del proveedor: lo anota en el mensaje. */
  async dispatchOne(messageId: string, now: Date = new Date()): Promise<DispatchResult> {
    const result = await this.attempt(messageId, now);
    if (result.outcome === 'sent' || result.outcome === 'failed') await this.announce(messageId);
    return result;
  }

  /** Avisa en tiempo real que el mensaje salió o falló (lo que ve la persona cambia: ✓ o «no se envió»). Nunca rompe el envío. */
  private async announce(messageId: string): Promise<void> {
    if (!this.realtime) return;
    try {
      const [m] = await this.db.withTenant((tx) => tx.select({ conversationId: messages.conversationId }).from(messages).where(eq(messages.id, messageId)).limit(1));
      if (m) this.realtime.touchHere(m.conversationId, { message: { id: messageId, kind: 'updated' } });
    } catch {
      // el aviso es opcional
    }
  }

  /** ¿El mensaje sale por una conexión de WhatsApp por QR? */
  private async isQr(messageId: string): Promise<boolean> {
    const [row] = await this.db.withTenant((tx) =>
      tx
        .select({ provider: channelAccounts.provider })
        .from(messages)
        .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, messages.organizationId), eq(channelAccounts.id, messages.channelAccountId)))
        .where(eq(messages.id, messageId))
        .limit(1),
    );
    return row?.provider === 'evolution' || row?.provider === 'waha';
  }

  private async attempt(messageId: string, now: Date): Promise<DispatchResult> {
    if (this.qr && (await this.isQr(messageId))) return this.qr.attempt(messageId, now);
    const claimed = await this.claim(messageId, now);
    if (claimed.kind === 'skipped') return { outcome: 'skipped' };
    if (claimed.kind === 'failed') return { outcome: 'failed', code: claimed.code };
    const plan = claimed.plan;

    let sentId: string | null = null;
    let code: string | null = null;
    let extra: { echoIds: readonly string[]; textFailed: boolean; conversationId?: string | undefined } | null = null;
    let retryAfterSeconds: number | undefined;
    const askedAt = new Date();
    try {
      const credentials = { accessToken: plan.accessToken };
      if (plan.social) {
        const sent = await attemptSocial(this.social!, plan.social, plan.messageId);
        sentId = sent.messageIds[0];
        extra = { echoIds: sent.messageIds.slice(1), textFailed: sent.textFailed, conversationId: sent.conversationId };
      } else if (plan.ghl) {
        sentId = (await this.ghl!.send(plan.ghl, plan.text)).id;
      } else if (plan.media) {
        sentId = (await this.provider.sendMedia(credentials, plan.phoneNumberId, { to: plan.to, kind: plan.media.kind, bytes: plan.media.bytes, mimeType: plan.media.mimeType, filename: plan.media.filename, caption: plan.media.caption })).externalId;
      } else if (plan.contactRequest) {
        sentId = (await this.provider.requestContactInfo(credentials, plan.phoneNumberId, { to: plan.to, text: plan.text })).externalId;
      } else {
        sentId = (plan.template ? await this.provider.sendTemplate(credentials, plan.phoneNumberId, { to: plan.to, name: plan.template.name, language: plan.template.language, components: plan.template.components, headerMedia: plan.template.headerMedia }) : await this.provider.sendText(credentials, plan.phoneNumberId, { to: plan.to, text: plan.text, replyTo: plan.replyTo ?? undefined })).externalId;
      }
    } catch (e) {
      if (e instanceof WhatsAppProviderError) code = e.code;
      else if (e instanceof SocialError) {
        code = socialFailureCode(e);
        if (plan.social?.template && code === 'social_rejected') code = 'social_template';
        // Abrir una conversación no se puede repetir con seguridad (ADR-85): si no sabemos si salió, no se reintenta solo
        if (plan.social?.start && code === 'social_unavailable') code = 'social_unsure';
        retryAfterSeconds = e.retryAfterSeconds;
      } else if (e instanceof GhlError) {
        // Un token rechazado pide reconectar (queda a la vista en Configuración); un fallo pasajero se reintenta; el resto es definitivo
        code = e.credentials ? 'ghl_credentials' : e.retryable ? 'unavailable' : 'ghl_rejected';
        if (e.credentials) await this.ghl?.tokenRejected(e).catch(() => undefined);
      } else code = 'unavailable';
      if (plan.social) this.log.warn({ message_id: plan.messageId, attempts: plan.attempts, code, ...(e instanceof SocialError && e.providerCode ? { provider_code: e.providerCode } : {}) }, 'envío por Zernio no salió');
      else this.log.warn({ message_id: plan.messageId, attempts: plan.attempts, code }, plan.ghl ? 'envío por GoHighLevel no salió' : 'envío de WhatsApp no salió');
    }

    const done = new Date();
    if (sentId !== null) {
      if (plan.social) await this.markSocialSent(plan, sentId, extra!, done);
      else
        await this.db.withTenant(async (tx) => {
          await tx.update(messages).set({ status: 'sent', externalId: sentId, dispatchedAt: done, nextAttemptAt: null, error: null }).where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued')));
          if (!plan.ghl) await noteTokenAccepted(tx, plan.channelAccountId);
        });
      return { outcome: 'sent' };
    }
    const failure = code ?? 'unavailable';
    // Al primer rechazo, sin esperar a que el mensaje agote sus intentos: la tarea de salud avisa a los administradores
    if (failure === 'invalid_token') await this.db.withTenant((tx) => noteTokenRejected(tx, plan.channelAccountId, askedAt));
    // El proveedor pide esperar (429): se respeta su plazo SIN gastar un intento, salvo que el mensaje lleve ya demasiado en cola
    if (plan.social && failure === 'social_rate' && done.getTime() - plan.social.queuedAt.getTime() < SOCIAL_RATE_GIVE_UP_MS) {
      const wait = Math.min(Math.max(retryAfterSeconds ?? 60, 15), 15 * 60) * 1000;
      await this.db.withTenant((tx) => tx.update(messages).set({ nextAttemptAt: new Date(done.getTime() + wait), attempts: Math.max(plan.attempts - 1, 0) }).where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued'))));
      return { outcome: 'retry', code: failure };
    }
    const retryable = plan.social ? SOCIAL_RETRYABLE.has(failure) : failure !== 'attachment_data' && failure !== 'storage_unavailable' && isRetryableError(failure as WhatsAppErrorCode);
    if (retryable && plan.attempts < SEND_MAX_ATTEMPTS) {
      await this.db.withTenant((tx) => tx.update(messages).set({ nextAttemptAt: new Date(done.getTime() + backoffMs(plan.attempts)) }).where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued'))));
      return { outcome: 'retry', code: failure };
    }
    await this.db.withTenant(async (tx) => {
      await tx
        .update(messages)
        .set({ status: 'failed', nextAttemptAt: null, error: await messageErrorText(tx, plan.messageId, failure, ERROR_TEXT[failure] ?? ERROR_TEXT['rejected']!), meta: sql`${messages.meta} || ${JSON.stringify({ error_code: failure })}::jsonb` })
        .where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued')));
      // Un token rechazado o un número que ya no existe es un problema de la CONEXIÓN: queda visible donde el administrador la revisa
      if (failure === 'invalid_token' || failure === 'number_not_found') {
        const text = failure === 'invalid_token' ? 'WhatsApp rechazó el token al enviar un mensaje: genera uno nuevo y pégalo' : 'WhatsApp no encontró este número al enviar un mensaje';
        await tx.update(whatsappAccounts).set({ lastError: text, lastCheckAt: done, updatedAt: done }).where(eq(whatsappAccounts.channelAccountId, plan.channelAccountId));
      }
    });
    return { outcome: 'failed', code: failure };
  }

  /**
   * Anota lo que salió por Zernio. Un archivo con texto puede haber salido como dos mensajes: el segundo identificador se guarda para reconocer su eco. Si el eco llegó tan tarde que ya está
   * registrado como «escrito fuera», el mensaje queda enviado sin identificador (nunca se vuelve a enviar).
   */
  private async markSocialSent(plan: SendPlan, sentId: string, extra: { echoIds: readonly string[]; textFailed: boolean; conversationId?: string | undefined }, done: Date): Promise<void> {
    await this.db.withTenant(async (tx) => {
      const [taken] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.channelAccountId, plan.channelAccountId), eq(messages.externalId, sentId), ne(messages.id, plan.messageId))).limit(1);
      const meta = { ...(extra.echoIds.length > 0 ? { echo_ids: extra.echoIds } : {}), ...(extra.textFailed ? { text_failed: true } : {}) };
      const rows = await tx
        .update(messages)
        .set({ status: 'sent', externalId: taken || sentId === '' ? null : sentId, dispatchedAt: done, nextAttemptAt: null, error: null, meta: sql`${messages.meta} || ${JSON.stringify(meta)}::jsonb` })
        .where(and(eq(messages.id, plan.messageId), eq(messages.status, 'queued')))
        .returning({ conversationId: messages.conversationId });
      // La conversación que abrimos ya existe en el proveedor: de aquí en adelante se le responde a ella (ADR-85)
      if (extra.conversationId && rows[0]) await tx.update(conversations).set({ peerId: extra.conversationId }).where(and(eq(conversations.id, rows[0].conversationId), like(conversations.peerId, `${NEW_SOCIAL_PEER}%`)));
      if (extra.textFailed && rows[0]) {
        await tx.insert(messages).values({ conversationId: rows[0].conversationId, channelAccountId: plan.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: 'El archivo salió, pero la red social no aceptó el texto que lo acompañaba: envíalo en otro mensaje.', status: 'internal', sentAt: done });
        this.realtime?.touchHere(rows[0].conversationId, {});
      }
    });
  }

  /**
   * Pasada de la tarea periódica: los mensajes de la empresa del contexto que ya les toca. Si una conexión falla de forma pasajera, el resto de sus mensajes
   * se deja para la pasada siguiente (no tiene sentido insistir con un proveedor caído). Devuelve cuántos mensajes tocó.
   */
  async runDue(now: Date, batch = SEND_BATCH): Promise<number> {
    const due = await this.db.withTenant((tx) =>
      tx
        .select({ id: messages.id, channelAccountId: messages.channelAccountId })
        .from(messages)
        .where(and(eq(messages.status, 'queued'), eq(messages.direction, 'out'), lte(messages.nextAttemptAt, now)))
        .orderBy(asc(messages.nextAttemptAt), asc(messages.id))
        .limit(batch),
    );
    const paused = new Set<string>();
    let touched = 0;
    for (const m of due) {
      if (paused.has(m.channelAccountId)) continue;
      let r: DispatchResult;
      try {
        r = await this.dispatchOne(m.id, now);
      } catch (e) {
        // Un mensaje que revienta al prepararse no puede cortar la pasada: se aparta (con espera creciente y, al final, fallido) y los demás siguen
        this.log.error({ message_id: m.id, err: e instanceof Error ? e.name : 'desconocido' }, 'un mensaje de la cola no se pudo preparar; se aparta y siguen los demás');
        await this.setAside(m.id, now).catch(() => undefined);
        continue;
      }
      if (r.outcome === 'skipped') continue;
      touched += 1;
      if (r.outcome === 'retry') paused.add(m.channelAccountId);
    }
    return touched;
  }

  /** Cuenta como intento fallido un mensaje cuyo envío lanzó una excepción (su reserva se deshizo con la transacción): espera, y al agotar los intentos queda `failed`. */
  private async setAside(messageId: string, now: Date): Promise<void> {
    const failed = await this.db.withTenant(async (tx) => {
      const [m] = await tx.select({ attempts: messages.attempts }).from(messages).where(and(eq(messages.id, messageId), eq(messages.status, 'queued'))).for('update').limit(1);
      if (!m) return false;
      const attempts = m.attempts + 1;
      const last = attempts >= SEND_MAX_ATTEMPTS;
      await tx
        .update(messages)
        .set({
          attempts,
          status: last ? 'failed' : 'queued',
          nextAttemptAt: last ? null : new Date(now.getTime() + backoffMs(attempts)),
          error: last ? ERROR_TEXT['unavailable']! : null,
          meta: sql`${messages.meta} || ${JSON.stringify(last ? { send_retry: true, error_code: 'unavailable' } : { send_retry: true })}::jsonb`,
        })
        .where(eq(messages.id, messageId));
      return last;
    });
    if (failed) await this.announce(messageId);
  }

  /** Reserva el mensaje y reúne lo necesario para enviarlo; si no se puede enviar por algo local (conexión apagada, sin teléfono…), lo deja `failed` aquí mismo. */
  private async claim(messageId: string, now: Date): Promise<{ kind: 'skipped' } | { kind: 'failed'; code: string } | { kind: 'plan'; plan: SendPlan }> {
    const result = await this.db.withTenant(async (tx) => {
      const rows = await tx
        .update(messages)
        .set({ nextAttemptAt: new Date(now.getTime() + SEND_LEASE_MS), attempts: sql`${messages.attempts} + 1` })
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.status, 'queued'),
            eq(messages.direction, 'out'),
            sql`${messages.kind} <> 'note'`,
            lte(messages.nextAttemptAt, now),
          ),
        )
        .returning({ id: messages.id, conversationId: messages.conversationId, channelAccountId: messages.channelAccountId, body: messages.body, attempts: messages.attempts, kind: messages.kind, meta: messages.meta, replyToMessageId: messages.replyToMessageId, senderType: messages.senderType, sentAt: messages.sentAt });
      const m = rows[0];
      if (!m) return { kind: 'skipped' as const };

      const [ctx] = await tx
        .select({
          peerId: conversations.peerId,
          contactId: conversations.contactId,
          channelStatus: channelAccounts.status,
          channelDeletedAt: channelAccounts.deletedAt,
          provider: channelAccounts.provider,
          settings: channelAccounts.settings,
          lastInboundAt: conversations.lastInboundAt,
          sealed: channelAccounts.credentialsSealed,
          phoneNumberId: whatsappAccounts.phoneNumberId,
          numberActive: whatsappAccounts.active,
        })
        .from(conversations)
        .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
        .leftJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
        .where(eq(conversations.id, m.conversationId))
        .limit(1);

      const fail = async (code: string, text: string) => {
        await tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: await messageErrorText(tx, m.id, code, text), meta: sql`${messages.meta} || ${JSON.stringify({ error_code: code })}::jsonb` }).where(eq(messages.id, m.id));
        return { kind: 'failed' as const, code };
      };

      // V26 · 26.0: un mensaje que acompaña a otro no sale solo
      if (await previousMessageFailed(tx, m.meta)) return fail('previous_failed', PREVIOUS_FAILED_TEXT);
      if (await previousMessagePending(tx, m.meta)) {
        await tx.update(messages).set({ attempts: m.attempts - 1, nextAttemptAt: new Date(now.getTime() + DEPENDENCY_WAIT_MS) }).where(eq(messages.id, m.id));
        return { kind: 'skipped' as const };
      }

      // Messenger, Instagram y WhatsApp por Zernio (ADR-82, 82.3): sin credenciales por canal; las reglas de la ventana se deciden AQUÍ, en el momento de enviar
      if (ctx?.provider === SOCIAL_CHANNEL_PROVIDER) {
        if (ctx.channelDeletedAt !== null || ctx.channelStatus !== 'active' || !this.social) return fail('social_account', ERROR_TEXT['social_account']!);
        const prep = await prepareSocial(tx, this.social, m, { peerId: ctx.peerId, network: networkOf(ctx.provider, ctx.settings), lastInboundAt: ctx.lastInboundAt }, now);
        if (!prep.ok) return fail(prep.code, prep.text ?? ERROR_TEXT[prep.code]!);
        return { kind: 'plan' as const, plan: { messageId: m.id, channelAccountId: m.channelAccountId, attempts: m.attempts, text: m.body ?? '', to: '', phoneNumberId: '', accessToken: '', template: null, media: null, social: prep.plan, attInfo: null } };
      }

      // GoHighLevel (M7.4): sin número de WhatsApp ni token propio del canal; se escribe por la API de GHL con la conexión de la empresa
      if (ctx?.provider === 'ghl') {
        if (ctx.channelDeletedAt !== null || ctx.channelStatus !== 'active') return fail('ghl_credentials', ERROR_TEXT['ghl_credentials']!);
        if (m.kind !== 'text' || m.body === null) return fail('ghl_unsupported', GHL_UNSUPPORTED);
        if (!this.ghl) return fail('ghl_credentials', ERROR_TEXT['ghl_credentials']!);
        const prep = await this.ghl.prepare(tx, { id: m.conversationId, contactId: ctx.contactId });
        if (!prep.ok) return fail(prep.code, ERROR_TEXT[prep.code]!);
        return { kind: 'plan' as const, plan: { messageId: m.id, channelAccountId: m.channelAccountId, attempts: m.attempts, text: m.body, to: '', phoneNumberId: '', accessToken: '', template: null, media: null, ghl: prep.plan, attInfo: null } };
      }
      if (!ctx || ctx.channelDeletedAt !== null || ctx.channelStatus !== 'active' || !ctx.numberActive || ctx.phoneNumberId === null) return fail('channel_off', CHANNEL_OFF);
      const secrets = ctx.sealed ? this.vault.open(m.channelAccountId, ctx.sealed) : null;
      const accessToken = secrets?.['access_token'];
      if (!accessToken) return fail('credentials', CREDENTIALS_UNREADABLE);

      // A quien tiene teléfono se le escribe por su teléfono; a quien solo usa nombre de usuario, por su BSUID (ADR-81, 81.2)
      let to: string | null = phonePeer(ctx.peerId);
      if (!to) {
        const [p] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, ctx.contactId), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true))).limit(1);
        to = p ? p.e164.replace(/^\+/, '') : bsuidOf(ctx.peerId);
      }
      const isMedia = m.kind === 'image' || m.kind === 'video' || m.kind === 'audio' || m.kind === 'document' || m.kind === 'sticker';
      if (!to || (!isMedia && m.body === null)) return fail('no_recipient', NO_RECIPIENT);
      // Una respuesta citada (v13 S3.3): se busca el id que el proveedor le dio al mensaje citado
      let replyTo: QuotedMessage | null = null;
      if (m.replyToMessageId && m.kind === 'text') {
        const [q] = await tx.select({ externalId: messages.externalId, direction: messages.direction, body: messages.body }).from(messages).where(eq(messages.id, m.replyToMessageId)).limit(1);
        if (q?.externalId) replyTo = { externalId: q.externalId, fromMe: q.direction === 'out', text: q.body };
      }
      let template: SendPlan['template'] = null;
      let headerInfo: { storageKey: string; mimeType: string; filename: string | null; kind: TemplateHeaderFile['kind'] } | null = null;
      if (m.kind === 'template') {
        const t = m.meta['template'] as { name?: unknown; language?: unknown; send?: unknown } | undefined;
        if (!t || typeof t.name !== 'string' || typeof t.language !== 'string' || !Array.isArray(t.send)) return fail('template_data', TEMPLATE_DATA);
        template = { name: t.name, language: t.language, components: t.send as TemplateSendComponent[] };
        // Plantilla con archivo en el encabezado (ADR-86): su archivo es el adjunto saliente del mismo mensaje (la lectura del almacenamiento va FUERA de la transacción, abajo)
        const hm = (m.meta['template'] as { header_media?: { format?: unknown } }).header_media;
        if (hm) {
          const [att] = await tx.select({ storageKey: messageAttachments.storageKey, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, kind: messageAttachments.kind, state: messageAttachments.state, scanStatus: messageAttachments.scanStatus }).from(messageAttachments).where(and(eq(messageAttachments.messageId, m.id), eq(messageAttachments.direction, 'out'))).limit(1);
          if (!att || att.state !== 'ready' || !att.storageKey || att.scanStatus === 'infected' || att.kind !== hm.format) return fail('attachment_data', ATTACHMENT_DATA);
          headerInfo = { storageKey: att.storageKey, mimeType: att.mimeType, filename: att.filename, kind: att.kind as TemplateHeaderFile['kind'] };
        }
      }
      // Adjunto: resolver su archivo (la lectura del storage va FUERA de la transacción, abajo)
      let attInfo: { storageKey: string; mimeType: string; filename: string | null; kind: MediaKind } | null = null;
      if (isMedia) {
        const [att] = await tx.select({ storageKey: messageAttachments.storageKey, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, kind: messageAttachments.kind, state: messageAttachments.state, scanStatus: messageAttachments.scanStatus }).from(messageAttachments).where(and(eq(messageAttachments.messageId, m.id), eq(messageAttachments.direction, 'out'))).limit(1);
        if (!att || att.state !== 'ready' || !att.storageKey) return fail('attachment_data', ATTACHMENT_DATA);
        attInfo = { storageKey: att.storageKey, mimeType: att.mimeType, filename: att.filename, kind: att.kind as MediaKind };
      }
      const contactRequest = m.kind === 'interactive' && m.meta['contact_request'] === true;
      if (contactRequest && m.body === null) return fail('no_recipient', NO_RECIPIENT);
      return { kind: 'plan' as const, plan: { messageId: m.id, channelAccountId: m.channelAccountId, attempts: m.attempts, text: m.body ?? '', to, phoneNumberId: ctx.phoneNumberId, accessToken, template, attInfo, headerInfo, replyTo, contactRequest } as unknown as SendPlan & { attInfo: typeof attInfo; headerInfo: typeof headerInfo } };
    });
    if (result.kind !== 'plan') return result;
    const plan = result.plan;
    if (plan.social) {
      const social = plan.social;
      if (social.file) {
        try {
          social.url = await this.files.providerLink(social.file.storageKey, social.file.kind, social.file.mimeType, social.file.filename, social.queuedAt);
        } catch {
          await this.db.withTenant((tx) => tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: STORAGE_UNAVAILABLE, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: 'storage_unavailable' })}::jsonb` }).where(eq(messages.id, plan.messageId)));
          return { kind: 'failed', code: 'storage_unavailable' as const };
        }
      }
      if (social.headerMedia) {
        try {
          social.headerMediaUrl = await this.files.providerLink(social.headerMedia.storageKey, social.headerMedia.kind, social.headerMedia.mimeType, social.headerMedia.filename, social.queuedAt);
        } catch {
          await this.db.withTenant((tx) => tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: STORAGE_UNAVAILABLE, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: 'storage_unavailable' })}::jsonb` }).where(eq(messages.id, plan.messageId)));
          return { kind: 'failed', code: 'storage_unavailable' as const };
        }
      }
      return { kind: 'plan' as const, plan: { messageId: plan.messageId, channelAccountId: plan.channelAccountId, attempts: plan.attempts, text: plan.text, to: '', phoneNumberId: '', accessToken: '', template: null, media: null, social } };
    }
    if (plan.ghl) return { kind: 'plan' as const, plan: { messageId: plan.messageId, channelAccountId: plan.channelAccountId, attempts: plan.attempts, text: plan.text, to: '', phoneNumberId: '', accessToken: '', template: null, media: null, ghl: plan.ghl } };
    if (plan.attInfo) {
      let mediaBytes: Buffer;
      const mediaInfo = { kind: plan.attInfo.kind, mimeType: plan.attInfo.mimeType, filename: plan.attInfo.filename, caption: plan.text || null };
      try {
        mediaBytes = await this.files.read(plan.attInfo.storageKey);
      } catch {
        await this.db.withTenant((tx) => tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: STORAGE_UNAVAILABLE, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: 'storage_unavailable' })}::jsonb` }).where(eq(messages.id, plan.messageId)));
        return { kind: 'failed', code: 'storage_unavailable' as const };
      }
      // caption solo para imagen/video/documento; audio/sticker no llevan
      const captionable = mediaInfo.kind === 'image' || mediaInfo.kind === 'video' || mediaInfo.kind === 'document';
      return { kind: 'plan' as const, plan: { messageId: plan.messageId, channelAccountId: plan.channelAccountId, attempts: plan.attempts, text: plan.text, to: plan.to, phoneNumberId: plan.phoneNumberId, accessToken: plan.accessToken, template: null, media: { kind: mediaInfo.kind, mimeType: mediaInfo.mimeType, filename: mediaInfo.filename, bytes: mediaBytes, caption: captionable ? mediaInfo.caption : null } } };
    }
    // Plantilla con archivo en el encabezado: se lee del almacenamiento y viaja con la plantilla (el adaptador lo sube al proveedor)
    let template = plan.template;
    if (template && plan.headerInfo) {
      try {
        template = { ...template, headerMedia: { kind: plan.headerInfo.kind, mimeType: plan.headerInfo.mimeType, filename: plan.headerInfo.filename, bytes: await this.files.read(plan.headerInfo.storageKey) } };
      } catch {
        await this.db.withTenant((tx) => tx.update(messages).set({ status: 'failed', nextAttemptAt: null, error: STORAGE_UNAVAILABLE, meta: sql`${messages.meta} || ${JSON.stringify({ error_code: 'storage_unavailable' })}::jsonb` }).where(eq(messages.id, plan.messageId)));
        return { kind: 'failed', code: 'storage_unavailable' as const };
      }
    }
    return { kind: 'plan' as const, plan: { messageId: plan.messageId, channelAccountId: plan.channelAccountId, attempts: plan.attempts, text: plan.text, to: plan.to, phoneNumberId: plan.phoneNumberId, accessToken: plan.accessToken, template, media: null, replyTo: plan.replyTo ?? null, contactRequest: plan.contactRequest ?? false } };
  }
}
