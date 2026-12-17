import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { channelAccounts, contactPhones, contacts, conversations, Database, messages, qrAccounts, queueMembers, queues, socialAccounts, whatsappAccounts, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { writeAudit } from '../audit';
import { ContactsService } from '../contacts';
import { ConversationsService, networkOf } from '../conversations';
import { OrgDirectoryService } from '../organizations';
import { ConversationOwnerBus } from '../queues';
import { RealtimeService } from '../realtime';
import { TemplatesService, type TemplateList } from '../templates';
import { START_CONTACT_TEXT, startContactBlock, startRule, windowIsOpen, type StartContactBlock, type StartKind, type StartMode, type StartBlock } from './conversation-start-rules';
import { scopeOf, visibleTo, type InboxAccess, type InboxScope } from './inbox.access';
import type { StartConversationDto } from './inbox.dto';
import type { MessageView } from './inbox.views';
import { OutboundService } from './outbound.service';
import { NEW_SOCIAL_PEER } from './social-send';

/** Además de lo de la bandeja: si la persona ve todos los contactos de la empresa (sin ello, solo los suyos). */
export interface StartAccess extends InboxAccess {
  readonly contactsViewAll: boolean;
}

export interface StartConnection {
  id: string;
  name: string;
  kind: StartKind;
  /** Qué se puede mandar como primer mensaje. */
  mode: StartMode | null;
  blocked: StartBlock | null;
  reason: string | null;
  /** La conversación ya abierta por esta conexión, solo si la persona puede verla. */
  conversation_id: string | null;
  department_id: string | null;
}

export interface StartOptions {
  contact: { id: string; name: string; phone: string | null; consent: string };
  blocked: StartContactBlock | null;
  blocked_reason: string | null;
  connections: StartConnection[];
  departments: Array<{ id: string; name: string }>;
}

export interface StartResult {
  conversation_id: string;
  message: MessageView;
  /** La misma petición ya se había atendido: no se envió nada de nuevo. */
  repeated: boolean;
}

interface Facts {
  contact: StartOptions['contact'];
  connections: Array<StartConnection & { provider: string; lastInboundAt: Date | null; previousPeer: string | null }>;
  departments: Array<{ id: string; name: string }>;
}

/**
 * Escribirle PRIMERO a un contacto (ADR-85, fase 2): quien tiene permiso de responder elige la conexión y el departamento y manda el primer mensaje (texto por QR; plantilla por WhatsApp oficial sin
 * ventana abierta y por WhatsApp vía Zernio). La conversación nace asignada a quien la inicia (a mano: no consume el reparto ni su tope), el mensaje es humano y sale por la cola de siempre. No pone
 * «Lead», no deja toque de anuncio y no manda nada a Meta. Nunca se duplica la conversación abierta de la conexión, ni se escribe a quien pidió no ser contactado.
 * El asesor solo ve sus contactos (404 uniforme) y solo usa las conexiones de sus departamentos.
 */
@Injectable()
export class ConversationStartService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(ConversationsService) private readonly conversationsSvc: ConversationsService,
    @Inject(OutboundService) private readonly outbound: OutboundService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    @Optional() @Inject(ConversationOwnerBus) private readonly owned?: ConversationOwnerBus,
  ) {}

  async options(access: StartAccess, contactId: string): Promise<StartOptions> {
    const scope = this.writer(access);
    const f = await this.db.withTenant((tx) => this.facts(tx, scope, access.contactsViewAll, contactId, new Date()));
    const blocked = startContactBlock(f.contact);
    return {
      contact: f.contact,
      blocked,
      blocked_reason: blocked ? START_CONTACT_TEXT[blocked] : null,
      connections: f.connections.map((c) => ({ id: c.id, name: c.name, kind: c.kind, mode: c.mode, blocked: c.blocked, reason: c.reason, conversation_id: c.conversation_id, department_id: c.department_id })),
      departments: f.departments,
    };
  }

  /** Las plantillas aprobadas de una conexión por la que se puede escribir primero a este contacto. */
  async templatesFor(access: StartAccess, contactId: string, channelId: string): Promise<TemplateList> {
    const scope = this.writer(access);
    const f = await this.db.withTenant((tx) => this.facts(tx, scope, access.contactsViewAll, contactId, new Date()));
    const connection = f.connections.find((c) => c.id === channelId);
    if (!connection) throw new NotFoundError();
    if (connection.blocked) this.refuse(connection);
    if (connection.mode === 'text') return { items: [], synced_at: null, sync_error: null };
    return this.templates.forChannel(channelId);
  }

  async start(access: StartAccess, contactId: string, dto: StartConversationDto, key: string): Promise<StartResult> {
    const scope = this.writer(access);
    const now = new Date();
    const timeZone = (await this.directory.current()).timeZone;
    const done = await this.db.withTenant(async (tx) => {
      const before = await this.repeated(tx, scope, contactId, key);
      if (before) return { ...before, repeated: true };

      const f = await this.facts(tx, scope, access.contactsViewAll, contactId, now);
      const blocked = startContactBlock(f.contact);
      if (blocked) throw new ConflictError(blocked === 'opted_out' ? 'CONTACT_OPTED_OUT' : 'CONTACT_NO_PHONE', START_CONTACT_TEXT[blocked]);
      const connection = f.connections.find((c) => c.id === dto.channel_id);
      if (!connection) throw new NotFoundError();
      if (connection.blocked) this.refuse(connection);
      if (dto.text !== undefined && connection.mode === 'template') throw new ConflictError('WINDOW_CLOSED', 'Por esta conexión el primer mensaje tiene que ser una plantilla aprobada');
      if (dto.template_id !== undefined && connection.mode === 'text') throw new ConflictError('TEMPLATE_UNSUPPORTED', 'Por WhatsApp QR no hay plantillas: escribe el mensaje');
      const queueId = dto.queue_id === undefined ? (f.departments.some((d) => d.id === connection.department_id) ? connection.department_id : null) : dto.queue_id;
      if (queueId !== null && !f.departments.some((d) => d.id === queueId)) throw new ValidationError([{ path: 'queue_id', code: 'not_allowed', message: 'Ese departamento no existe o no es uno de los tuyos' }]);

      const digits = f.contact.phone!.replace(/\D/g, '');
      // En Zernio se responde a SU conversación: si ya hubo una por esta conexión se reutiliza; si no, queda marcada para abrirla con la plantilla
      const peer = connection.kind === 'whatsapp_social' ? (connection.previousPeer ?? `${NEW_SOCIAL_PEER}${digits}`) : digits;
      const conv = await this.conversationsSvc.openFor(tx, contactId, connection.id, peer, 'manual');
      if (!conv.created) {
        // Se creó entre la comprobación y el candado: la misma petición repetida, o alguien más
        const same = await this.repeated(tx, scope, contactId, key);
        if (same) return { ...same, repeated: true };
        throw new ConflictError('CONVERSATION_ALREADY_OPEN', 'Ya hay una conversación abierta por esta conexión: ábrela desde el contacto');
      }
      await tx
        .update(conversations)
        .set({ queueId, ownerId: scope.userId, assignedAt: now, assignmentSource: 'manual', status: 'working', lastInboundAt: windowIsOpen(connection.lastInboundAt, now) ? connection.lastInboundAt : null, updatedAt: now })
        .where(eq(conversations.id, conv.id));
      await writeAudit(tx, { entityType: 'conversation', entityId: conv.id, field: 'owner_id', oldValue: null, newValue: scope.userId });
      const messageId = await this.outbound.enqueueFirst(tx, scope, conv.id, dto.text !== undefined ? { text: dto.text } : { templateId: dto.template_id!, params: dto.params ?? {} }, key, now, timeZone);
      await this.contacts.assignOwnerIfNone(tx, contactId, scope.userId);
      await this.owned?.publish(tx, { conversationId: conv.id, contactId, userId: scope.userId, how: 'taken', queueId, timeZone });
      this.realtime?.touchHere(conv.id, { created: true, message: { id: messageId, kind: 'created' } });
      return { conversationId: conv.id, messageId, repeated: false };
    });
    const message = done.repeated ? await this.outbound.viewOf(done.messageId) : await this.outbound.sendNow(done.messageId);
    return { conversation_id: done.conversationId, message, repeated: done.repeated };
  }

  private writer(access: InboxAccess): InboxScope {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    return scope;
  }

  private refuse(c: StartConnection): never {
    if (c.blocked === 'not_your_department') throw new ForbiddenError('CHANNEL_NOT_YOURS', c.reason!);
    const code: Record<Exclude<StartBlock, 'not_your_department'>, string> = { already_open: 'CONVERSATION_ALREADY_OPEN', attended: 'CONVERSATION_ATTENDED', unsupported: 'CHANNEL_UNSUPPORTED', disabled: 'CHANNEL_DISABLED', session_down: 'QR_SESSION_DOWN' };
    throw new ConflictError(code[c.blocked as Exclude<StartBlock, 'not_your_department'>], c.reason!);
  }

  /** La misma petición (la misma llave, de la misma persona, para el mismo contacto) ya atendida. */
  private async repeated(tx: TenantTx, scope: InboxScope, contactId: string, key: string): Promise<{ conversationId: string; messageId: string } | null> {
    const [row] = await tx
      .select({ conversationId: messages.conversationId, messageId: messages.id })
      .from(messages)
      .innerJoin(conversations, and(eq(conversations.organizationId, messages.organizationId), eq(conversations.id, messages.conversationId)))
      .where(and(eq(conversations.contactId, contactId), visibleTo(scope), eq(messages.createdBy, scope.userId), sql`${messages.meta}->>'start_key' = ${key}`))
      .limit(1);
    return row ?? null;
  }

  private async facts(tx: TenantTx, scope: InboxScope, contactsViewAll: boolean, contactId: string, now: Date): Promise<Facts> {
    await this.contacts.visibleContactIn(tx, { viewAll: contactsViewAll }, contactId); // 404 uniforme
    const [c] = await tx.select({ id: contacts.id, name: contacts.name, consent: contacts.consent }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    const [phone] = await tx
      .select({ e164: contactPhones.e164 })
      .from(contactPhones)
      .where(and(eq(contactPhones.contactId, contactId), isNull(contactPhones.deletedAt)))
      .orderBy(desc(contactPhones.isPrimary), asc(contactPhones.id))
      .limit(1);

    const rows = await tx
      .select({
        id: channelAccounts.id,
        name: channelAccounts.name,
        provider: channelAccounts.provider,
        settings: channelAccounts.settings,
        status: channelAccounts.status,
        departmentId: channelAccounts.queueId,
        numberActive: whatsappAccounts.active,
        qrState: qrAccounts.state,
        socialStatus: socialAccounts.status,
      })
      .from(channelAccounts)
      .leftJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
      .leftJoin(qrAccounts, and(eq(qrAccounts.organizationId, channelAccounts.organizationId), eq(qrAccounts.channelAccountId, channelAccounts.id)))
      .leftJoin(socialAccounts, and(eq(socialAccounts.organizationId, channelAccounts.organizationId), eq(socialAccounts.channelAccountId, channelAccounts.id)))
      .where(isNull(channelAccounts.deletedAt))
      .orderBy(asc(channelAccounts.name), asc(channelAccounts.id));

    const history = await tx
      .select({ id: conversations.id, channelId: conversations.channelAccountId, status: conversations.status, lastInboundAt: conversations.lastInboundAt, peerId: conversations.peerId })
      .from(conversations)
      .where(eq(conversations.contactId, contactId))
      .orderBy(desc(conversations.createdAt), desc(conversations.id));
    const visible = new Set((await tx.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.contactId, contactId), visibleTo(scope)))).map((r) => r.id));

    const mine = new Set((await tx.select({ queueId: queueMembers.queueId }).from(queueMembers).where(and(eq(queueMembers.userId, scope.userId), eq(queueMembers.active, true)))).map((r) => r.queueId));
    const all = await tx.select({ id: queues.id, name: queues.name }).from(queues).where(isNull(queues.deletedAt)).orderBy(asc(queues.name));

    const connections = rows.map((r) => {
      const own = history.filter((h) => h.channelId === r.id);
      const open = own.find((h) => h.status !== 'closed') ?? null;
      const lastInboundAt = own.reduce<Date | null>((max, h) => (h.lastInboundAt && (!max || h.lastInboundAt > max) ? h.lastInboundAt : max), null);
      const network = networkOf(r.provider, r.settings);
      const accountActive = r.provider === 'meta_cloud' ? r.numberActive === true : r.provider === 'evolution' || r.provider === 'waha' ? r.qrState !== null : r.provider === 'zernio' ? r.socialStatus === 'connected' : true;
      const rule = startRule(
        { provider: r.provider, network, active: r.status === 'active' && accountActive, sessionOpen: r.qrState === 'open', departmentId: r.departmentId, anyDepartment: scope.viewAll, myDepartments: mine, lastInboundAt, open: open ? { visible: visible.has(open.id) } : null },
        now,
      );
      return {
        id: r.id,
        name: r.name,
        provider: r.provider,
        ...rule,
        conversation_id: open && visible.has(open.id) ? open.id : null,
        department_id: r.departmentId,
        lastInboundAt,
        previousPeer: own.find((h) => h.peerId !== null && !h.peerId.startsWith(NEW_SOCIAL_PEER))?.peerId ?? null,
      };
    });
    // Primero por las que se puede escribir
    connections.sort((a, b) => Number(a.blocked !== null) - Number(b.blocked !== null));

    return {
      contact: { id: c!.id, name: c!.name, phone: phone?.e164 ?? null, consent: c!.consent },
      connections,
      departments: scope.viewAll ? all : all.filter((q) => mine.has(q.id)),
    };
  }
}
