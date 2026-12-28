import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { contacts, conversationParticipants, conversations, Database, messages, pushSubscriptions, queueMembers } from '../../db';
import { uuidv7 } from '@sales-smart/shared';
import { ForbiddenError, TooManyAttemptsError, ValidationError } from '../../errors';
import { WindowLimiter } from '../../http';
import type { AppLogger } from '../../logger';
import { PlatformContext, TenantContext } from '../../tenant';
import { APP_LOGGER, APP_CONFIG } from '../../tokens';
import { isAllowedPushEndpoint } from './push-endpoint';
import { PUSH_SENDER, type PushSender } from './push.port';
import type { EndpointInput, SubscribeInput } from './push.dto';

const BODY_CHARS = 90;
const KIND_TEXT: Readonly<Record<string, string>> = { image: '📷 Foto', audio: '🎤 Audio', video: '🎥 Video', document: '📄 Documento', sticker: 'Sticker', location: '📍 Ubicación', contacts: 'Contacto' };

export interface PushConfigView {
  /** ¿El servidor puede mandar notificaciones push? (adaptador y claves VAPID listos) */
  enabled: boolean;
  /** Clave pública VAPID (no es secreta) para que el navegador se suscriba. */
  public_key: string | null;
}
export interface PushTestView {
  /** Navegadores a los que el servicio de push aceptó el aviso. */
  sent: number;
  /** Navegadores que ya no existen (se dieron de baja). */
  gone: number;
  /** Rechazos o errores del servicio de push. */
  failed: number;
}
export interface PushStatusView {
  subscribed: boolean;
  show_text: boolean;
}

/** Por qué un suceso no produjo ningún envío (V27): queda en el registro para responder «¿por qué no le llegó?». */
type SkipReason = 'push_disabled' | 'no_recipients' | 'all_watching' | 'no_subscriptions';
interface Tally {
  recipients: number;
  subscriptions: number;
  sent: number;
  gone: number;
  failed: number;
}
const EMPTY: Tally = { recipients: 0, subscriptions: 0, sent: 0, gone: 0, failed: 0 };
type Subscription = typeof pushSubscriptions.$inferSelect;

/**
 * Notificaciones push del navegador (v6 fase E, ADR-64). Tenant: la persona y la empresa salen del contexto verificado. Cada navegador (`endpoint`) está suscrito una vez por empresa. Las
 * direcciones de suscripción NUNCA se devuelven y solo se aceptan las de los servicios de push de los navegadores (anti-SSRF). El aviso de un mensaje entrante va al responsable de la
 * conversación (o, sin responsable, a quienes la pueden ver), nunca a quien no la puede abrir; el texto del mensaje solo viaja si esa persona lo eligió.
 */
@Injectable()
export class PushService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(PUSH_SENDER) private readonly sender: PushSender,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** Una prueba cada 10 s por persona: sirve para verificar la cadena, no para llenar el navegador. */
  private readonly testLimiter = new WindowLimiter(1, 10_000);

  config(): PushConfigView {
    return { enabled: this.cfg.push.enabled, public_key: this.cfg.push.enabled ? (this.cfg.push.vapidPublicKey ?? null) : null };
  }

  private me(): string {
    const id = TenantContext.current().userId;
    if (!id) throw new ForbiddenError();
    return id;
  }

  async status(input: EndpointInput): Promise<PushStatusView> {
    const userId = this.me();
    const [row] = await this.db.withTenant((tx) =>
      tx.select({ showText: pushSubscriptions.showText }).from(pushSubscriptions).where(and(eq(pushSubscriptions.endpoint, input.endpoint), eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt))).limit(1),
    );
    return { subscribed: row !== undefined, show_text: row?.showText ?? false };
  }

  /** Suscribe (o actualiza) este navegador para la persona. Si el navegador era de otra persona de la misma empresa, pasa a esta (el mismo equipo compartido). */
  async subscribe(input: SubscribeInput, userAgent: string | undefined): Promise<PushStatusView> {
    if (!this.cfg.push.enabled) throw new ValidationError([{ path: 'push', code: 'push_disabled', message: 'Las notificaciones push no están activadas en este servidor' }]);
    if (!isAllowedPushEndpoint(input.endpoint)) throw new ValidationError([{ path: 'endpoint', code: 'endpoint_not_allowed', message: 'Esa dirección de suscripción no es de un servicio de notificaciones push conocido' }]);
    const userId = this.me();
    const ua = userAgent?.slice(0, 200) ?? null;
    await this.db.withTenant((tx) =>
      tx
        .insert(pushSubscriptions)
        .values({ userId, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, showText: input.show_text, userAgent: ua })
        .onConflictDoUpdate({ target: [pushSubscriptions.organizationId, pushSubscriptions.endpoint], set: { userId, p256dh: input.keys.p256dh, auth: input.keys.auth, showText: input.show_text, userAgent: ua, revokedAt: null } }),
    );
    return { subscribed: true, show_text: input.show_text };
  }

  /**
   * «Enviar notificación de prueba»: manda un aviso a TODOS los navegadores vigentes de esta persona en esta empresa, sin depender de conversaciones. Lleva `force` para que el service worker la
   * muestre aunque la aplicación esté a la vista. Solo a quien la pide (nunca a otra persona).
   */
  async sendTest(): Promise<PushTestView> {
    if (!this.cfg.push.enabled) throw new ValidationError([{ path: 'push', code: 'push_disabled', message: 'Las notificaciones push no están activadas en este servidor' }]);
    const userId = this.me();
    const taken = this.testLimiter.take(`${TenantContext.current().organizationId}:${userId}`);
    if (!taken.ok) throw new TooManyAttemptsError(taken.retryAfterSeconds);
    const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt))));
    const payload = JSON.stringify({ title: 'Notificación de prueba', body: 'Si ves esto, las notificaciones de Sales Smart funcionan en este navegador.', url: '/settings/notifications', tag: 'push-test', force: true, kind: 'test', organization_id: TenantContext.current().organizationId });
    const out: PushTestView = { sent: 0, gone: 0, failed: 0 };
    const goneIds: string[] = [];
    for (const s of subs) {
      const r = await this.sender.send({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, payload);
      if (r === 'sent') out.sent += 1;
      else if (r === 'gone') {
        out.gone += 1;
        goneIds.push(s.id);
      } else out.failed += 1;
    }
    if (goneIds.length > 0) await this.db.withTenant((tx) => tx.update(pushSubscriptions).set({ revokedAt: new Date() }).where(inArray(pushSubscriptions.id, goneIds)));
    return out;
  }

  /**
   * Aviso de una venta nueva (v13 S4.2) a las personas dadas (la administración de la empresa, también quien la registró si es administrador). Sin el permiso de mostrar el texto, no lleva ni vendedor,
   * ni monto, ni cliente. Corre dentro del contexto de la empresa de quien registró la venta. Mejor esfuerzo: nunca lanza. Deja UNA línea de registro con los conteos (sin datos personales).
   */
  async notifySale(recipients: ReadonlyArray<{ userId: string; notificationId: string }>, n: { saleId: string; authorId: string; seller: string; amount: string; contact: string }): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    const log = (tally: Tally, reason?: SkipReason): void => this.log.info({ org_id: organizationId, sale_id: n.saleId, ...tally, ...(reason ? { reason } : {}) }, 'push: aviso de venta nueva');
    if (!this.cfg.push.enabled) return log({ ...EMPTY, recipients: recipients.length }, 'push_disabled');
    if (recipients.length === 0) return log(EMPTY, 'no_recipients');
    try {
      const noticeOf = new Map(recipients.map((r) => [r.userId, r.notificationId]));
      const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(inArray(pushSubscriptions.userId, [...noticeOf.keys()]), isNull(pushSubscriptions.revokedAt))));
      const tally = await this.deliver(subs, (s) =>
        // `notification_id` y `own` sirven para que una pestaña abierta suene una sola vez y no lo haga por una venta propia
        JSON.stringify({ title: 'Nueva venta', body: s.showText ? `${n.seller} · ${n.amount} · ${n.contact}` : 'Se registró una venta nueva', url: '/sales', tag: `sale-${n.saleId}`, kind: 'sale', organization_id: organizationId, notification_id: noticeOf.get(s.userId), own: s.userId === n.authorId }),
      );
      log({ ...tally, recipients: noticeOf.size }, subs.length === 0 ? 'no_subscriptions' : undefined);
    } catch (e) {
      this.log.warn({ org_id: organizationId, sale_id: n.saleId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudo avisar de una venta nueva');
    }
  }

  /**
   * «El cliente respondió a tu seguimiento» (ADR-87). Reemplaza el aviso de «mensaje nuevo» de esa misma respuesta (el que la quita es el servicio de tiempo real). Sin el permiso de mostrar el texto no dice el paso.
   * Corre dentro del contexto de la empresa. Mejor esfuerzo: nunca lanza.
   */
  async notifyFollowUpReply(recipients: ReadonlyArray<{ userId: string; notificationId: string }>, n: { conversationId: string; messageId: string; step: number }): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    const log = (tally: Tally, reason?: SkipReason): void => this.log.info({ org_id: organizationId, conversation_id: n.conversationId, ...tally, ...(reason ? { reason } : {}) }, 'push: respondió a un seguimiento');
    if (!this.cfg.push.enabled) return log({ ...EMPTY, recipients: recipients.length }, 'push_disabled');
    if (recipients.length === 0) return log(EMPTY, 'no_recipients');
    try {
      const noticeOf = new Map(recipients.map((r) => [r.userId, r.notificationId]));
      const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(inArray(pushSubscriptions.userId, [...noticeOf.keys()]), isNull(pushSubscriptions.revokedAt))));
      const tally = await this.deliver(subs, (s) =>
        JSON.stringify({ title: 'Respondió a tu seguimiento', body: s.showText ? (n.step > 0 ? `El cliente respondió después del paso ${n.step}` : 'El cliente respondió al seguimiento') : 'Revisa tus avisos', url: `/inbox/${n.conversationId}`, tag: `follow-up-${n.conversationId}`, kind: 'follow_up', organization_id: organizationId, notification_id: noticeOf.get(s.userId) }),
      );
      log({ ...tally, recipients: noticeOf.size }, subs.length === 0 ? 'no_subscriptions' : undefined);
    } catch (e) {
      this.log.warn({ org_id: organizationId, conversation_id: n.conversationId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudo avisar de la respuesta a un seguimiento');
    }
  }

  /**
   * «Prospecto calificado» (ADR-102), a quien atiende o a la administración. Sin el permiso de mostrar el texto no dice ni quién es ni qué le interesa. Mejor esfuerzo: nunca lanza.
   */
  async notifyQualified(recipients: ReadonlyArray<{ userId: string; notificationId: string }>, n: { conversationId: string; contact: string; interest: string }): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    const log = (tally: Tally, reason?: SkipReason): void => this.log.info({ org_id: organizationId, conversation_id: n.conversationId, ...tally, ...(reason ? { reason } : {}) }, 'push: prospecto calificado');
    if (!this.cfg.push.enabled) return log({ ...EMPTY, recipients: recipients.length }, 'push_disabled');
    if (recipients.length === 0) return log(EMPTY, 'no_recipients');
    try {
      const noticeOf = new Map(recipients.map((r) => [r.userId, r.notificationId]));
      const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(inArray(pushSubscriptions.userId, [...noticeOf.keys()]), isNull(pushSubscriptions.revokedAt))));
      const tally = await this.deliver(subs, (s) =>
        JSON.stringify({ title: 'Prospecto calificado', body: s.showText ? `${n.contact} · ${n.interest}` : 'Revisa tus avisos', url: `/inbox/${n.conversationId}`, tag: `qualified-${n.conversationId}`, kind: 'qualification', organization_id: organizationId, notification_id: noticeOf.get(s.userId) }),
      );
      log({ ...tally, recipients: noticeOf.size }, subs.length === 0 ? 'no_subscriptions' : undefined);
    } catch (e) {
      this.log.warn({ org_id: organizationId, conversation_id: n.conversationId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudo avisar de un prospecto calificado');
    }
  }

  /**
   * Aviso de una cita (V28, PR 5b) a las personas dadas. Sin el permiso de mostrar el texto no lleva ni cliente ni hora. Corre dentro del contexto de la empresa. Mejor esfuerzo: nunca lanza.
   */
  async notifyAppointment(recipients: ReadonlyArray<{ userId: string; notificationId: string }>, n: { appointmentId: string; title: string; body: string }): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    const log = (tally: Tally, reason?: SkipReason): void => this.log.info({ org_id: organizationId, appointment_id: n.appointmentId, ...tally, ...(reason ? { reason } : {}) }, 'push: aviso de una cita');
    if (!this.cfg.push.enabled) return log({ ...EMPTY, recipients: recipients.length }, 'push_disabled');
    if (recipients.length === 0) return log(EMPTY, 'no_recipients');
    try {
      const noticeOf = new Map(recipients.map((r) => [r.userId, r.notificationId]));
      const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(inArray(pushSubscriptions.userId, [...noticeOf.keys()]), isNull(pushSubscriptions.revokedAt))));
      const tally = await this.deliver(subs, (s) =>
        JSON.stringify({ title: n.title, body: s.showText ? n.body : 'Revisa tus avisos', url: `/agenda?appointment=${n.appointmentId}`, tag: `appointment-${n.appointmentId}`, kind: 'appointment', organization_id: organizationId, notification_id: noticeOf.get(s.userId) }),
      );
      log({ ...tally, recipients: noticeOf.size }, subs.length === 0 ? 'no_subscriptions' : undefined);
    } catch (e) {
      this.log.warn({ org_id: organizationId, appointment_id: n.appointmentId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudo avisar de una cita');
    }
  }

  /** Envía a cada navegador, da de baja los que ya no existen y anota cuándo se envió a los demás. */
  private async deliver(subs: readonly Subscription[], payloadFor: (s: Subscription) => string): Promise<Tally> {
    const gone: string[] = [];
    const sentIds: string[] = [];
    let failed = 0;
    for (const s of subs) {
      const r = await this.sender.send({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, payloadFor(s));
      if (r === 'gone') gone.push(s.id);
      else if (r === 'sent') sentIds.push(s.id);
      else failed += 1;
    }
    if (gone.length > 0) await this.db.withTenant((tx) => tx.update(pushSubscriptions).set({ revokedAt: new Date() }).where(inArray(pushSubscriptions.id, gone)));
    if (sentIds.length > 0) await this.db.withTenant((tx) => tx.update(pushSubscriptions).set({ lastSentAt: new Date() }).where(inArray(pushSubscriptions.id, sentIds)));
    return { recipients: 0, subscriptions: subs.length, sent: sentIds.length, gone: gone.length, failed };
  }

  /** Da de baja TODOS los navegadores de una persona en la empresa del contexto (se cerraron sus sesiones o salió del equipo; V27). */
  async revokeUser(userId: string): Promise<number> {
    const rows = await this.db.withTenant((tx) => tx.update(pushSubscriptions).set({ revokedAt: new Date() }).where(and(eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt))).returning({ id: pushSubscriptions.id }));
    return rows.length;
  }

  /** Lo mismo en varias empresas (restablecer el acceso, que cierra todas las sesiones): cada una bajo SU contexto, saliendo del de quien actúa. Nunca lanza: un fallo se registra. */
  async revokeUserIn(userId: string, organizationIds: readonly string[]): Promise<void> {
    for (const organizationId of organizationIds) {
      try {
        await TenantContext.detach(() => PlatformContext.detach(() => TenantContext.run({ organizationId, requestId: uuidv7() }, () => this.revokeUser(userId))));
      } catch (e) {
        this.log.warn({ org_id: organizationId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudieron dar de baja los navegadores de una persona');
      }
    }
  }

  /** Da de baja este navegador para la persona (solo el suyo: el de otra persona no se toca). */
  async unsubscribe(input: EndpointInput): Promise<PushStatusView> {
    const userId = this.me();
    await this.db.withTenant((tx) =>
      tx.update(pushSubscriptions).set({ revokedAt: new Date() }).where(and(eq(pushSubscriptions.endpoint, input.endpoint), eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt))),
    );
    return { subscribed: false, show_text: false };
  }

  /**
   * Avisa de un mensaje entrante (v13 S4.1: UNA notificación por mensaje). Lo llama el tiempo real (fuera de cualquier petición) con las personas que pueden ver la conversación (`candidates`:
   * dueño, colaboradores vigentes y quien ve todo, siempre con permiso de leer el Inbox) y con las que la están MIRANDO en este instante (`watching`: a ellas no). Aquí se decide a quién:
   *  - con responsable: él y los colaboradores con acceso vigente;
   *  - sin responsable: los miembros activos del departamento de la conversación que puedan verla (y, si ninguno puede o no tiene departamento, todas las personas que la ven). Nunca a quien no
   *    puede abrirla: el aviso lleva el nombre del cliente.
   * Solo cuentan los mensajes del cliente: lo propio, lo automático, lo del agente de IA y las notas son de salida. Cada aviso lleva su propia etiqueta (no se reemplazan entre sí). Mejor esfuerzo:
   * nunca lanza (el mensaje ya está en la bandeja).
   */
  async notifyInbound(organizationId: string, conversationId: string, messageId: string, candidates: ReadonlySet<string>, watching: ReadonlySet<string> = new Set()): Promise<void> {
    // UNA línea por suceso con los conteos (sin textos, teléfonos ni direcciones): responde «¿por qué no le llegó?»
    const log = (tally: Tally, reason?: SkipReason): void => this.log.info({ org_id: organizationId, conversation_id: conversationId, message_id: messageId, ...tally, ...(reason ? { reason } : {}) }, 'push: aviso de mensaje entrante');
    if (!this.cfg.push.enabled) return log(EMPTY, 'push_disabled');
    if (candidates.size === 0) return log(EMPTY, 'no_recipients');
    try {
      await TenantContext.run({ organizationId }, async () => {
        const [row] = await this.db.withTenant((tx) =>
          tx
            .select({ ownerId: conversations.ownerId, queueId: conversations.queueId, contact: contacts.name, kind: messages.kind, body: messages.body, direction: messages.direction })
            .from(messages)
            .innerJoin(conversations, and(eq(conversations.organizationId, messages.organizationId), eq(conversations.id, messages.conversationId)))
            .innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId)))
            .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)))
            .limit(1),
        );
        if (!row || row.direction !== 'in') return;
        let who: string[];
        if (row.ownerId) {
          const collaborators = await this.db.withTenant((tx) => tx.select({ userId: conversationParticipants.userId }).from(conversationParticipants).where(and(eq(conversationParticipants.conversationId, conversationId), isNull(conversationParticipants.revokedAt))));
          who = [row.ownerId, ...collaborators.map((c) => c.userId)].filter((u) => candidates.has(u));
        } else {
          const dept = row.queueId ? await this.db.withTenant((tx) => tx.select({ userId: queueMembers.userId }).from(queueMembers).where(and(eq(queueMembers.queueId, row.queueId!), eq(queueMembers.active, true)))) : [];
          const inDept = dept.map((d) => d.userId).filter((u) => candidates.has(u));
          who = inDept.length > 0 ? inDept : [...candidates];
        }
        const wanted = [...new Set(who)];
        const recipients = wanted.filter((u) => !watching.has(u));
        if (recipients.length === 0) return log(EMPTY, wanted.length > 0 ? 'all_watching' : 'no_recipients');
        const subs = await this.db.withTenant((tx) => tx.select().from(pushSubscriptions).where(and(inArray(pushSubscriptions.userId, recipients), isNull(pushSubscriptions.revokedAt))));
        const text = (row.body ?? '').replace(/\s+/g, ' ').trim();
        const shown = row.kind === 'text' && text !== '' ? (text.length > BODY_CHARS ? `${text.slice(0, BODY_CHARS - 1)}…` : text) : (KIND_TEXT[row.kind] ?? 'Mensaje nuevo');
        const tally = await this.deliver(subs, (s) => JSON.stringify({ title: row.contact, body: s.showText ? shown : 'Mensaje nuevo', conversation_id: conversationId, message_id: messageId, url: `/inbox/${conversationId}`, tag: `msg-${messageId}`, kind: 'msg', organization_id: organizationId }));
        log({ ...tally, recipients: recipients.length }, subs.length === 0 ? 'no_subscriptions' : undefined);
      });
    } catch (e) {
      this.log.warn({ organization_id: organizationId, err: e instanceof Error ? e.name : 'Error' }, 'push: no se pudo avisar de un mensaje entrante');
    }
  }
}
