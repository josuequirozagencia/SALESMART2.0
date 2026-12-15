import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { contactPhones, conversations, Database, messageAttachments, messages, type TenantTx } from '../../db';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { PhoneRequestService, type SocialNetwork } from '../conversations';
import { NotificationsService } from '../notifications';
import { SOCIAL_CHANNEL_PROVIDER } from '../social';
import { resendOf } from './social-send';
import { OrgDirectoryService, OrgMembersService } from '../organizations';
import { QuickRepliesService, type ResolvedQuickReplyView } from '../quick-replies';
import { RealtimeService } from '../realtime';
import { SlaService } from '../sla';
import { checkHeaderFile, renderedText, TemplatesService, type TemplateList } from '../templates';
import { assertCanReply, assertWindowOpen, loadConversation, scopeOf, type ConversationRow, type InboxAccess, type InboxScope } from './inbox.access';
import { typedByPerson } from './typed-by-person';
import type { NoteDto, ReplyDto, SendMediaDto, SendTemplateDto } from './inbox.dto';
import { messageView, type MessageView } from './inbox.views';
import { MentionsService } from './mentions.service';
import { MessageQuotesService } from './message-quotes.service';
import { OutboundDispatcher } from './outbound-dispatcher.service';

/** Lo que un envío humano pone en el mensaje: texto o plantilla ya armada. */
interface Outgoing {
  kind: 'text' | 'template' | 'interactive';
  body: string;
  meta: Record<string, unknown>;
  /** ¿Solo se puede enviar dentro de las 24 h del último mensaje del cliente? (el texto sí; una plantilla, no). */
  needsWindow: boolean;
  /** Lo está escribiendo la persona ahora (en Messenger e Instagram puede salir hasta 7 días después, ADR-82); un programado, no. */
  typedNow?: boolean;
  /** El mensaje de la misma conversación al que esta respuesta cita (v13 S3.3). */
  replyToId?: string | null;
  /** Un adjunto ya subido que acompaña al mensaje (el archivo del encabezado de una plantilla, ADR-86): se enlaza al mensaje al guardarlo. */
  attachmentId?: string;
}

/** Lo que `enqueue` le dice a quien arma el mensaje sobre la conexión por la que saldrá. */
interface ChannelInfo {
  provider: string;
  network: SocialNetwork | null;
}

/**
 * Lo que una persona escribe en una conversación (M5.4, ADR-50): respuestas al cliente y notas internas.
 *  - RESPONDER: solo quien tiene asignada la conversación, abierta, con la conexión activa y dentro de las 24 h del último mensaje del cliente (si no, 409 `WINDOW_CLOSED`;
 *    pasada la ventana solo se admiten plantillas: ver más abajo). El mensaje se guarda `queued` junto con el cambio de la conversación (pasa a «esperando al cliente»;
 *    si estaba pendiente, queda aceptada) y se intenta enviar al instante; si el proveedor falla, la tarea periódica lo reintenta con espera creciente. La petición
 *    NUNCA falla por culpa del proveedor: el resultado queda en el estado del mensaje.
 *  - PLANTILLA (M5.6a): una plantilla aprobada de la conexión de la conversación, con sus variables ya resueltas. Mismas reglas de quién puede responder, pero DENTRO O
 *    FUERA de las 24 h (fuera es lo único permitido). Es un mensaje humano: detiene el SLA y deja la conversación «esperando al cliente», igual que responder.
 *  - NOTA INTERNA: la ve quien pueda ver la conversación; nunca sale al cliente (tipo `note` con estado `internal`: ningún camino de envío la toma) y no mueve la conversación.
 *  - REINTENTAR un mensaje fallido.
 * El texto de un mensaje es dato personal: no va a logs ni a la auditoría.
 */
@Injectable()
export class OutboundService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(OutboundDispatcher) private readonly dispatcher: OutboundDispatcher,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(QuickRepliesService) private readonly quickReplies: QuickRepliesService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(MentionsService) private readonly mentions: MentionsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(MessageQuotesService) private readonly quotes: MessageQuotesService,
    @Inject(PhoneRequestService) private readonly phoneRequests: PhoneRequestService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  async reply(access: InboxAccess, conversationId: string, dto: ReplyDto): Promise<MessageView> {
    return this.send(scopeOf(access), conversationId, () => Promise.resolve({ kind: 'text', body: dto.text, meta: {}, needsWindow: true, typedNow: true, replyToId: dto.reply_to_message_id ?? null }));
  }

  /** Envía un adjunto ya subido (M5.6d): un mensaje cuyo contenido sale de `message_attachments`. Un adjunto por mensaje. */
  async sendMedia(access: InboxAccess, conversationId: string, dto: SendMediaDto): Promise<MessageView> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const now = new Date();
    const timeZone = (await this.directory.current()).timeZone;
    const messageId = await this.db.withTenant(async (tx) => {
      const { c, channel, collab } = await loadConversation(tx, scope, conversationId, true);
      assertCanReply(scope, c, channel.state, collab, channel.provider);
      // Solo GoHighLevel es de solo texto. WhatsApp por QR no tiene ventana de 24 h pero sí envía archivos (no usar `hasWindow` como si dijera «es GHL»)
      if (channel.provider === 'ghl') throw new ConflictError('GHL_TEXT_ONLY', 'Por ahora, por GoHighLevel solo se pueden enviar mensajes de texto');
      assertWindowOpen(c.lastInboundAt, now, channel, true);
      const [att] = await tx.select({ id: messageAttachments.id, conversationId: messageAttachments.conversationId, kind: messageAttachments.kind, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, state: messageAttachments.state, scanStatus: messageAttachments.scanStatus, storageKey: messageAttachments.storageKey, messageId: messageAttachments.messageId }).from(messageAttachments).where(and(eq(messageAttachments.id, dto.attachment_id), eq(messageAttachments.conversationId, conversationId), eq(messageAttachments.direction, 'out'))).limit(1);
      // 404 uniforme: un archivo de OTRA conversación (aunque sea de la misma empresa y la persona no la vea) no se distingue de uno que no existe
      if (!att) throw new NotFoundError();
      if (att.messageId !== null) throw new ConflictError('ATTACHMENT_ALREADY_SENT', 'El archivo ya se envió');
      if (att.state !== 'ready' || att.scanStatus === 'infected' || att.scanStatus === 'pending' || att.scanStatus === 'error' || !att.storageKey) {
        if (att.scanStatus === 'infected' || att.state === 'infected') throw new ConflictError('ATTACHMENT_INFECTED', 'El antivirus bloqueó este archivo');
        if (att.state === 'expired') throw new ConflictError('ATTACHMENT_EXPIRED', 'El archivo venció');
        if (att.state === 'failed') throw new ConflictError('ATTACHMENT_FAILED', 'El archivo no se pudo obtener: súbelo de nuevo');
        throw new ConflictError('ATTACHMENT_NOT_READY', 'El archivo todavía no está listo');
      }
      const body = (dto.caption?.trim() ?? '') || null;
      const captionable = att.kind === 'image' || att.kind === 'video' || att.kind === 'document';
      if (body !== null && /\p{Cc}/u.test(body.replace(/[\n\r\t]/g, ''))) throw new ConflictError('ATTACHMENT_CAPTION_INVALID', 'El pie contiene caracteres no permitidos');
      const finalBody = captionable ? body : null;
      if (att.kind === 'audio' || att.kind === 'sticker') {
        // audio y sticker no llevan pie
      }
      const [m] = await tx
        .insert(messages)
        .values({ conversationId, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'human', kind: att.kind, body: finalBody, meta: {}, status: 'queued', sentAt: now, createdBy: scope.userId, attempts: 0, nextAttemptAt: now })
        .returning({ id: messages.id });
      await tx.update(messageAttachments).set({ messageId: m!.id, updatedAt: now }).where(eq(messageAttachments.id, att.id));
      const at = now.toISOString();
      await tx.update(conversations).set({ status: 'waiting', lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${at}::timestamptz), ${at}::timestamptz)`, unreadCount: 0, updatedAt: now }).where(eq(conversations.id, conversationId));
      await this.sla.stopOnReply(tx, conversationId, m!.id, { now, timeZone });
      if (c.status === 'pending') await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'status', oldValue: 'pending', newValue: 'waiting' });
      return m!.id;
    });
    return this.sendNow(messageId);
  }

  /** Las plantillas que esta persona puede enviar en esta conversación (las de SU conexión). Mismas reglas de acceso que responder. */
  async listTemplates(access: InboxAccess, conversationId: string): Promise<TemplateList> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const found = await this.db.withTenant(async (tx) => {
      const { c, channel, collab } = await loadConversation(tx, scope, conversationId);
      assertCanReply(scope, c, channel.state, collab, channel.provider);
      return { channelId: c.channelAccountId, provider: channel.provider, network: channel.network };
    });
    // GoHighLevel (M7.4), Messenger e Instagram no tienen plantillas de WhatsApp: lista vacía en vez de consultar por un canal que no las admite
    if (found.provider === 'ghl' || (found.provider === 'zernio' && found.network !== 'whatsapp')) return { items: [], synced_at: null, sync_error: null };
    // Las plantillas con archivo en el encabezado también se envían por WhatsApp vía Zernio (API v2, extensión de ADR-86): sin filtro extra aquí
    return this.templates.forChannel(found.channelId);
  }

  /**
   * Las respuestas rápidas que esta persona puede usar (las suyas y las compartidas) ya resueltas para el contacto de ESTA conversación (M5.6b). Basta con poder verla y
   * tener permiso de responder: el selector se ofrece mientras se escribe, y quien lo use verá igual los avisos de por qué no puede enviar. Los datos de identidad (nombre de quien
   * escribe y de la empresa) se leen antes de la transacción.
   */
  async listQuickReplies(access: InboxAccess, conversationId: string, lib: { manage: boolean } | null): Promise<{ items: ResolvedQuickReplyView[] }> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const [orgName, labels] = await Promise.all([this.directory.organizationName(), this.members.labels([scope.userId])]);
    const agentName = labels.get(scope.userId)?.name ?? '';
    return this.db.withTenant(async (tx) => {
      const { c, contactName } = await loadConversation(tx, scope, conversationId);
      const [phone] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, c.contactId), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true))).limit(1);
      return this.quickReplies.resolvedFor(tx, c.contactId, { contactName, contactPhone: phone?.e164 ?? null, agentName, orgName }, lib);
    });
  }

  /** Envía una plantilla aprobada de la conexión de la conversación. 404 si no es de esa conexión, 409 si ya no se puede enviar, 400 con el campo si una variable no vale. */
  async sendTemplate(access: InboxAccess, conversationId: string, dto: SendTemplateDto): Promise<MessageView> {
    return this.send(scopeOf(access), conversationId, (tx, c, channel) => this.templateMessage(tx, c, channel, dto.template_id, dto.params, dto.header_attachment_id ?? null, true));
  }

  /**
   * La plantilla ya armada con sus variables, como mensaje. Con `allowMedia` (solo desde una conversación del Inbox) admite las plantillas con imagen, video o documento en el encabezado: el
   * archivo debe venir como un adjunto de ESTA conversación, listo, sin enviar, del tipo que pide el encabezado, y solo por la conexión oficial de WhatsApp (por Zernio aún no, ADR-86).
   * Sin `allowMedia` (iniciar una conversación) esas plantillas se rechazan igual que en campañas y automatizaciones.
   */
  private async templateMessage(tx: TenantTx, c: ConversationRow, channel: ChannelInfo, templateId: string, params: Record<string, string>, attachmentId: string | null, allowMedia: boolean): Promise<Outgoing> {
    const row = allowMedia ? await this.templates.getInboxSendable(tx, c.channelAccountId, templateId) : await this.templates.getSendable(tx, c.channelAccountId, templateId);
    const format = this.templates.headerMediaOf(row);
    let attachment: string | undefined;
    if (format !== null) {
      // ADR-86 (WhatsApp oficial) y su extensión por Zernio v2 (ADR-82): las demás conexiones (GHL, Messenger, Instagram, QR) aún no admiten un archivo en el encabezado
      const supportsHeaderMedia = channel.provider === 'meta_cloud' || (channel.provider === 'zernio' && channel.network === 'whatsapp');
      if (!supportsHeaderMedia) throw new ConflictError('TEMPLATE_MEDIA_UNSUPPORTED', 'Esta plantilla lleva un archivo en el encabezado y por esta conexión aún no se puede enviar');
      if (attachmentId === null) throw new AppError(400, 'TEMPLATE_MEDIA_REQUIRED', 'Esta plantilla lleva un archivo en el encabezado: elige el archivo para enviarla');
      attachment = await this.headerFile(tx, c.id, format, attachmentId);
    } else if (attachmentId !== null) {
      throw new AppError(400, 'TEMPLATE_MEDIA_NOT_USED', 'Esta plantilla no lleva archivo en el encabezado');
    }
    const p = this.templates.prepare(row, params);
    const template = { id: row.id, name: row.name, language: row.language, category: row.category, buttons: p.rendered.buttons, send: p.send, ...(format !== null ? { header_media: { format } } : {}) };
    return { kind: 'template', body: renderedText(p.rendered), meta: { template }, needsWindow: false, ...(attachment ? { attachmentId: attachment } : {}) };
  }

  /** El adjunto que será el archivo del encabezado: de ESTA conversación (404 uniforme si no), saliente, sin enviar, listo, limpio y del tipo que pide el encabezado. Devuelve su id. */
  private async headerFile(tx: TenantTx, conversationId: string, format: 'image' | 'video' | 'document', attachmentId: string): Promise<string> {
    const [att] = await tx
      .select({ id: messageAttachments.id, kind: messageAttachments.kind, mimeType: messageAttachments.mimeType, state: messageAttachments.state, scanStatus: messageAttachments.scanStatus, storageKey: messageAttachments.storageKey, messageId: messageAttachments.messageId })
      .from(messageAttachments)
      .where(and(eq(messageAttachments.id, attachmentId), eq(messageAttachments.conversationId, conversationId), eq(messageAttachments.direction, 'out')))
      .limit(1);
    if (!att) throw new NotFoundError();
    if (att.messageId !== null) throw new ConflictError('ATTACHMENT_ALREADY_SENT', 'El archivo ya se envió');
    if (att.scanStatus === 'infected' || att.state === 'infected') throw new ConflictError('ATTACHMENT_INFECTED', 'El antivirus bloqueó este archivo');
    if (att.state === 'expired') throw new ConflictError('ATTACHMENT_EXPIRED', 'El archivo venció');
    if (att.state === 'failed') throw new ConflictError('ATTACHMENT_FAILED', 'El archivo no se pudo obtener: súbelo de nuevo');
    if (att.state !== 'ready' || att.scanStatus === 'pending' || att.scanStatus === 'error' || !att.storageKey) throw new ConflictError('ATTACHMENT_NOT_READY', 'El archivo todavía no está listo');
    const problem = checkHeaderFile(format, { kind: att.kind, mimeType: att.mimeType });
    if (problem) throw new ConflictError('TEMPLATE_MEDIA_MISMATCH', problem);
    return att.id;
  }

  /**
   * El archivo por defecto de la plantilla para esta conversación (ADR-86): el id del archivo de la biblioteca, si la plantilla lleva archivo en el encabezado y tiene uno vigente; null si no.
   * Quien llama lo copia a un adjunto propio (como al enviar desde la biblioteca) y luego envía la plantilla. 404 si la persona no ve la conversación o la plantilla no es de su conexión.
   */
  async defaultHeaderAsset(access: InboxAccess, conversationId: string, templateId: string): Promise<string | null> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    return this.db.withTenant(async (tx) => {
      const { c } = await loadConversation(tx, scope, conversationId);
      const row = await this.templates.getInboxSendable(tx, c.channelAccountId, templateId);
      return (await this.templates.defaultMediaOf(tx, row))?.asset_id ?? null;
    });
  }

  /**
   * Pedir el teléfono al cliente con el botón nativo «Compartir contacto» (ADR-81, 81.2). Mismas reglas que responder (quién puede, abierta, conexión activa, dentro de las 24 h) y, como lo escribe una
   * persona, detiene el SLA. 409 si la conexión no es WhatsApp oficial o el contacto ya tiene teléfono.
   */
  async requestPhone(access: InboxAccess, conversationId: string): Promise<MessageView> {
    return this.send(scopeOf(access), conversationId, async (tx, c) => {
      const text = await this.phoneRequests.prepareManual(tx, c, new Date());
      return { kind: 'interactive', body: text, meta: { contact_request: true }, needsWindow: true };
    });
  }

  /** Lo común de escribirle al cliente: permisos, ventana, guardar el mensaje en cola, mover la conversación, detener el SLA e intentar el envío al instante. */
  private async send(scope: InboxScope, conversationId: string, make: (tx: TenantTx, c: ConversationRow, channel: ChannelInfo) => Promise<Outgoing>): Promise<MessageView> {
    if (!scope.canReply) throw new ForbiddenError();
    const now = new Date();
    const timeZone = (await this.directory.current()).timeZone;
    const messageId = await this.db.withTenant((tx) => this.enqueue(tx, scope, conversationId, now, timeZone, make));
    return this.sendNow(messageId);
  }

  /**
   * Guarda un mensaje humano en cola dentro de la transacción de quien llama: permisos, ventana, mover la conversación, detener el SLA. Lo comparten responder y los mensajes
   * programados (que salen en nombre de quien los programó).
   */
  private async enqueue(tx: TenantTx, scope: InboxScope, conversationId: string, now: Date, timeZone: string, make: (tx: TenantTx, c: ConversationRow, channel: ChannelInfo) => Promise<Outgoing>): Promise<string> {
    const { c, channel, collab } = await loadConversation(tx, scope, conversationId, true);
    assertCanReply(scope, c, channel.state, collab, channel.provider);
    const out = await make(tx, c, channel);
    if (out.needsWindow) assertWindowOpen(c.lastInboundAt, now, channel, out.typedNow === true);
    if (out.replyToId) await this.assertReplyTarget(tx, conversationId, out.replyToId, channel);
    const [m] = await tx
      .insert(messages)
      .values({ conversationId, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'human', kind: out.kind, body: out.body, meta: out.meta, replyToMessageId: out.replyToId ?? null, status: 'queued', sentAt: now, createdBy: scope.userId, attempts: 0, nextAttemptAt: now })
      .returning({ id: messages.id });
    // El archivo del encabezado de una plantilla (ADR-86) queda enlazado a este mensaje; si otro mensaje lo tomó entre la comprobación y aquí, no se envía nada
    if (out.attachmentId) {
      const linked = await tx.update(messageAttachments).set({ messageId: m!.id, updatedAt: now }).where(and(eq(messageAttachments.id, out.attachmentId), isNull(messageAttachments.messageId))).returning({ id: messageAttachments.id });
      if (linked.length === 0) throw new ConflictError('ATTACHMENT_ALREADY_SENT', 'El archivo ya se envió');
    }
    const at = now.toISOString();
    await tx
      .update(conversations)
      .set({ status: 'waiting', lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${at}::timestamptz), ${at}::timestamptz)`, unreadCount: 0, updatedAt: now })
      .where(eq(conversations.id, conversationId));
    // El primer mensaje HUMANO detiene el cronómetro de respuesta (no una nota ni un mensaje automático) y guarda cuánto tardó
    await this.sla.stopOnReply(tx, conversationId, m!.id, { now, timeZone });
    // Responder sin haber aceptado equivale a aceptar: queda en la auditoría como el cambio de estado que es
    if (c.status === 'pending') await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'status', oldValue: 'pending', newValue: 'waiting' });
    return m!.id;
  }

  /**
   * El mensaje que una respuesta cita (v13 S3.3): debe ser de ESTA conversación y no una nota interna (si no, 404 uniforme: no se distingue de uno que no existe), y haber salido ya —tener
   * el identificador que le dio el proveedor— porque es con él que el proveedor sabe cuál es (409 `REPLY_TARGET_NOT_SENT`). GoHighLevel, Messenger e Instagram (por Zernio) no tienen citas (409 `REPLY_UNSUPPORTED`).
   */
  private async assertReplyTarget(tx: TenantTx, conversationId: string, targetId: string, channel: { provider: string; network: SocialNetwork | null }): Promise<void> {
    if (channel.provider === 'ghl') throw new ConflictError('REPLY_UNSUPPORTED', 'Por GoHighLevel no se pueden citar mensajes');
    if (channel.provider === 'zernio' && channel.network !== 'whatsapp') throw new ConflictError('REPLY_UNSUPPORTED', 'Por Messenger e Instagram no se pueden citar mensajes');
    const [t] = await tx
      .select({ externalId: messages.externalId, deleted: sql<boolean>`${messages.meta}->'deleted' IS NOT NULL` })
      .from(messages)
      .where(and(eq(messages.id, targetId), eq(messages.conversationId, conversationId), sql`${messages.kind} <> 'note'`))
      .limit(1);
    if (!t) throw new NotFoundError();
    if (t.deleted) throw new ConflictError('REPLY_TARGET_DELETED', 'Ese mensaje se eliminó: no se puede responder a él');
    if (!t.externalId) throw new ConflictError('REPLY_TARGET_NOT_SENT', 'Ese mensaje todavía no ha salido: no se puede responder a él');
  }

  /** ¿Se le puede escribir ahora este texto a mano? Las reglas de responder sin escribir nada (ADR-83: antes de dejarlo en espera). Bloquea la conversación; lanza lo mismo que responder. */
  async checkReply(tx: TenantTx, scope: InboxScope, conversationId: string, replyToId: string | null, now: Date): Promise<{ provider: string }> {
    const { c, channel, collab } = await loadConversation(tx, scope, conversationId, true);
    assertCanReply(scope, c, channel.state, collab, channel.provider);
    assertWindowOpen(c.lastInboundAt, now, channel, true);
    if (replyToId) await this.assertReplyTarget(tx, conversationId, replyToId, channel);
    return { provider: channel.provider };
  }

  /**
   * El primer mensaje que una persona le escribe a un contacto (ADR-85), con las mismas reglas que responder: un texto o una plantilla aprobada de la conexión. `key` queda en el mensaje para que la
   * misma petición no lo mande dos veces. Devuelve el id del mensaje.
   */
  enqueueFirst(tx: TenantTx, scope: InboxScope, conversationId: string, content: { text: string } | { templateId: string; params: Record<string, string> }, key: string, now: Date, timeZone: string): Promise<string> {
    return this.enqueue(tx, scope, conversationId, now, timeZone, async (t, c, channel) => {
      if ('text' in content) return { kind: 'text', body: content.text, meta: { start_key: key }, needsWindow: true, typedNow: true };
      const out = await this.templateMessage(t, c, channel, content.templateId, content.params, null, false);
      return { ...out, meta: { ...out.meta, start_key: key } };
    });
  }

  /** El texto que estaba en espera sale ahora, como lo que es: una respuesta escrita a mano por esa persona (ADR-83). Devuelve el id del mensaje. */
  enqueueHeld(tx: TenantTx, scope: InboxScope, conversationId: string, held: { body: string; replyToMessageId: string | null }, now: Date, timeZone: string): Promise<string> {
    return this.enqueue(tx, scope, conversationId, now, timeZone, () => Promise.resolve({ kind: 'text', body: held.body, meta: {}, needsWindow: true, typedNow: true, replyToId: held.replyToMessageId }));
  }

  /** Un texto libre en cola, en nombre de `scope` (mensajes programados). Mismas reglas que responder; lanza lo mismo (404, 403, 409). Devuelve el id del mensaje. */
  enqueueText(tx: TenantTx, scope: InboxScope, conversationId: string, text: string, now: Date, timeZone: string): Promise<string> {
    return this.enqueue(tx, scope, conversationId, now, timeZone, () => Promise.resolve({ kind: 'text', body: text, meta: { scheduled: true }, needsWindow: true }));
  }

  async note(access: InboxAccess, conversationId: string, dto: NoteDto): Promise<MessageView> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    // Quién es de la empresa y quién ve qué son datos de identidad: se leen ANTES de la transacción (solo si la nota nombra a alguien)
    const dir = dto.mentions && dto.mentions.length > 0 ? await this.mentions.directory() : null;
    const out = await this.db.withTenant(async (tx) => {
      const { c } = await loadConversation(tx, scope, conversationId); // 404 si no puede verla
      const mentioned = dir ? await this.mentions.validate(tx, c, dto.mentions!, dir) : []; // 400 y no se guarda la nota si alguien no puede verla
      const [m] = await tx
        .insert(messages)
        .values({ conversationId, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'human', kind: 'note', body: dto.text, status: 'internal', sentAt: new Date(), createdBy: scope.userId })
        .returning({ id: messages.id });
      // Las menciones y sus avisos se guardan en la MISMA transacción: si la nota falla, no hay aviso
      const notices = await this.notifications.recordMentions(tx, { messageId: m!.id, conversationId, actorId: scope.userId, mentioned });
      return { id: m!.id, mentioned: mentioned.length, notices };
    });
    if (out.mentioned > 0) this.log.info({ conversation_id: conversationId, mentions: out.mentioned, notified: out.notices.length }, 'nota con menciones');
    // El aviso en vivo sale DESPUÉS de confirmar y solo lleva el id del aviso de cada persona
    this.realtime?.notify(TenantContext.current().organizationId, out.notices);
    return this.view(out.id);
  }

  /** Vuelve a poner en cola un mensaje fallido (a mano, p. ej. tras reconectar el número o cuando el cliente volvió a escribir). Repetirlo sobre uno ya en cola no hace nada. */
  async retry(access: InboxAccess, messageId: string): Promise<MessageView> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const now = new Date();
    await this.db.withTenant(async (tx) => {
      const [probe] = await tx.select({ conversationId: messages.conversationId, kind: messages.kind, senderType: messages.senderType, meta: messages.meta }).from(messages).where(and(eq(messages.id, messageId), eq(messages.direction, 'out'), sql`${messages.kind} <> 'note'`)).limit(1);
      if (!probe) throw new NotFoundError();
      // Mismo orden de bloqueos que al responder: primero la conversación (404 si no puede verla), luego el mensaje
      const { c, channel, collab } = await loadConversation(tx, scope, probe.conversationId, true);
      const [m] = await tx.select({ status: messages.status, externalId: messages.externalId, meta: messages.meta }).from(messages).where(eq(messages.id, messageId)).for('update').limit(1);
      if (!m) throw new NotFoundError();
      if (m.status === 'queued') return;
      if (m.status !== 'failed') throw new ConflictError('MESSAGE_NOT_FAILED', 'Solo se puede reintentar un mensaje que falló');
      assertCanReply(scope, c, channel.state, collab, channel.provider);
      // Una plantilla se puede reenviar fuera de las 24 h: es justo para lo que sirve
      if (probe.kind !== 'template') assertWindowOpen(c.lastInboundAt, now, channel, typedByPerson(probe));
      // Por Zernio, si ya lo había aceptado y falló después (tiene identificador), es OTRO envío: llave nueva, o repetiría su respuesta sin mandar nada. El identificador viejo queda como eco conocido.
      // Sin identificador no se sabe si llegó a salir: se conserva la llave para no mandarlo dos veces.
      const again = channel.provider === SOCIAL_CHANNEL_PROVIDER && m.externalId !== null
        ? { externalId: null, meta: sql`(${messages.meta} - 'error_code') || ${JSON.stringify({ resend: resendOf(m.meta) + 1, echo_ids: [...(Array.isArray(m.meta['echo_ids']) ? (m.meta['echo_ids'] as string[]) : []), m.externalId] })}::jsonb` }
        : { meta: sql`${messages.meta} - 'error_code'` };
      await tx.update(messages).set({ status: 'queued', error: null, attempts: 0, nextAttemptAt: now, ...again }).where(eq(messages.id, messageId));
    });
    return this.sendNow(messageId);
  }

  /** Intenta enviar de inmediato y devuelve el mensaje tal como quedó. Un fallo inesperado del envío no tumba la petición: el mensaje ya está guardado y la tarea lo retoma. */
  async sendNow(messageId: string): Promise<MessageView> {
    try {
      await this.dispatcher.dispatchOne(messageId);
    } catch (e) {
      this.log.error({ message_id: messageId, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo intentar el envío al instante; lo retomará la tarea periódica');
    }
    return this.view(messageId);
  }

  /** El mensaje tal como está, sin intentar enviarlo (una petición repetida, ADR-85). */
  viewOf(messageId: string): Promise<MessageView> {
    return this.view(messageId);
  }

  private async view(messageId: string): Promise<MessageView> {
    const row = await this.db.withTenant(async (tx) => (await tx.select().from(messages).where(eq(messages.id, messageId)).limit(1))[0]);
    if (!row) throw new NotFoundError();
    const author = row.createdBy ? ((await this.members.labels([row.createdBy])).get(row.createdBy) ?? { id: row.createdBy, name: 'Persona desconocida' }) : null;
    const att = await this.db.withTenant(async (tx) => (await tx.select().from(messageAttachments).where(eq(messageAttachments.messageId, messageId)).limit(1))[0] ?? null);
    const attachment: MessageView['attachment'] = att ? { id: att.id, kind: att.kind, mime_type: att.mimeType, filename: att.filename, size_bytes: att.sizeBytes, scan_status: att.scanStatus, error: att.error, url: null, expires_at: null } : null;
    const mentions = row.kind === 'note' ? ((await this.notifications.mentionsOf([row.id])).get(row.id) ?? []) : [];
    const quote = (await this.quotes.forRows([row])).get(row.id) ?? null;
    return messageView(row, author, attachment, mentions, quote);
  }
}
