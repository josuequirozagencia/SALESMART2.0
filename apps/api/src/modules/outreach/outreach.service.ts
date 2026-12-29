import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { channelAccounts, contacts, conversations, messageAttachments, messages, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { AttachmentsService } from '../attachments';
import { writeAudit } from '../audit';
import { ConversationsService, NEW_SOCIAL_PEER, networkOf, supportsTemplateSend } from '../conversations';
import { RealtimeService } from '../realtime';
import { renderedText, TemplatesService } from '../templates';

/** Cuánto dura la ventana de atención de WhatsApp tras el último mensaje del cliente. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

export interface TemplateOutreach {
  readonly contactId: string;
  /** Teléfono en E.164. */
  readonly phone: string;
  readonly channelId: string;
  readonly templateId: string;
  /** Valores de las variables, ya resueltos (por clave: `body:1`, `body:nombre`, `button:0:1`…). */
  readonly params: Readonly<Record<string, string>>;
  /** Cola con la que nace la conversación si no existía; sin ella, la de la conexión. */
  readonly queueId: string | null;
  /** Responsable del lead: si la conversación nace aquí queda «pendiente» para esa persona; sin él, «sin asignar». */
  readonly ownerId: string | null;
  readonly now: Date;
  /** Quién lo manda: una regla del sistema (por omisión) o una campaña masiva. Las dos dejan el mensaje en cola y NO cuentan como respuesta humana. */
  readonly senderType?: 'automation' | 'campaign';
}

/** Un texto libre por WhatsApp QR de una campaña o del seguimiento de un formulario (ADR-98): abre (o reutiliza) la conversación del contacto en esa conexión y deja el mensaje en cola. */
export interface TextOutreach {
  readonly contactId: string;
  /** Teléfono en E.164. */
  readonly phone: string;
  readonly channelId: string;
  readonly text: string;
  readonly queueId: string | null;
  /** Responsable del lead: si la conversación nace aquí queda «pendiente» para esa persona; sin él, «sin asignar». */
  readonly ownerId: string | null;
  readonly now: Date;
  /** Quién lo manda: una campaña (por omisión) o una regla del sistema. */
  readonly senderType?: 'automation' | 'campaign';
}

export type OutreachOutcome = { sent: true; conversationId: string; messageId: string } | { sent: false; reason: 'revoked' | 'channel_unavailable' | 'template_unavailable' };

/**
 * Mensajes automáticos que nacen de una regla del sistema (formularios, M9.2; automatizaciones, M9.3), no de una persona: quedan en cola como `sender_type = automation` y los envía la misma tarea de
 * siempre. NO cuentan como respuesta humana (no detienen el SLA ni mueven la conversación). Corre DENTRO de la transacción de quien llama. Un motivo previsible por el que no se puede enviar
 * NO es un error: devuelve `sent: false` con la causa y quien llama decide (el formulario deja una tarea; la automatización registra el paso como omitido).
 */
@Injectable()
export class OutreachService {
  constructor(
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(ConversationsService) private readonly conversationsSvc: ConversationsService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
  ) {}

  /**
   * Lo que hace falta para enviar la plantilla y no depende de escribir nada: consentimiento, conexión activa que admita plantillas (WhatsApp oficial o vía Zernio) y plantilla enviable con sus valores. Solo lee: lo usan el envío y la
   * prueba en seco de las automatizaciones (así dicen lo mismo).
   */
  async checkTemplate(tx: TenantTx, i: Pick<TemplateOutreach, 'contactId' | 'channelId' | 'templateId' | 'params'>): Promise<{ ok: true; ch: { id: string; queueId: string | null; social: boolean }; row: Awaited<ReturnType<TemplatesService['getSendable']>>; prepared: ReturnType<TemplatesService['prepare']> } | { ok: false; reason: 'revoked' | 'channel_unavailable' | 'template_unavailable' }> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c || c.consent === 'revoked') return { ok: false, reason: 'revoked' };
    const [ch] = await tx
      .select({ id: channelAccounts.id, queueId: channelAccounts.queueId, provider: channelAccounts.provider, settings: channelAccounts.settings })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.id, i.channelId), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active')))
      .limit(1);
    if (!ch || !supportsTemplateSend(ch.provider, networkOf(ch.provider, ch.settings))) return { ok: false, reason: 'channel_unavailable' };
    try {
      const row = await this.templates.getSendable(tx, i.channelId, i.templateId);
      return { ok: true, ch: { id: ch.id, queueId: ch.queueId, social: ch.provider === 'zernio' }, row, prepared: this.templates.prepare(row, { ...i.params }) };
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof ConflictError || e instanceof ValidationError) return { ok: false, reason: 'template_unavailable' }; // plantilla borrada, ya no aprobada o con valores que Meta rechazaría
      throw e;
    }
  }

  /** Deja una plantilla de WhatsApp en cola para el contacto, abriendo la conversación si no hay una. */
  async sendTemplate(tx: TenantTx, i: TemplateOutreach): Promise<OutreachOutcome> {
    const plan = await this.checkTemplate(tx, i);
    if (!plan.ok) return { sent: false, reason: plan.reason };
    const { ch, row, prepared } = plan;
    const conv = await this.openAndAssign(tx, i, ch.queueId, ch.social ? await this.socialPeer(tx, i) : undefined);
    const template = { id: row.id, name: row.name, language: row.language, category: row.category, buttons: prepared.rendered.buttons, send: prepared.send };
    const m = await this.queue(tx, conv.id, i.channelId, 'template', renderedText(prepared.rendered), { template }, i.now, i.senderType ?? 'automation');
    this.realtime.touchHere(conv.id, { ...(conv.created ? { created: true } : {}), message: { id: m, kind: 'created' } });
    return { sent: true, conversationId: conv.id, messageId: m };
  }

  /**
   * Para las CAMPAÑAS por WhatsApp QR (v17 · 17.4): abre —o reutiliza— la conversación abierta del contacto en esa conexión y deja un TEXTO LIBRE en cola (sin plantilla ni ventana de 24 h, que el QR
   * no tiene). `sendText` NO sirve para esto a propósito: nunca abre conversaciones, y las automatizaciones dependen de eso. La conversación nueva nace asignada al responsable del lead
   * (pendiente de aceptar) o, sin él, a quien pasó el que llama; NO consume el reparto, no pone «Lead» y no arranca cronómetros. Nunca a quien pidió la baja.
   */
  async openAndSendText(tx: TenantTx, i: TextOutreach): Promise<{ sent: true; conversationId: string; messageId: string } | { sent: false; reason: 'revoked' | 'channel_unavailable' }> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c || c.consent === 'revoked') return { sent: false, reason: 'revoked' };
    const [ch] = await tx
      .select({ id: channelAccounts.id, queueId: channelAccounts.queueId })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.id, i.channelId), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'), inArray(channelAccounts.provider, ['evolution', 'waha'])))
      .limit(1);
    if (!ch) return { sent: false, reason: 'channel_unavailable' };
    const conv = await this.openAndAssign(tx, i, ch.queueId);
    const m = await this.queue(tx, conv.id, i.channelId, 'text', i.text, {}, i.now, i.senderType ?? 'campaign');
    this.realtime.touchHere(conv.id, { ...(conv.created ? { created: true } : {}), message: { id: m, kind: 'created' } });
    return { sent: true, conversationId: conv.id, messageId: m };
  }

  /**
   * Solo abre —o reutiliza— la conversación del contacto en una conexión de WhatsApp oficial o por QR, SIN escribir nada (ADR-104: la confirmación de la cita sale después, cuando el enlace está listo).
   * Null si el contacto pidió la baja o la conexión ya no sirve.
   */
  async openConversation(tx: TenantTx, i: Pick<TextOutreach, 'contactId' | 'phone' | 'channelId' | 'queueId' | 'ownerId' | 'now'>): Promise<string | null> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c || c.consent === 'revoked') return null;
    const [ch] = await tx
      .select({ id: channelAccounts.id, queueId: channelAccounts.queueId })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.id, i.channelId), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'), inArray(channelAccounts.provider, ['meta_cloud', 'evolution', 'waha'])))
      .limit(1);
    if (!ch) return null;
    const conv = await this.openAndAssign(tx, i, ch.queueId);
    if (conv.created) this.realtime.touchHere(conv.id, { created: true });
    return conv.id;
  }

  /** En Zernio se escribe a SU conversación: si ya hubo una con este contacto se reutiliza; si no, queda marcada para abrirla con la plantilla (ADR-85). */
  private async socialPeer(tx: TenantTx, i: Pick<TemplateOutreach, 'contactId' | 'phone' | 'channelId'>): Promise<string> {
    const [previous] = await tx
      .select({ peerId: conversations.peerId })
      .from(conversations)
      .where(and(eq(conversations.contactId, i.contactId), eq(conversations.channelAccountId, i.channelId), sql`${conversations.peerId} NOT LIKE ${`${NEW_SOCIAL_PEER}%`}`))
      .orderBy(desc(conversations.createdAt))
      .limit(1);
    return previous?.peerId ?? `${NEW_SOCIAL_PEER}${i.phone.replace(/\D/g, '')}`;
  }

  /** Abre o reutiliza la conversación del contacto y, si es nueva, la deja asignada a su responsable (pendiente de aceptar) o sin asignar. No hay mensaje del cliente: ni cronómetro de respuesta. */
  private async openAndAssign(tx: TenantTx, i: Pick<TemplateOutreach, 'contactId' | 'phone' | 'channelId' | 'queueId' | 'ownerId' | 'now'>, channelQueueId: string | null, peerId?: string): Promise<{ id: string; created: boolean }> {
    const conv = await this.conversationsSvc.openFor(tx, i.contactId, i.channelId, peerId ?? i.phone.replace(/\D/g, ''), 'api');
    if (conv.created) {
      await tx
        .update(conversations)
        .set({ queueId: i.queueId ?? channelQueueId, ...(i.ownerId ? { ownerId: i.ownerId, assignedAt: i.now, assignmentSource: 'distribution', status: 'pending' } : {}), updatedAt: i.now })
        .where(eq(conversations.id, conv.id));
      if (i.ownerId) await writeAudit(tx, { entityType: 'conversation', entityId: conv.id, field: 'owner_id', oldValue: null, newValue: i.ownerId, source: 'api' });
    }
    return conv;
  }

  /**
   * A qué conversación iría un texto libre automático: la ABIERTA más reciente del contacto, solo dentro de la ventana de 24 h de WhatsApp (en un canal sin ventana, como GoHighLevel, siempre). Nunca abre
   * una conversación: sin conversación abierta o con la ventana cerrada no hay a quién ni cómo escribirle. Con `lock` bloquea la fila (para escribir); sin él solo lee (prueba en seco).
   */
  async textTarget(tx: TenantTx, i: { contactId: string; now: Date }, lock: boolean): Promise<{ ok: true; conversationId: string; channelId: string; provider: string } | { ok: false; reason: 'revoked' | 'no_conversation' | 'window_closed' | 'channel_unavailable' }> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c || c.consent === 'revoked') return { ok: false, reason: 'revoked' };
    const q = tx
      .select({ id: conversations.id, channelId: conversations.channelAccountId, lastInboundAt: conversations.lastInboundAt, provider: channelAccounts.provider, state: channelAccounts.status })
      .from(conversations)
      .innerJoin(channelAccounts, and(eq(channelAccounts.id, conversations.channelAccountId), isNull(channelAccounts.deletedAt)))
      .where(and(eq(conversations.contactId, i.contactId), sql`${conversations.status} <> 'closed'`))
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))
      .limit(1);
    const [conv] = lock ? await q.for('update', { of: conversations }) : await q;
    if (!conv) return { ok: false, reason: 'no_conversation' };
    if (conv.state !== 'active') return { ok: false, reason: 'channel_unavailable' };
    if (conv.provider !== 'ghl' && conv.provider !== 'evolution' && conv.provider !== 'waha' && (!conv.lastInboundAt || i.now.getTime() - conv.lastInboundAt.getTime() >= WINDOW_MS)) return { ok: false, reason: 'window_closed' };
    return { ok: true, conversationId: conv.id, channelId: conv.channelId, provider: conv.provider };
  }

  /**
   * Un archivo (de la biblioteca, ya leído) en la conversación que `textTarget` eligió (V21 · 21.3). El contenido se revisa otra vez (tipo por contenido, tamaño, antivirus) y se guarda como adjunto
   * PROPIO del mensaje bajo una clave que decide quien llama (así reintentar no deja copias de más). Con pie para imagen, video y documento; un audio no lleva pie: el audio sale primero y el
   * texto, si lo hay, va como otro mensaje justo después. Mensajes de la regla (`automation`): no cuentan como respuesta humana.
   */
  async sendAttachment(
    tx: TenantTx,
    target: { conversationId: string; channelId: string },
    i: { attachmentId: string; file: { bytes: Buffer; contentType: string; filename: string }; sourceAssetId?: string; caption: string; now?: Date },
  ): Promise<{ messages: 1 | 2 }> {
    const now = i.now ?? new Date();
    const prepared = await this.files.prepareUpload(i.file.bytes, i.file.contentType, i.file.filename);
    if (prepared.kind === 'sticker') throw new ConflictError('ATTACHMENT_UNSUPPORTED_TYPE', 'Un sticker no se puede adjuntar a un mensaje automático');
    const organizationId = TenantContext.current().organizationId;
    const stored = await this.files.scanAndStore(organizationId, i.attachmentId, prepared);
    try {
      const caption = i.caption.trim().slice(0, 1024);
      const captionable = prepared.kind === 'image' || prepared.kind === 'video' || prepared.kind === 'document';
      const first = await this.queue(tx, target.conversationId, target.channelId, prepared.kind, captionable && caption !== '' ? caption : null, {}, now);
      await tx.insert(messageAttachments).values({
        id: i.attachmentId,
        conversationId: target.conversationId,
        messageId: first,
        direction: 'out',
        kind: prepared.kind,
        mimeType: prepared.mime,
        filename: prepared.filename,
        sizeBytes: prepared.bytes.length,
        storageKey: stored.key,
        checksum: prepared.checksum,
        state: 'ready',
        scanStatus: stored.scanStatus,
        sourceAssetId: i.sourceAssetId ?? null,
        createdBy: null,
      });
      let n: 1 | 2 = 1;
      if (!captionable && caption !== '') {
        await this.queue(tx, target.conversationId, target.channelId, 'text', caption, {}, new Date(now.getTime() + 1), 'automation', false); // el mismo envío que el archivo: cuenta una vez
        n = 2;
      }
      this.realtime.touchHere(target.conversationId, { message: { id: first, kind: 'created' } });
      return { messages: n };
    } catch (e) {
      await this.files.remove(stored.key);
      throw e;
    }
  }

  /** Un texto libre automático en la conversación que `textTarget` elige; devuelve el motivo si no se puede. */
  async sendText(tx: TenantTx, i: { contactId: string; text: string; now: Date }): Promise<{ sent: true; conversationId: string } | { sent: false; reason: 'revoked' | 'no_conversation' | 'window_closed' | 'channel_unavailable' }> {
    const t = await this.textTarget(tx, i, true);
    if (!t.ok) return { sent: false, reason: t.reason };
    const m = await this.queue(tx, t.conversationId, t.channelId, 'text', i.text, {}, i.now);
    this.realtime.touchHere(t.conversationId, { message: { id: m, kind: 'created' } });
    return { sent: true, conversationId: t.conversationId };
  }

  /** El mensaje de salida automático, en cola; no cambia el estado ni el responsable de la conversación. */
  private async queue(tx: TenantTx, conversationId: string, channelId: string, kind: 'text' | 'template' | 'image' | 'video' | 'audio' | 'document', body: string | null, meta: Record<string, unknown>, now: Date, senderType: 'automation' | 'campaign' = 'automation', proactive = true): Promise<string> {
    const [m] = await tx
      .insert(messages)
      .values({ conversationId, channelAccountId: channelId, direction: 'out', senderType, kind, body, meta: proactive ? { ...meta, proactive: true } : meta, status: 'queued', sentAt: now, attempts: 0, nextAttemptAt: now })
      .returning({ id: messages.id });
    await tx
      .update(conversations)
      .set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${now.toISOString()}::timestamptz), ${now.toISOString()}::timestamptz)`, updatedAt: now })
      .where(eq(conversations.id, conversationId));
    return m!.id;
  }
}
