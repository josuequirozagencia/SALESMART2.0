import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentFollowUpChains, conversations } from './schema';
import type { TenantTx } from './types';

/** El seguimiento de la IA que dicen la tarjeta del tablero y la tabla de Contactos (ADR-87): el paso es el que sigue si está vivo, o en el que respondió; `total`, los pasos de la cadena. */
export interface FollowUpSummary {
  status: string;
  step: number;
  total: number;
}

/**
 * La cadena vigente de las conversaciones ABIERTAS de cada contacto: la que está en curso o en pausa si la hay; si no, la más reciente. Lee la tabla directamente (no el módulo de la bandeja) para que
 * contactos y oportunidades puedan usarlo sin cerrar un ciclo de módulos. Lo que no tiene seguimiento no sale en el mapa.
 */
export async function followUpSummaries(tx: TenantTx, contactIds: readonly string[]): Promise<Map<string, FollowUpSummary>> {
  const out = new Map<string, FollowUpSummary>();
  if (contactIds.length === 0) return out;
  const rows = await tx
    .select({ contactId: agentFollowUpChains.contactId, status: agentFollowUpChains.status, total: agentFollowUpChains.totalSteps, sent: agentFollowUpChains.lastStepSent, repliedStep: agentFollowUpChains.repliedStep })
    .from(agentFollowUpChains)
    .innerJoin(conversations, and(eq(conversations.organizationId, agentFollowUpChains.organizationId), eq(conversations.id, agentFollowUpChains.conversationId)))
    .where(and(inArray(agentFollowUpChains.contactId, [...contactIds]), eq(agentFollowUpChains.isCurrent, true), sql`${conversations.status} <> 'closed'`, isNull(conversations.deletedAt)))
    .orderBy(desc(agentFollowUpChains.startedAt));
  const live = (s: string): boolean => s === 'active' || s === 'paused';
  for (const r of rows) {
    const had = out.get(r.contactId);
    if (had && (live(had.status) || !live(r.status))) continue; // ya hay una en curso, o esta no mejora lo que hay
    const step = live(r.status) ? Math.min(r.total, r.sent + 1) : r.status === 'replied' ? (r.repliedStep ?? r.sent) : r.sent;
    out.set(r.contactId, { status: r.status, step, total: r.total });
  }
  return out;
}
