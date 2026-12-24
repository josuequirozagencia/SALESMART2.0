import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Database } from '../../db';
import { ValidationError } from '../../errors';

const DAY = 86_400_000;
/** El periodo más largo que se puede pedir (igual que el resto de la analítica). */
export const MAX_SUMMARY_DAYS = 366;

/** Quién consulta: con `viewAll` toda la empresa; si no, solo las conversaciones que la persona atiende. */
export interface FollowUpAnalyticsScope {
  readonly userId: string;
  readonly viewAll: boolean;
}

export interface FollowUpsSummary {
  period: { from: string; to: string };
  scope: 'all' | 'own';
  /** Cadenas que EMPEZARON en el periodo (una cadena es el seguimiento de una conversación tras un silencio). */
  chains: { started: number; auto: number; manual: number; active: number; paused: number; replied: number; finished_no_reply: number; cancelled: number; recovered: number };
  /** Respondieron ÷ empezaron, en porcentaje con un decimal (0 si no hubo cadenas). */
  reply_rate: number;
  /** Mensajes de seguimiento ENVIADOS en el periodo, por paso, y cuántos clientes respondieron a ese paso (de las cadenas del periodo). */
  steps: Array<{ step: number; sent: number; replied_here: number }>;
  by_agent: Array<{ agent_id: string; agent: string; started: number; replied: number; finished_no_reply: number; steps_sent: number }>;
}

const rate = (num: number, den: number): number => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);

/**
 * «Seguimientos del periodo» de la analítica (ADR-87, Fase 6): se calcula de las cadenas (`agent_follow_up_chains`, una por silencio, con su historia) y de los pasos enviados
 * (`agent_follow_up_runs`). Solo lectura; el alcance de la persona se aplica en la consulta (conversaciones propias) y la empresa la acota la RLS.
 */
@Injectable()
export class FollowUpAnalyticsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async summary(scope: FollowUpAnalyticsScope, q: { from?: string | undefined; to?: string | undefined }, now = new Date()): Promise<FollowUpsSummary> {
    const to = q.to ? new Date(q.to) : now;
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY);
    if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > MAX_SUMMARY_DAYS * DAY) {
      throw new ValidationError([{ path: 'to', code: 'invalid_range', message: `El periodo debe ser positivo y de máximo ${MAX_SUMMARY_DAYS} días` }]);
    }
    const f = from.toISOString();
    const t = to.toISOString();
    const mine = scope.viewAll ? sql`TRUE` : sql`cv.owner_id = ${scope.userId}::uuid`;
    return this.db.withTenant(async (tx) => {
      const chains = (
        await tx.execute<{ started: number; auto: number; manual: number; active: number; paused: number; replied: number; finished_no_reply: number; cancelled: number; recovered: number }>(sql`
          SELECT count(*)::int AS started,
                 count(*) FILTER (WHERE c.origin <> 'manual')::int AS auto,
                 count(*) FILTER (WHERE c.origin = 'manual')::int AS manual,
                 count(*) FILTER (WHERE c.status = 'active')::int AS active,
                 count(*) FILTER (WHERE c.status = 'paused')::int AS paused,
                 count(*) FILTER (WHERE c.status = 'replied')::int AS replied,
                 count(*) FILTER (WHERE c.status = 'finished_no_reply')::int AS finished_no_reply,
                 count(*) FILTER (WHERE c.status = 'cancelled')::int AS cancelled,
                 count(*) FILTER (WHERE c.recovered)::int AS recovered
            FROM agent_follow_up_chains c
            JOIN conversations cv ON cv.organization_id = c.organization_id AND cv.id = c.conversation_id
           WHERE c.started_at >= ${f}::timestamptz AND c.started_at < ${t}::timestamptz AND ${mine}`)
      ).rows[0]!;
      const sent = (
        await tx.execute<{ step: number; sent: number }>(sql`
          SELECT r.step_position::int AS step, count(*)::int AS sent
            FROM agent_follow_up_runs r
            JOIN conversations cv ON cv.organization_id = r.organization_id AND cv.id = r.conversation_id
           WHERE r.status = 'sent' AND r.processed_at >= ${f}::timestamptz AND r.processed_at < ${t}::timestamptz AND ${mine}
           GROUP BY 1`)
      ).rows;
      const repliedAt = (
        await tx.execute<{ step: number; n: number }>(sql`
          SELECT c.replied_step::int AS step, count(*)::int AS n
            FROM agent_follow_up_chains c
            JOIN conversations cv ON cv.organization_id = c.organization_id AND cv.id = c.conversation_id
           WHERE c.status = 'replied' AND c.replied_step IS NOT NULL AND c.started_at >= ${f}::timestamptz AND c.started_at < ${t}::timestamptz AND ${mine}
           GROUP BY 1`)
      ).rows;
      const byAgent = (
        await tx.execute<{ agent_id: string; agent: string; started: number; replied: number; finished_no_reply: number; steps_sent: number }>(sql`
          SELECT a.id AS agent_id, a.name AS agent,
                 count(*)::int AS started,
                 count(*) FILTER (WHERE c.status = 'replied')::int AS replied,
                 count(*) FILTER (WHERE c.status = 'finished_no_reply')::int AS finished_no_reply,
                 COALESCE(sum(c.last_step_sent), 0)::int AS steps_sent
            FROM agent_follow_up_chains c
            JOIN conversations cv ON cv.organization_id = c.organization_id AND cv.id = c.conversation_id
            JOIN agents a ON a.organization_id = c.organization_id AND a.id = c.agent_id
           WHERE c.started_at >= ${f}::timestamptz AND c.started_at < ${t}::timestamptz AND ${mine}
           GROUP BY a.id, a.name
           ORDER BY count(*) DESC, a.name ASC`)
      ).rows;
      const stepOf = new Map<number, { sent: number; replied_here: number }>();
      for (const s of sent) stepOf.set(s.step, { sent: s.sent, replied_here: 0 });
      for (const r of repliedAt) stepOf.set(r.step, { sent: stepOf.get(r.step)?.sent ?? 0, replied_here: r.n });
      return {
        period: { from: f, to: t },
        scope: scope.viewAll ? ('all' as const) : ('own' as const),
        chains,
        reply_rate: rate(chains.replied, chains.started),
        steps: [...stepOf.entries()].sort((a, b) => a[0] - b[0]).map(([step, v]) => ({ step, ...v })),
        by_agent: byAgent,
      };
    });
  }
}
