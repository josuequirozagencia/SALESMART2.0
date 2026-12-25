import { and, eq, isNull, sql } from 'drizzle-orm';
import { agentChannels, agents, aiConversationState, aiWallets, queueMembers, type TenantTx } from '../../db';

/**
 * ADR-101: un agente de IA puede integrar un departamento. Su «asiento» es un usuario con SU MISMO id (deshabilitado y sin membresía), así que `owner_id`, `queue_members` y el reparto lo tratan
 * como a cualquiera. Aquí viven las reglas de negocio puras sobre tablas de la empresa: no importa otros módulos (lo usan el reparto, los tiempos de respuesta y el agente en vivo).
 */

/** Un lead solo va a la IA si su último mensaje es reciente: el agente no contesta mensajes de más de una hora y el chat quedaría sin atender. */
export const SEAT_FRESH_MS = 50 * 60_000;

export async function isAgentSeat(tx: TenantTx, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const [r] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, userId)).limit(1);
  return r !== undefined;
}

/** El responsable, si es una persona: `null` cuando no hay nadie o lo lleva un agente de IA. */
export async function humanOwner(tx: TenantTx, userId: string | null): Promise<string | null> {
  return userId !== null && !(await isAgentSeat(tx, userId)) ? userId : null;
}

/** Los agentes vigentes de la empresa (los únicos que se pueden poner en un departamento). */
export function liveAgents(tx: TenantTx): Promise<Array<{ id: string; name: string; active: boolean }>> {
  return tx.select({ id: agents.id, name: agents.name, active: agents.active }).from(agents).where(isNull(agents.deletedAt)).orderBy(agents.createdAt, agents.id);
}

export interface SeatConversation {
  readonly id: string;
  readonly channelId: string;
  readonly lastInboundAt: Date | null;
}

/**
 * Qué agentes pueden recibir ESTA conversación ahora (además hay que ser integrante activo del departamento, que lo mira el reparto): encendido, vinculado a la conexión, sin haber soltado ya
 * ese chat, con créditos, con un mensaje reciente del cliente y, si respeta el horario, con el departamento abierto.
 */
export async function eligibleSeats(tx: TenantTx, conv: SeatConversation, opts: { now: Date; open: () => Promise<boolean> }): Promise<Set<string>> {
  if (!conv.lastInboundAt || opts.now.getTime() - conv.lastInboundAt.getTime() > SEAT_FRESH_MS) return new Set();
  const [wallet] = await tx.select({ balance: aiWallets.balanceCache }).from(aiWallets).limit(1);
  if (wallet && wallet.balance <= 0) return new Set();
  const rows = await tx
    .select({ id: agents.id, alwaysOn: agents.alwaysOn })
    .from(agents)
    .innerJoin(agentChannels, and(eq(agentChannels.agentId, agents.id), eq(agentChannels.channelId, conv.channelId)))
    .where(
      and(
        eq(agents.active, true),
        isNull(agents.deletedAt),
        sql`NOT EXISTS (SELECT 1 FROM ${aiConversationState} s WHERE s.conversation_id = ${conv.id} AND s.status <> 'active')`,
      ),
    );
  if (rows.length === 0) return new Set();
  const open = rows.some((r) => !r.alwaysOn) ? await opts.open() : true;
  return new Set(rows.filter((r) => r.alwaysOn || open).map((r) => r.id));
}

/** ¿El departamento tiene algún agente de IA como integrante activo? En ese caso el agente deja a cada persona sus chats y contesta solo los suyos (y los que no tienen a nadie). */
export async function queueHasSeat(tx: TenantTx, queueId: string | null): Promise<boolean> {
  if (!queueId) return false;
  const [r] = await tx
    .select({ id: agents.id })
    .from(queueMembers)
    .innerJoin(agents, and(eq(agents.id, queueMembers.userId), isNull(agents.deletedAt)))
    .where(and(eq(queueMembers.queueId, queueId), eq(queueMembers.active, true)))
    .limit(1);
  return r !== undefined;
}
