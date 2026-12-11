import { sql, type SQL } from 'drizzle-orm';
import { agentFollowUpChains } from '../../db';

/**
 * La marca de seguimiento con IA de una conversación en la lista del Inbox (ADR-87): una vista pequeña de su cadena VIGENTE. Solo datos para dibujar el chip y filtrar; el detalle
 * (pasos, quién lo activó, qué se puede hacer) vive en `GET /v1/conversations/:id/follow-up`.
 */
export interface FollowUpMark {
  status: 'active' | 'paused' | 'finished_no_reply' | 'replied' | 'cancelled';
  /** El paso que dice el chip: el que sigue si está en curso o en pausa, el que respondió si respondió, el último enviado en lo demás. */
  step: number;
  total: number;
  next_send_at: string | null;
  silence_kind: 'never_replied' | 'stopped_replying';
  replied_step: number | null;
  replied_at: string | null;
  recovered: boolean;
}

interface ChainFacts {
  status: string;
  totalSteps: number;
  lastStepSent: number;
  repliedStep: number | null;
}

/** El paso que muestra el chip (misma regla en la lista y en el filtro por paso: `stepSql`). */
export function markStep(c: ChainFacts): number {
  if (c.status === 'active' || c.status === 'paused') return Math.min(c.totalSteps, c.lastStepSent + 1);
  if (c.status === 'replied') return c.repliedStep ?? c.lastStepSent;
  return c.lastStepSent;
}

/** La misma regla de `markStep`, para filtrar en la base. */
export const stepSql: SQL = sql`CASE WHEN ${agentFollowUpChains.status} IN ('active', 'paused') THEN LEAST(${agentFollowUpChains.totalSteps}, ${agentFollowUpChains.lastStepSent} + 1) WHEN ${agentFollowUpChains.status} = 'replied' THEN coalesce(${agentFollowUpChains.repliedStep}, ${agentFollowUpChains.lastStepSent}) ELSE ${agentFollowUpChains.lastStepSent} END`;

export function markOf(c: {
  status: string;
  totalSteps: number;
  lastStepSent: number;
  repliedStep: number | null;
  nextSendAt: Date | null;
  silenceKind: string;
  repliedAt: Date | null;
  recovered: boolean;
}): FollowUpMark {
  return {
    status: c.status as FollowUpMark['status'],
    step: markStep(c),
    total: c.totalSteps,
    next_send_at: c.status === 'active' ? (c.nextSendAt?.toISOString() ?? null) : null,
    silence_kind: c.silenceKind as FollowUpMark['silence_kind'],
    replied_step: c.repliedStep,
    replied_at: c.repliedAt?.toISOString() ?? null,
    recovered: c.recovered,
  };
}
