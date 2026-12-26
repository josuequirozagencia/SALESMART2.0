import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentChannels, agents, aiConversationState, aiWallets, queueMembers, type TenantTx } from '../../db';
import { writeAudit } from '../audit';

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

/** Cómo se muestra un agente entre las personas; es también el nombre de su «usuario» (`users.full_name` admite hasta 100 caracteres). El «(IA)» deja claro que es un agente. */
export const seatName = (name: string): string => `${name.trim().slice(0, 95)} (IA)`;

/** De esos responsables, cuáles son agentes de IA (para marcarlos en la bandeja). */
export async function agentIdsAmong(tx: TenantTx, ids: ReadonlyArray<string | null>): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((i): i is string => i !== null))];
  if (wanted.length === 0) return new Set();
  const rows = await tx.select({ id: agents.id }).from(agents).where(inArray(agents.id, wanted));
  return new Set(rows.map((r) => r.id));
}

/** Por qué un agente no puede recibir ahora una conversación que alguien le quiere transferir (`null` = puede). */
export type SeatProblem = 'inactive' | 'no_connection' | 'not_member' | 'no_credits';

export const SEAT_PROBLEM_TEXT: Readonly<Record<SeatProblem, string>> = {
  inactive: 'El agente está apagado',
  no_connection: 'El agente no atiende la conexión de esta conversación',
  not_member: 'El agente no está en el departamento de esta conversación',
  no_credits: 'No hay créditos de IA',
};

/**
 * Los agentes que tienen que ver con esta conversación (atienden su conexión o integran su departamento) y si pueden recibirla. Exige lo mismo que la mantiene en sus manos (si no,
 * `AgentSeatReleaseService` se la quitaría enseguida): encendido, vinculado a la conexión, integrante activo del departamento y con créditos.
 */
export async function transferableSeats(tx: TenantTx, conv: { channelId: string; queueId: string | null }): Promise<Array<{ id: string; name: string; inQueue: boolean; problem: SeatProblem | null }>> {
  const all = await liveAgents(tx);
  if (all.length === 0) return [];
  const linked = new Set((await tx.select({ id: agentChannels.agentId }).from(agentChannels).where(eq(agentChannels.channelId, conv.channelId))).map((r) => r.id));
  const members = new Set(conv.queueId ? (await tx.select({ id: queueMembers.userId }).from(queueMembers).where(and(eq(queueMembers.queueId, conv.queueId), eq(queueMembers.active, true)))).map((r) => r.id) : []);
  const [wallet] = await tx.select({ balance: aiWallets.balanceCache }).from(aiWallets).limit(1);
  const broke = wallet !== undefined && wallet.balance <= 0;
  return all
    .filter((a) => linked.has(a.id) || members.has(a.id))
    .map((a) => ({ id: a.id, name: seatName(a.name), inQueue: members.has(a.id), problem: !a.active ? 'inactive' : !linked.has(a.id) ? 'no_connection' : !members.has(a.id) ? 'not_member' : broke ? 'no_credits' : null }));
}

/** Guarda el estado del agente en una conversación que cambia de manos (la crea si el agente aún no había intervenido), con su auditoría. La nota la escribe quien hace el traspaso. */
async function saveState(tx: TenantTx, conversationId: string, agentId: string, patch: Partial<typeof aiConversationState.$inferInsert> & { status: 'active' | 'paused'; reason: 'human_took' | null }, now: Date): Promise<void> {
  const [cur] = await tx.select({ status: aiConversationState.status, reason: aiConversationState.reason, version: aiConversationState.version }).from(aiConversationState).where(eq(aiConversationState.conversationId, conversationId)).for('update').limit(1);
  const values = { ...patch, agentId, emptyReplies: 0, lastOutcome: null, processingStartedAt: null, updatedAt: now };
  if (cur) await tx.update(aiConversationState).set({ ...values, version: cur.version + 1 }).where(eq(aiConversationState.conversationId, conversationId));
  else await tx.insert(aiConversationState).values({ ...values, conversationId, createdAt: now });
  await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_agent', oldValue: cur ? { status: cur.status, reason: cur.reason } : null, newValue: { status: patch.status, reason: patch.reason }, source: 'manual' });
}

/** Una persona le quita el chat al agente: queda pausado ahí (nadie más que una persona lo reanuda) y lo que estuviera pensando se descarta. */
export async function stopSeat(tx: TenantTx, conversationId: string, agentId: string, now: Date): Promise<void> {
  await saveState(tx, conversationId, agentId, { status: 'paused', reason: 'human_took' }, now);
}

/** Una persona le transfiere el chat al agente: queda activo y contesta lo que el cliente dejó sin respuesta (y lo que escriba después). */
export async function startSeat(tx: TenantTx, conversationId: string, agentId: string, handledUntil: Date | null, now: Date): Promise<void> {
  await saveState(tx, conversationId, agentId, { status: 'active', reason: null, resumedAt: now, handledUntil, turns: 0, unsupportedStreak: 0, attempts: 0, nextAttemptAt: now }, now);
}
