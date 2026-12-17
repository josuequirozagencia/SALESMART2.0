import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { contacts, conversations, Database, messageAttachments, messages, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { AttachmentsService, type PreparedFile } from '../attachments';
import { writeAudit } from '../audit';
import { isDeleted } from './message-change-rules';
import { OrgDirectoryService } from '../organizations';
import { RealtimeService } from '../realtime';
import { SlaService } from '../sla';
import { forwardPlan, type ForwardPlan } from './forward-plan';
import { assertCanReply, assertWindowOpen, loadConversation, scopeOf, type InboxAccess, type InboxScope } from './inbox.access';
import { MAX_MESSAGE_LENGTH, type ForwardDto } from './inbox.dto';
import type { MessageView } from './inbox.views';
import { OutboundService } from './outbound.service';

interface Source {
  plan: Exclude<ForwardPlan, { type: 'none' }>;
  file: { kind: string; mime: string; filename: string | null; key: string } | null;
}
interface Target {
  channelId: string;
  provider: string;
  status: string;
}

const REFUSAL: Record<Extract<ForwardPlan, { type: 'none' }>['reason'], string> = {
  unsupported: 'Este tipo de mensaje no se puede reenviar',
  empty: 'Este mensaje no tiene texto que reenviar',
  too_long: 'El texto de este mensaje es demasiado largo para reenviarlo',
};

/**
 * Reenviar un mensaje a OTRA conversación (menú de mensajes, Fase 2). La persona debe VER la conversación de origen (404 si no) y poder responder en la de destino, con las mismas reglas
 * que al escribirle: quién puede, abierta, conexión activa y ventana de 24 h; además, a un contacto que pidió no recibir mensajes no se le reenvía. El archivo se COPIA a un adjunto propio
 * del destino (se vuelve a revisar). Es un mensaje humano: detiene el SLA y deja la conversación «esperando al cliente». La marca «Reenviado» se ve solo aquí: el cliente recibe un
 * mensaje normal. `Idempotency-Key` evita mandarlo dos veces. El texto y los nombres de archivo no van a la auditoría ni a los registros.
 */
@Injectable()
export class MessageForwardService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OutboundService) private readonly outbound: OutboundService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  async forward(access: InboxAccess, conversationId: string, messageId: string, key: string, dto: ForwardDto): Promise<{ message: MessageView; created: boolean }> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const to = dto.to_conversation_id;
    if (to === conversationId) throw new ValidationError([{ path: 'to_conversation_id', code: 'same_conversation', message: 'Elige otra conversación' }]);
    const hash = createHash('sha256').update(JSON.stringify([conversationId, messageId, to])).digest('hex');

    const first = await this.db.withTenant(async (tx): Promise<{ prior: string } | { prior: null; source: Source; target: Target }> => {
      // Primero la llave: repetir un envío ya hecho responde igual aunque el original haya cambiado
      const prior = await this.prior(tx, scope, to, key, hash);
      if (prior) return { prior };
      const source = await this.source(tx, scope, conversationId, messageId);
      return { prior: null, source, target: await this.target(tx, scope, to, source, false) };
    });
    if (first.prior !== null) return { message: await this.outbound.sendNow(first.prior), created: false };
    const { source } = first;

    // El archivo se copia fuera de la transacción: es almacenamiento externo
    let copy: { id: string; key: string; scan: 'clean' | 'skipped'; file: PreparedFile } | null = null;
    let saved = false;
    try {
      if (source.file) {
        const original = await this.files.read(source.file.key);
        // Una foto o un video enviado como archivo original sigue siéndolo solo por WhatsApp por QR; por los demás canales sale como foto o video
        const asFile = (first.target.provider === 'evolution' || first.target.provider === 'waha') && source.file.kind === 'document' && /^(image|video)\//.test(source.file.mime);
        const file = await this.files.prepareUpload(original, source.file.mime, source.file.filename, asFile);
        const id = uuidv7();
        const stored = await this.files.scanAndStore(TenantContext.current().organizationId, id, file);
        copy = { id, key: stored.key, scan: stored.scanStatus, file };
      }
      const timeZone = (await this.directory.current()).timeZone;
      const result = await this.db.withTenant(async (tx) => {
        // Con la conversación de destino bloqueada, dos peticiones iguales a la vez se ponen en fila y la segunda ve la primera
        await loadConversation(tx, scope, to, true);
        const prior = await this.prior(tx, scope, to, key, hash);
        if (prior) return { id: prior, created: false };
        // Se revalida: mientras se copiaba pudo cerrarse, vencer la ventana o pedir la baja
        const target = await this.target(tx, scope, to, source, true);
        const now = new Date();
        const kind = copy ? copy.file.kind : 'text';
        const body = source.plan.type === 'text' ? source.plan.text : kind === 'audio' ? null : source.plan.caption;
        const [m] = await tx
          .insert(messages)
          .values({ conversationId: to, channelAccountId: target.channelId, direction: 'out', senderType: 'human', kind, body, meta: { forwarded: true, forward_key: key, forward_hash: hash }, status: 'queued', sentAt: now, createdBy: scope.userId, attempts: 0, nextAttemptAt: now })
          .returning({ id: messages.id });
        if (copy) {
          await tx.insert(messageAttachments).values({ id: copy.id, conversationId: to, messageId: m!.id, direction: 'out', kind: copy.file.kind, mimeType: copy.file.mime, filename: copy.file.filename, sizeBytes: copy.file.bytes.length, storageKey: copy.key, checksum: copy.file.checksum, state: 'ready', scanStatus: copy.scan, createdBy: scope.userId });
        }
        const stamp = now.toISOString();
        await tx
          .update(conversations)
          .set({ status: 'waiting', lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${stamp}::timestamptz), ${stamp}::timestamptz)`, unreadCount: 0, updatedAt: now })
          .where(eq(conversations.id, to));
        await this.sla.stopOnReply(tx, to, m!.id, { now, timeZone });
        if (target.status === 'pending') await writeAudit(tx, { entityType: 'conversation', entityId: to, field: 'status', oldValue: 'pending', newValue: 'waiting' });
        await writeAudit(tx, { entityType: 'conversation', entityId: to, field: 'forward', newValue: { from_conversation_id: conversationId, from_message_id: messageId, kind }, source: 'manual' });
        this.realtime?.touchHere(to);
        return { id: m!.id, created: true };
      });
      saved = result.created;
      return { message: await this.outbound.sendNow(result.id), created: result.created };
    } finally {
      if (!saved && copy) await this.files.remove(copy.key);
    }
  }

  /** El mensaje que se reenvía: de una conversación que la persona ve, nunca una nota y, si es un archivo, ya guardado y sin virus. */
  private async source(tx: TenantTx, scope: InboxScope, conversationId: string, messageId: string): Promise<Source> {
    await loadConversation(tx, scope, conversationId);
    const [m] = await tx.select({ kind: messages.kind, body: messages.body, meta: messages.meta }).from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId))).limit(1);
    if (!m) throw new NotFoundError();
    if (isDeleted(m.meta)) throw new ConflictError('FORWARD_UNSUPPORTED', 'Este mensaje se eliminó: no se puede reenviar');
    const plan = forwardPlan(m, MAX_MESSAGE_LENGTH);
    if (plan.type === 'none') throw new ConflictError('FORWARD_UNSUPPORTED', REFUSAL[plan.reason]);
    if (plan.type === 'text') return { plan, file: null };
    const [a] = await tx
      .select({ kind: messageAttachments.kind, mime: messageAttachments.mimeType, filename: messageAttachments.filename, state: messageAttachments.state, scan: messageAttachments.scanStatus, key: messageAttachments.storageKey })
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, messageId))
      .limit(1);
    if (!a || a.state !== 'ready' || !a.key || (a.scan !== 'clean' && a.scan !== 'skipped')) throw new ConflictError('FORWARD_FILE_UNAVAILABLE', 'El archivo de este mensaje no está disponible para reenviarlo');
    return { plan, file: { kind: a.kind, mime: a.mime, filename: a.filename, key: a.key } };
  }

  /** Todo lo que debe cumplir la conversación de destino, sin escribir. Con `lock` la bloquea. */
  private async target(tx: TenantTx, scope: InboxScope, conversationId: string, source: Source, lock: boolean): Promise<Target> {
    const { c, channel, collab } = await loadConversation(tx, scope, conversationId, lock);
    assertCanReply(scope, c, channel.state, collab, channel.provider);
    if (source.file && channel.provider === 'ghl') throw new ConflictError('CHANNEL_NO_MEDIA', 'GoHighLevel no admite archivos');
    const [contact] = await tx.select({ consent: contacts.consent }).from(contacts).where(eq(contacts.id, c.contactId)).limit(1);
    if (contact?.consent === 'revoked') throw new ConflictError('CONTACT_OPTED_OUT', 'Este contacto pidió no recibir mensajes: no se le puede reenviar');
    assertWindowOpen(c.lastInboundAt, new Date(), channel, true);
    return { channelId: c.channelAccountId, provider: channel.provider, status: c.status };
  }

  /** El mensaje que ya dejó esta misma llave (misma persona y misma petición); con otros datos, 409. */
  private async prior(tx: TenantTx, scope: InboxScope, conversationId: string, key: string, hash: string): Promise<string | null> {
    await loadConversation(tx, scope, conversationId);
    const [row] = await tx
      .select({ id: messages.id, createdBy: messages.createdBy, meta: messages.meta })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), sql`${messages.meta}->>'forward_key' = ${key}`))
      .limit(1);
    if (!row) return null;
    if (row.createdBy !== scope.userId || row.meta['forward_hash'] !== hash) throw new ConflictError('IDEMPOTENCY_MISMATCH', 'Esa llave ya se usó con otros datos');
    return row.id;
  }
}
