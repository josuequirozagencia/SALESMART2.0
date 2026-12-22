import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { conversations, messageAttachments, messages, type TenantTx } from '../../db';
import { TenantContext } from '../../tenant';
import { writeAudit, type AuditSource } from '../audit';
import { AdReferralsService, adInfoOf } from '../ad-referrals';
import { DomainEventBus } from '../events';
import { AttributionService, type ClickInput } from '../attribution';
import { ContactsService, ContactTouchesService } from '../contacts';
import { AssignmentService, type AssignmentContext } from '../queues';
import { RealtimeService } from '../realtime';
import { SlaService } from '../sla';
import { AutoMessagesService } from './auto-messages.service';
import { PhoneRequestService } from './phone-request.service';
import type { NormalizedEdit, NormalizedIdentityChange, NormalizedMessage, NormalizedReaction, NormalizedStatus } from './normalized';

/** Tipos de mensaje entrante que traen un archivo para descargar (M5.6d). Vive aquí y no en `attachments`: ese módulo depende de `channels`, que depende de este (sería un ciclo). */
const FILE_KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'document', 'sticker']);

/** Texto del cliente listo para guardarse en una columna acotada: sin caracteres de control y con el largo máximo; null si queda vacío. */
function clean(raw: string | null | undefined, max: number): string | null {
  const t = (raw ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, max);
  return t === '' ? null : t;
}

/** Por dónde escribió: Messenger, Instagram Direct o WhatsApp. Es el `source` de su contacto nuevo y de sus toques. */
const sourceOf = (m: NormalizedMessage): string => (m.social ? (m.social.kind === 'fb_sender' ? 'messenger' : 'instagram') : 'whatsapp');

/** Lo que se guarda del archivo en el mensaje. El enlace temporal (Zernio) solo está mientras no se haya descargado: la tarea de adjuntos lo quita. */
const mediaRef = (m: NormalizedMessage): Record<string, unknown> | null => (m.media ? { id: m.media.id, mime_type: m.media.mimeType, filename: m.media.filename, ...(m.media.url ? { url: m.media.url } : {}) } : null);

/** Cómo se identifica a quien escribe cuando el canal ya lo resolvió (GoHighLevel, M7.4): en vez de buscar por teléfono, el contacto ya viene dado. */
export interface IngestOptions {
  /** El contacto ya resuelto por el canal. */
  contactId: string;
  /** El canal acaba de crear este contacto (para poner la etiqueta Lead al primer mensaje). */
  contactCreated?: boolean;
  /** Origen para la auditoría de la conversación nueva. */
  audit?: 'meta' | 'ghl';
}

export interface IngestResult {
  /** El mensaje ya estaba registrado (mismo canal y mismo identificador): no se cambió nada. */
  duplicate: boolean;
  conversationId: string | null;
  contactCreated: boolean;
  conversationCreated: boolean;
}

export type StatusResult = 'updated' | 'unchanged' | 'unknown';
export type ReactionResult = 'updated' | 'unchanged' | 'unknown';
export type EditResult = 'updated' | 'unchanged' | 'unknown';

/** El texto de una corrección, acotado al largo de la columna. */
const clipBody = (t: string): string => t.slice(0, 8000);
/** Hasta cuánto antes se busca el mensaje nuestro del que un aviso puede ser la segunda parte (un archivo con texto enviado por Zernio). */
const ECHO_LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;

/** Orden de los estados de un mensaje enviado: nunca se retrocede (los avisos pueden llegar desordenados). */
const RANK: Readonly<Record<string, number>> = { queued: 0, sent: 1, delivered: 2, read: 3 };

/**
 * Conversaciones y mensajes (M5.2, ADR-50). Todo va DENTRO de la transacción y del TenantContext de quien llama (la tarea que procesa los avisos de un canal):
 * la empresa nunca sale del mensaje. Contactos: por teléfono (el existente o uno nuevo sin consentimiento). Una sola conversación ABIERTA por contacto y canal.
 * El texto de un mensaje es dato personal: no se registra en logs ni en la auditoría.
 */
@Injectable()
export class ConversationsService {
  constructor(
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(ContactTouchesService) private readonly touches: ContactTouchesService,
    @Inject(AttributionService) private readonly attribution: AttributionService,
    @Inject(AdReferralsService) private readonly referrals: AdReferralsService,
    @Inject(AssignmentService) private readonly assignment: AssignmentService,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(AutoMessagesService) private readonly autoMessages: AutoMessagesService,
    @Inject(PhoneRequestService) private readonly phoneRequests: PhoneRequestService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    @Optional() @Inject(DomainEventBus) private readonly events?: DomainEventBus,
  ) {}

  /**
   * Registra un mensaje que ENTRA. Idempotente por `(canal, externalId)`: repetirlo no crea nada. Crea el contacto y la conversación si hacen falta, y
   * actualiza la conversación (último mensaje, no leídos; si esperaba al cliente, vuelve a «trabajando») y, si sigue «sin asignar», la reparte según la cola de su
   * conexión (M5.3). `assign` trae lo de identidad que el reparto necesita (zona horaria y quién puede recibir trabajo): se resuelve antes de abrir la transacción.
   */
  async ingestInbound(tx: TenantTx, channelAccountId: string, m: NormalizedMessage, assign: AssignmentContext, opts?: IngestOptions, historical = false): Promise<IngestResult> {
    const [seen] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, m.externalId))).limit(1);
    if (seen) return { duplicate: true, conversationId: null, contactCreated: false, conversationCreated: false };

    const contact = opts ? { id: opts.contactId, created: opts.contactCreated ?? false } : await this.contactOf(tx, m, m.profileName);
    // El teléfono que el cliente compartió con el botón «Compartir contacto» (ADR-81, 81.2): se aprende solo si el contacto no tiene ninguno y NUNCA fusiona contactos
    if (m.sharedPhone && !m.social) await this.contacts.learnSharedPhone(tx, contact.id, m.sharedPhone, opts?.audit ?? 'meta');
    // La etiqueta `Lead` ya no se pone sola al llegar alguien nuevo (2026-11-23): la coloca el asesor (`LeadMarkService`) y entonces sale el evento a Meta
    // Clic a un anuncio (M6.6): Meta trae el anuncio en el primer mensaje. Se graba el toque (primero y último, historial); un mensaje común de alguien nuevo deja solo su toque «primer mensaje»
    const clid = m.referral?.ctwaClid ?? null;
    // El anuncio (titular, texto, dirección) con su miniatura, sin bloquear la ingesta con una descarga (Escalamiento, enmienda a ADR-55): WhatsApp por QR ya la recuerda aparte con sus
    // bytes inline ANTES de llegar aquí (`thumbnailUrl` entonces es null, así que esta llamada no le toca nada); Meta oficial y Zernio solo traen una dirección, que queda pendiente.
    await this.rememberAdThumbnail(m);
    // WhatsApp por QR puede traer el clic de un contacto que WhatsApp identifica solo con su código `@lid` (sin teléfono): el clic se guarda igual (v20, ADR-55)
    if (clid) {
      await this.attribution.recordIn(tx, this.clickOf(m, clid, channelAccountId), m.sentAt, contact);
    } else if (m.social && m.referral) {
      await this.recordSocialAd(tx, contact.id, m, sourceOf(m), channelAccountId);
    } else if (contact.created) {
      await this.touches.record(tx, contact.id, { kind: 'message_in', at: m.sentAt, source: sourceOf(m), originRef: m.externalId, channelAccountId });
    }
    const conv = await this.openConversation(tx, contact.id, channelAccountId, m.fromRaw, opts?.audit ?? 'meta');
    const inserted = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        channelAccountId,
        externalId: m.externalId,
        direction: 'in',
        senderType: 'contact',
        kind: m.kind,
        body: m.text,
        media: mediaRef(m),
        meta: { wa_id: m.fromRaw, ...m.extra, ...(historical ? { recovered: true } : {}) },
        replyToMessageId: await this.quotedId(tx, channelAccountId, m.replyToExternalId),
        status: 'received',
        sentAt: m.sentAt,
      })
      // El predicado del índice parcial va SIN nombre de tabla: PostgreSQL no admite calificar la columna en el objetivo de ON CONFLICT
      .onConflictDoNothing({ target: [messages.organizationId, messages.channelAccountId, messages.externalId], where: sql`external_id IS NOT NULL` })
      .returning({ id: messages.id });
    // Dos entregas del mismo mensaje a la vez: gana una y la otra no toca la conversación
    if (inserted.length === 0) return { duplicate: true, conversationId: conv.id, contactCreated: contact.created, conversationCreated: conv.created };

    // Un mensaje recuperado de días atrás (v19 B3, «ponerse al día») no avisa al celular de nadie (push) ni dispara automatizaciones; la pantalla sí se actualiza y las bajas de campañas sí cuentan
    this.realtime?.touchHere(conv.id, { created: conv.created, message: { id: inserted[0]!.id, kind: 'created' }, inbound: !historical });
    await this.events?.emit(tx, { type: 'message_received', contactId: contact.id, key: `message_received:${inserted[0]!.id}`, channelId: channelAccountId, conversationId: conv.id, kind: m.kind, messageId: inserted[0]!.id, ...(historical ? { historical: true as const } : {}) });

    // Adjunto entrante (M5.6d): el mensaje queda, y aparte el archivo en `message_attachments` para que la tarea `attachments` lo descargue y lo revise (no bloquea la ingesta)
    await this.queueMediaDownload(tx, conv.id, inserted[0]!.id, m);

    const at = m.sentAt.toISOString();
    await tx
      .update(conversations)
      .set({
        lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${at}::timestamptz), ${at}::timestamptz)`,
        lastInboundAt: sql`GREATEST(COALESCE(${conversations.lastInboundAt}, ${at}::timestamptz), ${at}::timestamptz)`,
        unreadCount: sql`${conversations.unreadCount} + 1`,
        // A quien escribió se le responde por el identificador que informó el proveedor (puede cambiar, p. ej. si cambia de número)
        peerId: m.fromRaw,
        status: sql`CASE WHEN ${conversations.status} = 'waiting' THEN 'working' ELSE ${conversations.status} END`,
        updatedAt: new Date(),
      })
      .where(eq(conversations.id, conv.id));
    // Una conversación sin dueño (nueva, o que antes no tenía a quién) se reparte ahora; si ya tiene dueño no se toca
    const a = await this.assignment.assignConversation(tx, conv.id, assign);
    // Si ya tenía dueño, el cliente espera una respuesta POSTERIOR (el cronómetro corre desde su mensaje, no desde que lo procesamos); si acaba de asignarse, ya corre el de primera respuesta
    // Lo recuperado de días atrás (v19 B3) no arranca cronómetros ni saludos: reasignaría en masa por mensajes viejos
    if (historical) return { duplicate: false, conversationId: conv.id, contactCreated: contact.created, conversationCreated: conv.created };
    if (!a.assigned && a.ownerId) await this.sla.startFollowup(tx, { id: conv.id, ownerId: a.ownerId, queueId: a.queueId }, { now: m.sentAt.getTime() <= assign.now.getTime() ? m.sentAt : assign.now, timeZone: assign.timeZone });
    // Saludo o aviso de fuera de horario de la cola (M5.5c): salen al cliente como mensaje automático, que no es una respuesta humana
    await this.autoMessages.afterInbound(tx, { conversationId: conv.id, channelAccountId, queueId: a.queueId, created: conv.created, receivedAt: m.sentAt.getTime() <= assign.now.getTime() ? m.sentAt : assign.now, inboundAt: m.sentAt, now: assign.now, timeZone: assign.timeZone });
    // Quien escribe con un nombre de usuario y no tenemos su teléfono: se le pide UNA vez por conversación con el botón nativo «Compartir contacto» (ADR-81, 81.2)
    if (!m.from && m.bsuid && !m.social) await this.phoneRequests.afterInbound(tx, { conversationId: conv.id, channelAccountId, contactId: contact.id, peerId: m.fromRaw, receivedAt: m.sentAt.getTime() <= assign.now.getTime() ? m.sentAt : assign.now, inboundAt: m.sentAt, now: assign.now });
    return { duplicate: false, conversationId: conv.id, contactCreated: contact.created, conversationCreated: conv.created };
  }

  /** El contacto de quien escribe: por Messenger o Instagram se reconoce por su identificador (ADR-82); en WhatsApp, por teléfono, código `@lid` o BSUID. */
  private contactOf(tx: TenantTx, m: NormalizedMessage, name: string | null, audit?: AuditSource): Promise<{ id: string; created: boolean }> {
    if (m.social) return this.contacts.resolveSocial(tx, { ...m.social, name, ...(audit ? { audit } : {}) });
    return this.contacts.resolveWhatsapp(tx, { phone: m.from, lid: m.lid, bsuid: m.bsuid, name, ...(audit ? { audit } : {}) });
  }

  /**
   * El anuncio de donde llega alguien por Messenger o Instagram (ADR-82): entra por el mismo camino que los demás (primer y último toque, historial) pero sin id de clic, así que no hay con qué
   * informarlo todavía a Meta. El titular es el que ve el cliente; el nombre del anuncio no viene aquí.
   */
  private async recordSocialAd(tx: TenantTx, contactId: string, m: NormalizedMessage, source: string, channelAccountId: string): Promise<void> {
    const r = m.referral!;
    await this.contacts.applyTouch(tx, contactId, { ctwaClId: null, source, campaign: null, adset: null, ad: null, adId: r.sourceId, at: m.sentAt });
    await this.touches.record(tx, contactId, { kind: 'ad_click', at: m.sentAt, source, adId: r.sourceId, headline: r.headline, thumbnailUrl: r.thumbnailUrl, sourceUrl: r.sourceUrl, originRef: m.externalId, channelAccountId });
  }

  /**
   * El anuncio del mensaje (titular, texto, dirección), con su miniatura si la trae, por cualquier canal (Escalamiento, enmienda a ADR-55): en WhatsApp por QR `m.referral.thumbnailUrl` es
   * siempre null (Evolution ya la entregó aparte, inline, y el módulo `qr` la recordó ANTES de llamar aquí: no se le toca nada), así que para QR esto solo actualiza titular/texto/dirección,
   * nunca una miniatura. Para Meta oficial y Zernio, que solo traen la dirección, queda pendiente para que `AdThumbnailsJob` la descargue. Nunca espera a la red.
   */
  private async rememberAdThumbnail(m: NormalizedMessage): Promise<void> {
    const ad = adInfoOf(m.referral);
    if (!ad) return;
    const url = m.referral?.thumbnailUrl ?? null;
    await this.referrals.remember(ad, url ? { url } : null, TenantContext.current().organizationId).catch(() => undefined);
  }

  /** El clic de anuncio que trae un mensaje, como lo registra la atribución (el mismo para el mensaje que llega y para la recuperación de avisos guardados, v20). */
  private clickOf(m: NormalizedMessage, clid: string, channelAccountId: string): ClickInput {
    return { phone: m.from, channel_account_id: channelAccountId, ctwa_cl_id: clid, ...(m.referral?.platform ? { placement: m.referral.platform } : {}), source: 'meta_ctwa', ad_id: m.referral?.sourceId ?? undefined, headline: m.referral?.headline ?? undefined, thumbnail_url: m.referral?.thumbnailUrl ?? undefined, source_url: m.referral?.sourceUrl ?? undefined, occurred_at: m.sentAt.toISOString() };
  }

  /**
   * Recuperación de anuncios (v20): un aviso YA guardado trae el clic de un mensaje que ya existe. Busca el contacto de ese mensaje (por `(canal, id del mensaje)`) y le aplica el clic con su hora real: primer y último toque,
   * historial y, solo si es de hace menos de 7 días, el Lead hacia Meta. Idempotente (el mismo clic no cambia nada). `no_message`: el mensaje nunca se guardó (no hay a quién atribuir).
   */
  async applyBackfillClick(tx: TenantTx, channelAccountId: string, m: NormalizedMessage): Promise<'applied' | 'no_click' | 'no_message'> {
    const clid = m.referral?.ctwaClid ?? null;
    if (!clid) return 'no_click';
    const [row] = await tx
      .select({ contactId: conversations.contactId })
      .from(messages)
      .innerJoin(conversations, and(eq(conversations.organizationId, messages.organizationId), eq(conversations.id, messages.conversationId)))
      .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, m.externalId), eq(messages.direction, 'in')))
      .limit(1);
    if (!row) return 'no_message';
    await this.attribution.recordIn(tx, this.clickOf(m, clid, channelAccountId), m.sentAt, { id: row.contactId, created: false });
    return 'applied';
  }

  /** El archivo de un mensaje que entra, aparte en `message_attachments`: la tarea `attachments` lo descarga y lo revisa. */
  /** El id (nuestro) del mensaje que un mensaje entrante cita, si ese mensaje es de ESTE canal y ya lo conocemos (v13 S3.3). Si no, la respuesta se guarda sin cita. */
  private async quotedId(tx: TenantTx, channelAccountId: string, externalId: string | undefined): Promise<string | null> {
    if (!externalId) return null;
    const [q] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, externalId), ne(messages.kind, 'note'))).limit(1);
    return q?.id ?? null;
  }

  private async queueMediaDownload(tx: TenantTx, conversationId: string, messageId: string, m: NormalizedMessage): Promise<void> {
    if (!m.media || !FILE_KINDS.has(m.kind)) return;
    await tx.insert(messageAttachments).values({
      conversationId,
      messageId,
      direction: 'in',
      kind: m.kind,
      // Lo que manda el cliente se acota ANTES de guardarlo: una restricción de la base que falle aquí tumbaría la ingesta de todo el mensaje
      mimeType: clean((m.media.mimeType ?? '').split(';')[0], 127)?.toLowerCase() ?? 'application/octet-stream',
      filename: clean(m.media.filename, 200),
      sourceMediaId: clean(m.media.id, 200),
      state: 'pending',
      scanStatus: 'pending',
      nextAttemptAt: new Date(),
    });
  }

  /**
   * Registra un mensaje que la persona escribió desde su TELÉFONO con la línea de WhatsApp por QR vinculada (v9, ADR-54). Es de SALIDA: lo escribió una persona del equipo (no se sabe cuál), así que se guarda
   * `human` sin autor y con `meta.origin = 'device'`, y se trata como una respuesta humana (detiene el cronómetro de SLA; el agente de IA se pausa solo, ver `pauseForHumans`). NO es un mensaje del cliente: no
   * suma no leídos, no toca `last_inbound_at` (no abre ninguna ventana), no reparte, no etiqueta Lead, no arranca el cronómetro de seguimiento ni dispara el saludo; tampoco cambia el dueño, el departamento ni el estado.
   * Idempotente por `(canal, externalId)`: el eco de lo que envió la plataforma ya existe y no se duplica. `m.from` (o `m.social`) es el CLIENTE (el destinatario).
   * Por Zernio (ADR-82, `origin: 'external'`) es lo mismo, pero no se sabe desde dónde se escribió (la app de Meta, el teléfono u otra herramienta): se guarda con ese origen.
   *
   * Carrera con el eco: el `external_id` de un envío nuestro se guarda DESPUÉS de que Evolution responde, así que el aviso del teléfono puede llegar antes. Mientras haya un envío nuestro en vuelo en la conexión y
   * `mayWait`, devuelve `wait` (quien llama reintenta sin gastar intentos, como con los estados que llegan antes que su mensaje); pasada la ventana (`mayWait` falso) se registra igual.
   */
  async ingestDeviceMessage(tx: TenantTx, channelAccountId: string, m: NormalizedMessage, ctx: { now: Date; timeZone: string; mayWait: boolean }): Promise<'created' | 'duplicate' | 'wait'> {
    const [seen] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, m.externalId))).limit(1);
    if (seen) return 'duplicate';
    // Zernio (ADR-82): un archivo con texto sale como dos mensajes y el segundo identificador queda en `meta.echo_ids` del nuestro
    if (m.origin === 'external') {
      const [part] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.direction, 'out'), gt(messages.sentAt, new Date(m.sentAt.getTime() - ECHO_LOOKBACK_MS)), sql`${messages.meta} @> ${JSON.stringify({ echo_ids: [m.externalId] })}::jsonb`))
        .limit(1);
      if (part) return 'duplicate';
      // Al ABRIR una conversación (ADR-85) el proveedor puede responder con su propio identificador y no con el de WhatsApp: el eco trae los dos. Se reconoce el nuestro y se queda con el de
      // WhatsApp, que es el que usan los estados de entrega
      const zernioId = typeof m.extra['zernio_message_id'] === 'string' ? m.extra['zernio_message_id'] : null;
      if (zernioId) {
        const own = await tx
          .update(messages)
          .set({ externalId: m.externalId })
          .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.direction, 'out'), eq(messages.externalId, zernioId), ne(messages.externalId, m.externalId)))
          .returning({ id: messages.id });
        if (own.length > 0) return 'duplicate';
      }
    }
    if (ctx.mayWait) {
      const [inFlight] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.direction, 'out'), eq(messages.status, 'queued'), isNull(messages.externalId), gt(messages.attempts, 0), ne(messages.kind, 'note')))
        .limit(1);
      if (inFlight) return 'wait';
    }
    // En lo escrito desde el teléfono el nombre que viene es el de la propia línea; por Zernio es el de la otra parte
    const contact = await this.contactOf(tx, m, m.origin === 'external' ? m.profileName : null, 'meta');
    const conv = await this.openConversation(tx, contact.id, channelAccountId, m.fromRaw, 'meta');
    const inserted = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        channelAccountId,
        externalId: m.externalId,
        direction: 'out',
        senderType: 'human',
        kind: m.kind,
        body: m.text,
        media: mediaRef(m),
        meta: { wa_id: m.fromRaw, ...m.extra, origin: m.origin === 'external' ? 'external' : 'device' },
        replyToMessageId: await this.quotedId(tx, channelAccountId, m.replyToExternalId),
        status: 'sent',
        sentAt: m.sentAt,
      })
      .onConflictDoNothing({ target: [messages.organizationId, messages.channelAccountId, messages.externalId], where: sql`external_id IS NOT NULL` })
      .returning({ id: messages.id });
    if (inserted.length === 0) return 'duplicate';
    const messageId = inserted[0]!.id;
    await this.queueMediaDownload(tx, conv.id, messageId, m);
    const at = m.sentAt.toISOString();
    await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${at}::timestamptz), ${at}::timestamptz)`, updatedAt: new Date() }).where(eq(conversations.id, conv.id));
    // Una respuesta humana: el cronómetro de la conversación se detiene (si no hay uno abierto, no hace nada)
    await this.sla.stopOnReply(tx, conv.id, messageId, { now: ctx.now, timeZone: ctx.timeZone });
    this.realtime?.touchHere(conv.id, { created: conv.created, message: { id: messageId, kind: 'created' } });
    return 'created';
  }

  /**
   * Aplica el estado que informa el proveedor a un mensaje NUESTRO (enviado). Nunca retrocede: `read` no vuelve a `delivered`, y un fallo no pisa algo ya
   * entregado. Un aviso de un mensaje que no conocemos (enviado desde otro lugar, o anterior a este sistema) se ignora y se cuenta como `unknown`.
   */
  async applyStatus(tx: TenantTx, channelAccountId: string, s: NormalizedStatus): Promise<StatusResult> {
    const [row] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId, status: messages.status, deliveredAt: messages.deliveredAt, readAt: messages.readAt })
      .from(messages)
      .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, s.externalId), eq(messages.direction, 'out')))
      .for('update')
      .limit(1);
    if (!row) return 'unknown';
    // El estado dice quién lo recibió (ADR-81): ese identificador se guarda en el contacto para reconocerlo si algún día escribe sin teléfono
    if (s.recipientBsuid) {
      const [c] = await tx.select({ contactId: conversations.contactId }).from(conversations).where(eq(conversations.id, row.conversationId)).limit(1);
      if (c) await this.contacts.learnBsuid(tx, c.contactId, s.recipientBsuid);
    }

    const cur = RANK[row.status];
    const set: Partial<typeof messages.$inferInsert> = {};
    if (s.state === 'failed') {
      if (cur !== undefined && cur <= RANK['sent']!) {
        set.status = 'failed';
        set.error = s.error ? `${s.error.code}: ${s.error.title}`.slice(0, 300) : 'El proveedor no pudo entregar el mensaje';
      }
    } else {
      // Los avisos de entregado y leído quedan con su hora aunque lleguen desordenados; el estado solo avanza
      if (s.state === 'delivered' && row.deliveredAt === null) set.deliveredAt = s.at;
      if (s.state === 'read' && row.readAt === null) set.readAt = s.at;
      if (cur !== undefined && RANK[s.state]! > cur) set.status = s.state;
    }
    if (Object.keys(set).length === 0) return 'unchanged';
    await tx.update(messages).set(set).where(eq(messages.id, row.id));
    this.realtime?.touchHere(row.conversationId, { message: { id: row.id, kind: 'updated' } });
    return 'updated';
  }

  /**
   * Aplica la reacción del cliente al mensaje al que reacciona (de ese canal y de esa empresa: la RLS y el filtro por canal impiden tocar otro). Se guarda en el propio
   * mensaje (`meta.reaction`, con su hora): la última reacción reemplaza a la anterior y una sin emoji la quita; un aviso más antiguo que lo guardado no la pisa. NO es un
   * mensaje nuevo: no suma no leídos, no mueve la conversación ni cambia su estado ni abre la ventana de 24 h. Reaccionar a un mensaje que no conocemos (aún no anotado
   * o de otro lugar) es `unknown`: quien llama decide si vuelve a mirar.
   */
  async applyReaction(tx: TenantTx, channelAccountId: string, r: NormalizedReaction): Promise<ReactionResult> {
    const [row] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId, meta: messages.meta })
      .from(messages)
      .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, r.targetExternalId)))
      .for('update')
      .limit(1);
    if (!row) return 'unknown';
    const prev = typeof row.meta['reaction_at'] === 'string' ? Date.parse(row.meta['reaction_at']) : Number.NaN;
    if (!Number.isNaN(prev) && prev > r.at.getTime()) return 'unchanged';
    const current = typeof row.meta['reaction'] === 'string' ? row.meta['reaction'] : null;
    if (!Number.isNaN(prev) && prev === r.at.getTime() && current === r.emoji) return 'unchanged';
    const patch = JSON.stringify(r.emoji ? { reaction: r.emoji, reaction_at: r.at.toISOString() } : { reaction_at: r.at.toISOString() });
    await tx
      .update(messages)
      .set({ meta: r.emoji ? sql`${messages.meta} || ${patch}::jsonb` : sql`(${messages.meta} - 'reaction') || ${patch}::jsonb` })
      .where(eq(messages.id, row.id));
    this.realtime?.touchHere(row.conversationId, { message: { id: row.id, kind: 'updated' } });
    return 'updated';
  }

  /**
   * Aplica la corrección de un mensaje ya guardado (WhatsApp por QR, ADR-54): con el texto visible, lo reemplaza y conserva el original en `meta.edited.previous` (el primero, aunque haya varias correcciones);
   * cifrada, solo lo marca como editado. Solo corrige quien lo escribió: la línea sus mensajes de salida y el cliente los suyos, en su propio chat. NO es un mensaje nuevo: no suma no leídos, no mueve la
   * conversación, no avisa, no detiene cronómetros ni despierta al agente. Una corrección más vieja que la aplicada no la pisa. `unknown`: no conocemos el mensaje (quien llama decide si vuelve a mirar).
   */
  async applyEdit(tx: TenantTx, channelAccountId: string, e: NormalizedEdit): Promise<EditResult> {
    const [row] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId, direction: messages.direction, body: messages.body, meta: messages.meta })
      .from(messages)
      .where(and(eq(messages.channelAccountId, channelAccountId), eq(messages.externalId, e.targetExternalId), ne(messages.kind, 'note')))
      .for('update')
      .limit(1);
    if (!row) return 'unknown';
    if ((row.direction === 'out') !== e.fromMe) return 'unchanged';
    if (!e.fromMe && !e.chatIds.includes(String(row.meta['wa_id']))) return 'unchanged';

    // El cliente lo borró: la empresa conserva lo que recibió y solo ve el aviso (una vez)
    if (e.deleted) {
      if (e.fromMe || row.meta['client_deleted']) return 'unchanged';
      await tx.update(messages).set({ meta: sql`${messages.meta} || ${JSON.stringify({ client_deleted: { at: e.at.toISOString() } })}::jsonb` }).where(eq(messages.id, row.id));
      this.realtime?.touchHere(row.conversationId, { message: { id: row.id, kind: 'updated' } });
      return 'updated';
    }

    const raw = row.meta['edited'];
    const prev = typeof raw === 'object' && raw !== null ? (raw as { at?: unknown; hidden?: unknown; previous?: unknown; by?: unknown }) : null;
    // Lo editado desde Sales Smart (ADR-84): el aviso de esa misma edición, cifrado o con el mismo texto, no tiene nada que añadir
    if (e.fromMe && typeof prev?.by === 'string' && (e.text === null || clipBody(e.text) === row.body)) return 'unchanged';
    const prevAt = typeof prev?.at === 'string' ? Date.parse(prev.at) : Number.NaN;
    // La misma corrección puede llegar dos veces: solo cambia algo si ahora sí trae el texto que antes venía cifrado
    if (!Number.isNaN(prevAt) && (prevAt > e.at.getTime() || (prevAt === e.at.getTime() && !(prev?.hidden === true && e.text !== null)))) return 'unchanged';

    const text = e.text === null ? null : clipBody(e.text);
    const previous = prev && 'previous' in prev ? prev.previous : text !== null ? row.body : undefined;
    const edited = { at: e.at.toISOString(), hidden: text === null, ...(previous !== undefined ? { previous } : {}) };
    await tx
      .update(messages)
      .set({ ...(text !== null ? { body: text } : {}), meta: sql`${messages.meta} || ${JSON.stringify({ edited })}::jsonb` })
      .where(eq(messages.id, row.id));
    this.realtime?.touchHere(row.conversationId, { message: { id: row.id, kind: 'updated' } });
    return 'updated';
  }

  /**
   * WhatsApp avisa que una persona cambió de número o de identificador (ADR-81): su contacto aprende el BSUID nuevo y sus conversaciones abiertas de esa conexión pasan a escribirle ahí. El teléfono de la ficha no
   * cambia solo: en un cambio de número queda una nota interna con el nuevo para que una persona lo revise. Idempotente. Un aviso de alguien que no conocemos no hace nada.
   */
  async applyIdentityChange(tx: TenantTx, channelAccountId: string, change: NormalizedIdentityChange): Promise<'updated' | 'unchanged'> {
    const contact = await this.contacts.applyWhatsappChange(tx, change);
    if (!contact) return 'unchanged';
    const digits = (e164: string): string => e164.slice(1);
    const before = [change.previousBsuid, change.previousPhone ? digits(change.previousPhone) : null].filter((v): v is string => v !== null);
    const after = change.phone ? digits(change.phone) : change.bsuid;
    const moved =
      after && before.length > 0
        ? await tx
            .update(conversations)
            .set({ peerId: after, updatedAt: new Date() })
            .where(and(eq(conversations.contactId, contact.id), eq(conversations.channelAccountId, channelAccountId), ne(conversations.status, 'closed'), inArray(conversations.peerId, before.filter((v) => v !== after))))
            .returning({ id: conversations.id })
        : [];
    if (!contact.learned && moved.length === 0) return 'unchanged';
    await writeAudit(tx, { entityType: 'contact', entityId: contact.id, field: 'wa_identity_changed', newValue: { change: change.kind }, source: 'meta' });
    for (const c of moved) {
      if (change.kind === 'number') {
        const body = change.phone ? `WhatsApp avisa que el cliente cambió de número. El nuevo es ${change.phone}. Revisa el teléfono de su ficha.` : 'WhatsApp avisa que el cliente cambió de número. Revisa el teléfono de su ficha.';
        await tx.insert(messages).values({ conversationId: c.id, channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body, status: 'internal', sentAt: change.at });
      }
      this.realtime?.touchHere(c.id, {});
    }
    return 'updated';
  }

  /**
   * Para quien escribe PRIMERO (un formulario con seguimiento por plantilla, M9.2): la conversación abierta del contacto en el canal, o una nueva sin responsable (el que llama se lo pone).
   * Misma serialización que la de los mensajes entrantes, así un envío del formulario y un mensaje del cliente a la vez no abren dos conversaciones.
   */
  openFor(tx: TenantTx, contactId: string, channelAccountId: string, peerId: string, audit: AuditSource): Promise<{ id: string; created: boolean }> {
    return this.openConversation(tx, contactId, channelAccountId, peerId, audit);
  }

  /** La conversación abierta del contacto en el canal, o una nueva. Serializa por (contacto, canal): dos mensajes simultáneos no abren dos. */
  private async openConversation(tx: TenantTx, contactId: string, channelAccountId: string, peerId: string, audit: AuditSource): Promise<{ id: string; created: boolean }> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`conversation:${contactId}:${channelAccountId}`}::text || ':' || app_org()::text), 0))`);
    const [open] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.contactId, contactId), eq(conversations.channelAccountId, channelAccountId), ne(conversations.status, 'closed')))
      .limit(1);
    if (open) return { id: open.id, created: false };
    const [c] = await tx.insert(conversations).values({ contactId, channelAccountId, peerId }).returning({ id: conversations.id });
    await writeAudit(tx, { entityType: 'conversation', entityId: c!.id, newValue: { contact_id: contactId, channel_account_id: channelAccountId, status: 'unassigned' }, source: audit });
    return { id: c!.id, created: true };
  }
}
