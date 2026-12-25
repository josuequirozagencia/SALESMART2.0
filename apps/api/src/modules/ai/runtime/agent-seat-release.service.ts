import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { agents, contacts, conversations, Database, messages, type TenantTx } from '../../../db';
import { isAgentSeat } from '../../agent-seats';
import { writeAudit } from '../../audit';
import { ContactsService } from '../../contacts';
import { OpportunitiesService } from '../../opportunities';
import type { OrgDirectory } from '../../organizations';
import { AssignmentService } from '../../queues';
import { RealtimeService } from '../../realtime';

export const SEAT_RELEASE_BATCH = 50;

/**
 * ADR-101: un chat que llevaba el agente de IA pasa a una persona. Ocurre cuando el agente lo entrega (lo pide el cliente, no sabe responder, hay que cerrar la venta), cuando alguien escribe o
 * lo pausa, o cuando el agente deja de poder atender (apagado, sin esa conexión, fuera del departamento). El lead se mueve entero (contacto y oportunidades abiertas) y se reparte entre
 * PERSONAS con las reglas de siempre, así que cuenta en la parte de quien lo recibe. Sin nadie disponible queda «sin asignar».
 */
@Injectable()
export class AgentSeatReleaseService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AssignmentService) private readonly assignment: AssignmentService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
  ) {}

  /** Suelta lo que el agente ya no puede atender o donde ya escribió una persona (haya contestado el agente antes o no). Quien escribió se queda con el chat. */
  async releaseDue(now: Date, dir: OrgDirectory): Promise<number> {
    return this.db.withTenant(async (tx) => {
      // Lo que escribió una persona después de la asignación (o de que alguien reanudara al agente)
      const humanSince = sql`messages h WHERE h.conversation_id = c.id AND h.organization_id = c.organization_id AND h.direction = 'out' AND h.sender_type = 'human' AND h.status <> 'internal'
        AND h.sent_at > GREATEST(c.assigned_at, COALESCE(s.resumed_at, '-infinity'::timestamptz))`;
      const res = await tx.execute(sql`
        SELECT c.id, (SELECT h.created_by FROM ${humanSince} AND h.created_by IS NOT NULL ORDER BY h.sent_at DESC LIMIT 1) AS writer
          FROM conversations c
          JOIN agents a ON a.id = c.owner_id AND a.organization_id = c.organization_id
          LEFT JOIN ai_conversation_state s ON s.conversation_id = c.id AND s.organization_id = c.organization_id
         WHERE c.status <> 'closed' AND c.deleted_at IS NULL
           AND ((s.status IS NOT NULL AND s.status <> 'active') OR NOT a.active OR a.deleted_at IS NOT NULL
                OR EXISTS (SELECT 1 FROM ${humanSince})
                OR NOT EXISTS (SELECT 1 FROM agent_channels ac WHERE ac.organization_id = c.organization_id AND ac.agent_id = a.id AND ac.channel_id = c.channel_account_id)
                OR NOT EXISTS (SELECT 1 FROM queue_members qm WHERE qm.organization_id = c.organization_id AND qm.queue_id = c.queue_id AND qm.user_id = a.id AND qm.active))
         LIMIT ${SEAT_RELEASE_BATCH}
         FOR UPDATE OF c SKIP LOCKED`);
      let released = 0;
      for (const r of res.rows as Array<{ id: string; writer: string | null }>) {
        if (await this.release(tx, r.id, now, dir, r.writer)) released += 1;
      }
      return released;
    });
  }

  /** Pasa UN chat del agente a una persona: a `preferred` si puede recibirlo; si no, al reparto del departamento (o del de traspaso del agente). `false` si no lo llevaba un agente. */
  async release(tx: TenantTx, conversationId: string, now: Date, dir: OrgDirectory, preferred: string | null = null): Promise<boolean> {
    const [c] = await tx.select().from(conversations).where(eq(conversations.id, conversationId)).for('update').limit(1);
    if (!c || c.status === 'closed' || !c.ownerId || !(await isAgentSeat(tx, c.ownerId))) return false;
    const seat = c.ownerId;
    const [agent] = await tx.select({ name: agents.name, transferQueueId: agents.transferQueueId }).from(agents).where(eq(agents.id, seat)).limit(1);
    const queueId = agent?.transferQueueId ?? c.queueId;
    const direct = preferred !== null && dir.assignable.has(preferred) ? preferred : null;
    await tx
      .update(conversations)
      .set({ queueId, ownerId: direct, assignedAt: direct ? now : null, assignmentSource: direct ? 'manual' : c.assignmentSource, status: direct ? 'working' : 'unassigned', rotations: 0, triedOwners: [], updatedAt: now })
      .where(eq(conversations.id, c.id));
    await writeAudit(tx, { entityType: 'conversation', entityId: c.id, field: 'owner_id', oldValue: seat, newValue: direct, source: 'ai' });
    const owner = direct ?? (await this.assignment.assignConversation(tx, c.id, { now, timeZone: dir.timeZone, assignable: dir.assignable }, { humansOnly: true })).ownerId;

    // El lead se mueve con la conversación; sin nadie, se le quita al agente para que quien lo tome pueda ver el contacto
    const [contact] = await tx.select({ ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, c.contactId), isNull(contacts.deletedAt))).limit(1);
    if (contact?.ownerId === seat) {
      if (owner) await this.contacts.reassignOwner(tx, c.contactId, owner, 'automation');
      else await this.contacts.releaseOwner(tx, c.contactId, seat);
    }
    await this.opportunities.reassignOpenOwner(tx, c.contactId, seat, owner, 'automation');
    const who = owner ? (dir.names?.get(owner) ?? 'una persona') : 'nadie todavía (queda sin asignar)';
    await tx.insert(messages).values({ conversationId: c.id, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: `La conversación pasó del agente ${agent?.name ?? 'de IA'} a ${who}.`.slice(0, 2000), status: 'internal', sentAt: now });
    this.realtime.touchHere(c.id, {});
    return true;
  }
}
