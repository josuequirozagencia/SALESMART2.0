import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { Database } from '../../db';
import { OrgDirectoryService } from '../organizations';
import type { AnalyticsScope, Period } from './analytics.service';

export interface AiTeamSummary {
  period: { from: string; to: string };
  scope: 'all' | 'own';
  currency: string;
  /** Conversaciones en las que el cliente escribió en el periodo, según quién le escribió en ese periodo. */
  conversations: { total: number; only_ai: number; only_team: number; both: number; unanswered: number };
  messages: { ai: number; team: number; automatic: number };
  /** Desde el primer mensaje del cliente sin contestar hasta la respuesta, en tiempo de reloj (incluye noches y fines de semana). */
  response: { ai: { count: number; median_seconds: number }; team: { count: number; median_seconds: number } };
  /** Veces que la IA pasó una conversación a una persona (por motivo) y veces que una persona le quitó la conversación. */
  handoffs: { total: number; reasons: Array<{ reason: string; count: number }>; taken_by_team: number };
  appointments: { ai: number; team: number; other: number };
  /** Ventas vigentes del periodo según si la IA le había escrito antes a ese cliente. Es participación, no atribución. */
  sales: { with_ai: { count: number; revenue: string }; without_ai: { count: number; revenue: string } };
  /** Créditos que gastó la IA atendiendo (respuestas, sugerencias y seguimientos). Nulo para quien no puede ver los créditos. */
  credits: number | null;
}

const num = (v: unknown): number => Number(v ?? 0);

/**
 * «La IA y tu equipo» (ADR-97): compara lo que hizo el agente de IA con lo que hicieron las personas en un periodo. Solo LEE lo que ya existe (mensajes, auditoría, citas, ventas y libro de créditos);
 * el alcance de la persona se aplica en cada consulta (el asesor: sus conversaciones, citas y ventas) y la RLS acota la empresa. Las notas, los avisos del sistema y lo que no llegó a salir no cuentan.
 */
@Injectable()
export class AiTeamService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
  ) {}

  async summary(scope: AnalyticsScope, p: Period, seesCredits: boolean): Promise<AiTeamSummary> {
    const currency = await this.directory.currency();
    const from = p.from.toISOString();
    const to = p.to.toISOString();
    const own = (column: SQL): SQL => (scope.viewAll ? sql`TRUE` : sql`${column} = ${scope.userId}::uuid`);
    // Los mensajes del periodo que cuentan para comparar. `grp` = cuántas respuestas salieron hasta ahí: lo que el cliente escribió con grp = k lo contesta la respuesta con grp = k + 1
    const talk = sql`
      SELECT m.conversation_id, m.sent_at, m.direction, m.sender_type,
             count(*) FILTER (WHERE m.direction = 'out') OVER (PARTITION BY m.conversation_id ORDER BY m.sent_at, m.id ROWS UNBOUNDED PRECEDING) AS grp
        FROM messages m
        JOIN conversations cv ON cv.organization_id = m.organization_id AND cv.id = m.conversation_id
       WHERE m.sent_at >= ${from}::timestamptz AND m.sent_at < ${to}::timestamptz AND m.sender_type IN ('contact', 'human', 'ai') AND m.kind <> 'note' AND m.status <> 'failed'
         AND cv.deleted_at IS NULL AND ${own(sql`cv.owner_id`)}`;

    return this.db.withTenant(async (tx) => {
      // Una sola pasada: cada fila de `g` es una espera (lo que escribió el cliente) con la respuesta que la cerró, o una de las dos cosas sola
      const [talked] = (
        await tx.execute<{ conv: Record<'total' | 'only_ai' | 'only_team' | 'both' | 'unanswered' | 'ai' | 'team', number>; times: Array<{ who: 'ai' | 'human'; n: number; p50: number }> | null }>(sql`
          WITH t AS (${talk}),
          g AS MATERIALIZED (
            SELECT conversation_id,
                   min(sent_at) FILTER (WHERE direction = 'in') AS asked,
                   min(sent_at) FILTER (WHERE direction = 'out') AS answered,
                   max(sender_type) FILTER (WHERE direction = 'out') AS who
              FROM t GROUP BY conversation_id, CASE WHEN direction = 'out' THEN grp - 1 ELSE grp END),
          c AS (SELECT conversation_id, bool_or(asked IS NOT NULL) AS asked, count(*) FILTER (WHERE who = 'ai')::int AS ai, count(*) FILTER (WHERE who = 'human')::int AS team FROM g GROUP BY conversation_id),
          x AS (SELECT who, count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(EXTRACT(EPOCH FROM (answered - asked)), 0)) AS p50 FROM g WHERE asked IS NOT NULL AND answered IS NOT NULL GROUP BY who)
          SELECT (SELECT row_to_json(y) FROM (
                    SELECT count(*) FILTER (WHERE asked)::int AS total,
                           count(*) FILTER (WHERE asked AND ai > 0 AND team = 0)::int AS only_ai,
                           count(*) FILTER (WHERE asked AND ai = 0 AND team > 0)::int AS only_team,
                           count(*) FILTER (WHERE asked AND ai > 0 AND team > 0)::int AS both,
                           count(*) FILTER (WHERE asked AND ai = 0 AND team = 0)::int AS unanswered,
                           COALESCE(sum(ai), 0)::int AS ai, COALESCE(sum(team), 0)::int AS team
                      FROM c) y) AS conv,
                 (SELECT json_agg(x) FROM x) AS times`)
      ).rows;
      const conv = talked?.conv;
      const [auto] = (
        await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM messages m JOIN conversations cv ON cv.organization_id = m.organization_id AND cv.id = m.conversation_id
           WHERE m.sent_at >= ${from}::timestamptz AND m.sent_at < ${to}::timestamptz AND m.sender_type IN ('automation', 'campaign') AND m.kind <> 'note' AND m.status <> 'failed'
             AND cv.deleted_at IS NULL AND ${own(sql`cv.owner_id`)}`)
      ).rows;
      // El historial de la IA en cada conversación está en la auditoría (campo `ai_agent`): el estado actual solo diría lo último
      const changes = (
        await tx.execute<{ status: string; reason: string | null; n: number }>(sql`
          SELECT a.new_value->>'status' AS status, a.new_value->>'reason' AS reason, count(*)::int AS n
            FROM audit_logs a
            JOIN conversations cv ON cv.organization_id = a.organization_id AND cv.id = a.entity_id
           WHERE a.entity_type = 'conversation' AND a.field = 'ai_agent' AND a.at >= ${from}::timestamptz AND a.at < ${to}::timestamptz AND cv.deleted_at IS NULL AND ${own(sql`cv.owner_id`)}
           GROUP BY 1, 2`)
      ).rows;
      const appts = (
        await tx.execute<{ via: string; n: number }>(sql`
          SELECT a.created_via AS via, count(*)::int AS n FROM appointments a
           WHERE a.created_at >= ${from}::timestamptz AND a.created_at < ${to}::timestamptz AND a.status <> 'cancelled' AND ${own(sql`a.owner_id`)}
           GROUP BY 1`)
      ).rows;
      const sold = (
        await tx.execute<{ with_ai: boolean; n: number; revenue: string }>(sql`
          SELECT x.with_ai, count(*)::int AS n, sum(x.amount)::text AS revenue FROM (
            SELECT s.amount, EXISTS (
                     SELECT 1 FROM conversations c2 JOIN messages m ON m.organization_id = c2.organization_id AND m.conversation_id = c2.id
                      WHERE c2.organization_id = s.organization_id AND c2.contact_id = s.contact_id AND m.sender_type = 'ai' AND m.status <> 'failed' AND m.sent_at <= s.created_at) AS with_ai
              FROM sales s
             WHERE s.status = 'active' AND s.created_at >= ${from}::timestamptz AND s.created_at < ${to}::timestamptz AND ${own(sql`s.seller_id`)}
          ) x GROUP BY x.with_ai`)
      ).rows;
      const [spent] = seesCredits
        ? (await tx.execute<{ n: string }>(sql`SELECT COALESCE(sum(-credits), 0)::text AS n FROM ai_ledger WHERE kind IN ('use', 'suggest', 'follow_up', 'summary') AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`)).rows
        : [undefined];

      const time = (who: 'ai' | 'human') => {
        const r = talked?.times?.find((x) => x.who === who);
        return { count: r?.n ?? 0, median_seconds: Math.round(num(r?.p50)) };
      };
      const reasons = changes.filter((c) => c.status === 'handed_off').map((c) => ({ reason: c.reason ?? 'manual', count: c.n })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
      const via = (k: string): number => appts.find((a) => a.via === k)?.n ?? 0;
      const sale = (withAi: boolean) => {
        const r = sold.find((x) => x.with_ai === withAi);
        return { count: r?.n ?? 0, revenue: num(r?.revenue).toFixed(2) };
      };
      return {
        period: { from, to },
        scope: scope.viewAll ? ('all' as const) : ('own' as const),
        currency,
        conversations: { total: conv?.total ?? 0, only_ai: conv?.only_ai ?? 0, only_team: conv?.only_team ?? 0, both: conv?.both ?? 0, unanswered: conv?.unanswered ?? 0 },
        messages: { ai: conv?.ai ?? 0, team: conv?.team ?? 0, automatic: auto?.n ?? 0 },
        response: { ai: time('ai'), team: time('human') },
        handoffs: {
          total: reasons.reduce((a, r) => a + r.count, 0),
          reasons,
          taken_by_team: changes.filter((c) => c.status === 'paused' && (c.reason === 'human_message' || c.reason === 'human_took' || c.reason === 'manual')).reduce((a, c) => a + c.n, 0),
        },
        appointments: { ai: via('ai'), team: via('manual'), other: via('automation') + via('form') },
        sales: { with_ai: sale(true), without_ai: sale(false) },
        credits: spent ? num(spent.n) : null,
      };
    });
  }
}
