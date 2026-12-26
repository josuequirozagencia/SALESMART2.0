import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import { analyticsExports, analyticsSettings, Database, type TenantTx } from '../../db';
import { ForbiddenError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { csvFile } from '../contacts';
import { seatName } from '../agent-seats';
import { OrgDirectoryService, OrgMembersService, pendingPerson } from '../organizations';
import { MAX_RANGE_DAYS, MAX_REPORT_ROWS, type WinningMode, type ExportDto, type ExportsQuery, type RangeQuery, type ReportName, type SettingsDto } from './analytics.dto';

/** Quién consulta: con `analytics.view_all` ve a toda la empresa; sin él, solo lo suyo (lo que es de la persona como responsable o vendedora). */
export interface AnalyticsScope {
  readonly userId: string;
  readonly viewAll: boolean;
  /** Tiene el permiso `analytics.export` (para el asesor, además, el administrador no debe haberlo desactivado). */
  readonly canExport: boolean;
  /** Tiene `analytics.manage`: ve el registro de descargas y decide si el asesor puede descargar. */
  readonly canManage: boolean;
}

/** Lo que la interfaz necesita para mostrar el botón de descarga, la pestaña «Descargas» y el interruptor. */
export interface AnalyticsAccess {
  export: boolean;
  manage: boolean;
}

export interface ExportRecord {
  id: string;
  by: { id: string; name: string } | null;
  report: ReportName;
  from: string;
  to: string;
  rows: number;
  scope: 'all' | 'own';
  at: string;
}

export interface Period {
  from: Date;
  to: Date;
}
export interface SummaryView {
  period: { from: string; to: string };
  timezone: string;
  currency: string;
  /** El alcance con que se calculó: `all` (toda la empresa) o `own` (solo lo de la persona). */
  scope: 'all' | 'own';
  leads: number;
  appointments: { total: number; scheduled: number; completed: number; cancelled: number };
  sales: { count: number; cancelled: number; revenue: string; paid: string; balance: string };
  funnel: Array<{ pipeline_id: string; pipeline: string; stage_id: string; stage: string; kind: 'open' | 'won' | 'lost'; count: number; amount: string }>;
  response: { count: number; avg_seconds: number; median_seconds: number };
  /** Por día (en la zona de la empresa): leads nuevos e ingresos de las ventas vigentes. */
  series: Array<{ day: string; leads: number; sales: number; revenue: string }>;
}

export interface ReportColumn {
  key: string;
  label: string;
  /** `duration`: segundos enteros; la pantalla los muestra en horas, minutos y segundos. */
  type: 'text' | 'number' | 'money' | 'date' | 'person' | 'status' | 'duration';
}
export interface ReportView {
  report: ReportName;
  title: string;
  period: { from: string; to: string };
  timezone: string;
  currency: string;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  /** Totales de las columnas numéricas o de dinero (texto con 2 decimales), cuando tienen sentido. */
  totals: Record<string, string | number> | null;
  /** Aclaración que se muestra bajo la tabla (no va en el CSV). */
  note?: string;
  /** Había más filas que el máximo: el resultado está recortado. */
  truncated: boolean;
}

const DAY = 24 * 60 * 60_000;
/** Origen del contacto en el reporte de ventas (`contacts.channel`): lo creado a mano se distingue de los canales digitales (ADR-85). */
const CHANNEL_LABEL: Readonly<Record<string, string>> = { facebook: 'Facebook', instagram: 'Instagram', whatsapp: 'WhatsApp', manual: 'Manual', other: 'Otro' };
const FOLLOW_UP_STATUS_LABEL: Readonly<Record<string, string>> = { active: 'En curso', paused: 'En pausa', finished_no_reply: 'Terminó sin respuesta', replied: 'Respondió', cancelled: 'Cancelado' };
const num = (v: unknown): number => Number(v ?? 0);
const money = (v: unknown): string => Number(v ?? 0).toFixed(2);
const own = (scope: AnalyticsScope, column: SQL): SQL => (scope.viewAll ? sql`TRUE` : sql`${column} = ${scope.userId}`);

/**
 * Tablero y analítica (M6.5, ADR-51): sólo LEE y agrega lo que ya existe (contactos, citas, ventas, oportunidades, cronómetros de respuesta); no guarda nada. El alcance por persona se
 * aplica AQUÍ en cada consulta (el asesor solo ve lo suyo) y la RLS impide ver otra empresa. Los días se agrupan en la zona horaria de la empresa. Las consultas son parametrizadas.
 * Un reporte sirve igual en pantalla y en CSV: se arma una sola vez y se exporta tal cual.
 */
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
  ) {}

  /** El periodo pedido o los últimos 30 días; `to` exclusivo; positivo y de un año como máximo. */
  period(q: RangeQuery, now = new Date()): Period {
    const to = q.to ? new Date(q.to) : now;
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY);
    if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY) {
      throw new ValidationError([{ path: 'to', code: 'invalid_range', message: `El periodo debe ser positivo y de máximo ${MAX_RANGE_DAYS} días` }]);
    }
    return { from, to };
  }

  // ------------------------------------------------------------------ tablero

  async summary(scope: AnalyticsScope, q: RangeQuery): Promise<SummaryView> {
    const p = this.period(q);
    const [dir, currency] = [await this.directory.current(), await this.directory.currency()];
    const tz = dir.timeZone;
    return this.db.withTenant(async (tx) => {
      const rows = <R,>(r: { rows: R[] }): R[] => r.rows;
      const [leads] = rows(await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM contacts c WHERE c.deleted_at IS NULL AND c.created_at >= ${p.from.toISOString()}::timestamptz AND c.created_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`c.owner_id`)}`));
      const appts = rows(await tx.execute<{ status: string; n: number }>(sql`SELECT a.status, count(*)::int AS n FROM appointments a WHERE a.starts_at >= ${p.from.toISOString()}::timestamptz AND a.starts_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`a.owner_id`)} GROUP BY a.status`));
      const [sales] = rows(await tx.execute<{ active: number; cancelled: number; revenue: string; paid: string }>(sql`
        SELECT count(*) FILTER (WHERE s.status = 'active')::int AS active,
               count(*) FILTER (WHERE s.status = 'cancelled')::int AS cancelled,
               COALESCE(sum(s.amount) FILTER (WHERE s.status = 'active'), 0)::text AS revenue,
               COALESCE(sum(pay.paid) FILTER (WHERE s.status = 'active'), 0)::text AS paid
          FROM sales s
          LEFT JOIN LATERAL (SELECT COALESCE(SUM(CASE WHEN x.kind = 'payment' THEN x.amount ELSE -x.amount END), 0) AS paid FROM sale_payments x WHERE x.organization_id = s.organization_id AND x.sale_id = s.id) pay ON TRUE
         WHERE s.created_at >= ${p.from.toISOString()}::timestamptz AND s.created_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`s.seller_id`)}`));
      const funnel = await this.funnelRows(tx, scope, p);
      const [resp] = rows(await tx.execute<{ n: number; avg: string; p50: string }>(sql`
        SELECT count(*)::int AS n, COALESCE(avg(t.response_seconds), 0)::text AS avg, COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY t.response_seconds), 0)::text AS p50
          FROM response_timers t
         WHERE t.kind = 'first' AND t.stop_reason = 'human_reply' AND t.stopped_at >= ${p.from.toISOString()}::timestamptz AND t.stopped_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`t.owner_id`)}`));
      const leadDays = rows(await tx.execute<{ day: string; n: number }>(sql`SELECT to_char(date_trunc('day', c.created_at AT TIME ZONE ${tz}), 'YYYY-MM-DD') AS day, count(*)::int AS n FROM contacts c WHERE c.deleted_at IS NULL AND c.created_at >= ${p.from.toISOString()}::timestamptz AND c.created_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`c.owner_id`)} GROUP BY 1`));
      const saleDays = rows(await tx.execute<{ day: string; n: number; revenue: string }>(sql`SELECT to_char(date_trunc('day', s.created_at AT TIME ZONE ${tz}), 'YYYY-MM-DD') AS day, count(*)::int AS n, sum(s.amount)::text AS revenue FROM sales s WHERE s.status = 'active' AND s.created_at >= ${p.from.toISOString()}::timestamptz AND s.created_at < ${p.to.toISOString()}::timestamptz AND ${own(scope, sql`s.seller_id`)} GROUP BY 1`));

      const byStatus = new Map(appts.map((a) => [a.status, a.n]));
      const revenue = num(sales?.revenue);
      const paid = num(sales?.paid);
      const days = new Map<string, { leads: number; sales: number; revenue: number }>();
      for (const d of leadDays) days.set(d.day, { leads: d.n, sales: 0, revenue: 0 });
      for (const d of saleDays) days.set(d.day, { ...(days.get(d.day) ?? { leads: 0 }), sales: d.n, revenue: num(d.revenue) });
      return {
        period: { from: p.from.toISOString(), to: p.to.toISOString() },
        timezone: tz,
        currency,
        scope: scope.viewAll ? 'all' : 'own',
        leads: leads?.n ?? 0,
        appointments: { total: [...byStatus.values()].reduce((a, b) => a + b, 0), scheduled: byStatus.get('scheduled') ?? 0, completed: byStatus.get('completed') ?? 0, cancelled: byStatus.get('cancelled') ?? 0 },
        sales: { count: sales?.active ?? 0, cancelled: sales?.cancelled ?? 0, revenue: money(revenue), paid: money(paid), balance: money(Math.max(revenue - paid, 0)) },
        funnel: funnel.map((f) => ({ pipeline_id: f.pipeline_id, pipeline: f.pipeline, stage_id: f.stage_id, stage: f.stage, kind: f.kind, count: f.n, amount: money(f.amount) })),
        response: { count: resp?.n ?? 0, avg_seconds: Math.round(num(resp?.avg)), median_seconds: Math.round(num(resp?.p50)) },
        series: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, leads: v.leads, sales: v.sales, revenue: money(v.revenue) })),
      };
    });
  }

  /** Oportunidades por etapa: las abiertas, las que hay AHORA; las ganadas y perdidas, las que se cerraron dentro del periodo. */
  private async funnelRows(tx: TenantTx, scope: AnalyticsScope, p: Period) {
    const res = await tx.execute<{ pipeline_id: string; pipeline: string; stage_id: string; stage: string; kind: 'open' | 'won' | 'lost'; n: number; amount: string }>(sql`
      SELECT pl.id AS pipeline_id, pl.name AS pipeline, st.id AS stage_id, st.name AS stage, st.kind, count(o.id)::int AS n, COALESCE(sum(o.amount), 0)::text AS amount
        FROM pipeline_stages st
        JOIN pipelines pl ON pl.organization_id = st.organization_id AND pl.id = st.pipeline_id AND pl.deleted_at IS NULL
        LEFT JOIN opportunities o ON o.organization_id = st.organization_id AND o.stage_id = st.id AND o.deleted_at IS NULL
             AND (st.kind = 'open' OR (o.closed_at >= ${p.from.toISOString()}::timestamptz AND o.closed_at < ${p.to.toISOString()}::timestamptz))
             AND ${own(scope, sql`o.owner_id`)}
       WHERE st.deleted_at IS NULL
       GROUP BY pl.id, pl.name, pl.position, st.id, st.name, st.kind, st.position
       ORDER BY pl.position, st.position`);
    return res.rows;
  }

  // ------------------------------------------------------------------ reportes

  async report(scope: AnalyticsScope, name: ReportName, q: RangeQuery): Promise<ReportView> {
    const p = this.period(q);
    const [dir, currency] = [await this.directory.current(), await this.directory.currency()];
    const view = await this.db.withTenant((tx) => this.build(tx, scope, name, p, dir.timeZone, currency, q.mode ?? 'cohort'));
    return this.members.hydrate(view);
  }

  /** CSV del mismo reporte que se ve en pantalla (BOM, anti-fórmulas). Se lee y se AUDITA en una sola transacción: no hay descarga sin rastro. */
  async export(scope: AnalyticsScope, q: ExportDto): Promise<{ filename: string; csv: string; count: number }> {
    const p = this.period(q);
    const [dir, currency] = [await this.directory.current(), await this.directory.currency()];
    const view = await this.db.withTenant(async (tx) => {
      if (!(await this.canExport(tx, scope))) throw new ForbiddenError('EXPORT_DISABLED', 'La descarga de reportes no está habilitada para tu usuario. Pídele al administrador que la active');
      const v = await this.build(tx, scope, q.report, p, dir.timeZone, currency, q.mode ?? 'cohort');
      const id = uuidv7();
      const sc = scope.viewAll ? 'all' : 'own';
      await tx.insert(analyticsExports).values({ id, userId: scope.userId, report: q.report, fromAt: p.from, toAt: p.to, rowCount: v.rows.length, scope: sc });
      await writeAudit(tx, {
        entityType: 'analytics_export',
        entityId: id,
        newValue: { report: q.report, from: p.from.toISOString(), to: p.to.toISOString(), count: v.rows.length, scope: sc, by: TenantContext.current().userId ?? null },
        source: 'manual',
      });
      return v;
    });
    const full = await this.members.hydrate(view);
    const cell = (v: unknown): unknown => (v && typeof v === 'object' && 'name' in v ? (v as { name: string }).name : v);
    // En el archivo una duración sigue en segundos (se puede ordenar y promediar en la hoja de cálculo) y el encabezado lo dice
    const csv = csvFile([full.columns.map((c) => (c.type === 'duration' ? `${c.label} (s)` : c.label)), ...full.rows.map((r) => full.columns.map((c) => cell(r[c.key])))]);
    const day = new Date().toISOString().slice(0, 10);
    return { filename: `${q.report}-${day}.csv`, csv, count: full.rows.length };
  }

  // ------------------------------------------------------------------ descargas: permiso, interruptor y registro

  /** ¿El asesor puede descargar? Sin fila de ajustes rige el valor por omisión: sí. */
  private async advisorExport(tx: TenantTx): Promise<boolean> {
    const [row] = await tx.select({ on: analyticsSettings.advisorExport }).from(analyticsSettings).limit(1);
    return row?.on ?? true;
  }

  /** Con el permiso; quien ve toda la empresa (el administrador) siempre, y quien ve solo lo suyo (el asesor) mientras el administrador no lo desactive. */
  private async canExport(tx: TenantTx, scope: AnalyticsScope): Promise<boolean> {
    if (!scope.canExport) return false;
    return scope.viewAll || (await this.advisorExport(tx));
  }

  async access(scope: AnalyticsScope): Promise<AnalyticsAccess> {
    if (!scope.canExport) return { export: false, manage: scope.canManage };
    if (scope.viewAll) return { export: true, manage: scope.canManage };
    return this.db.withTenant(async (tx) => ({ export: await this.advisorExport(tx), manage: scope.canManage }));
  }

  async settings(): Promise<{ advisor_export: boolean }> {
    return this.db.withTenant(async (tx) => ({ advisor_export: await this.advisorExport(tx) }));
  }

  /** Activa o desactiva la descarga para el asesor. Queda en la auditoría con quién lo cambió. */
  async updateSettings(dto: SettingsDto): Promise<{ advisor_export: boolean }> {
    const userId = TenantContext.current().userId ?? null;
    return this.db.withTenant(async (tx) => {
      const [row] = await tx.select({ id: analyticsSettings.id, on: analyticsSettings.advisorExport }).from(analyticsSettings).limit(1);
      const before = row?.on ?? true;
      if (row) await tx.update(analyticsSettings).set({ advisorExport: dto.advisor_export, updatedBy: userId, updatedAt: new Date() }).where(eq(analyticsSettings.id, row.id));
      else await tx.insert(analyticsSettings).values({ advisorExport: dto.advisor_export, updatedBy: userId });
      if (before !== dto.advisor_export) {
        await writeAudit(tx, { entityType: 'analytics_settings', entityId: row?.id ?? uuidv7(), field: 'advisor_export', oldValue: before, newValue: dto.advisor_export, source: 'manual' });
      }
      return { advisor_export: dto.advisor_export };
    });
  }

  /** Registro de descargas, de la más reciente a la más antigua (cursor). Solo lo lee quien tiene `analytics.manage`. */
  async exportsLog(q: ExportsQuery): Promise<{ items: ExportRecord[]; next_cursor: string | null }> {
    const limit = q.limit ?? 30;
    const cur = this.decodeCursor(q.cursor);
    const rows = await this.db.withTenant((tx) =>
      tx
        .select({ id: analyticsExports.id, userId: analyticsExports.userId, report: analyticsExports.report, fromAt: analyticsExports.fromAt, toAt: analyticsExports.toAt, rowCount: analyticsExports.rowCount, scope: analyticsExports.scope, createdAt: analyticsExports.createdAt })
        .from(analyticsExports)
        .where(cur ? or(lt(analyticsExports.createdAt, cur.at), and(eq(analyticsExports.createdAt, cur.at), lt(analyticsExports.id, cur.id))) : undefined)
        .orderBy(desc(analyticsExports.createdAt), desc(analyticsExports.id))
        .limit(limit + 1),
    );
    const page = rows.slice(0, limit);
    const items = page.map((r) => ({ id: r.id, by: pendingPerson(r.userId), report: r.report as ReportName, from: r.fromAt.toISOString(), to: r.toAt.toISOString(), rows: r.rowCount, scope: r.scope as 'all' | 'own', at: r.createdAt.toISOString() }));
    const last = rows.length > limit ? page.at(-1) : undefined;
    return { items: await this.members.hydrate(items), next_cursor: last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null };
  }

  private decodeCursor(raw: string | undefined): { at: Date; id: string } | null {
    if (!raw) return null;
    const [iso, id] = Buffer.from(raw, 'base64url').toString().split('|');
    const at = iso ? new Date(iso) : null;
    if (!at || Number.isNaN(at.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new ValidationError([{ path: 'cursor', code: 'invalid', message: 'Cursor no válido' }]);
    return { at, id };
  }

  /**
   * ADR-101 (IA-3): una fila por agente de IA con actividad en el periodo. «Atendió» = le escribió o se lo asignaron; «pasó» = lo entregó o se lo quitaron; citas = las que agendó;
   * ventas = las de clientes a los que ya les había escrito (participación, no atribución); primera respuesta = solo cuando el primer mensaje que salió en la conversación fue suyo.
   */
  private async agentRows(tx: TenantTx, from: string, to: string) {
    const within = (column: SQL): SQL => sql`${column} >= ${from}::timestamptz AND ${column} < ${to}::timestamptz`;
    const chat = sql`JOIN conversations cv ON cv.organization_id = m.organization_id AND cv.id = m.conversation_id AND cv.deleted_at IS NULL`;
    const res = await tx.execute<{ id: string; name: string; leads: number; attended: number; passed: number; appointments: number; sales: number; revenue: string; avg_response: string | null }>(sql`
      WITH said AS (
        SELECT (m.meta->>'agent_id')::uuid AS agent_id, cv.id AS conversation_id, cv.contact_id FROM messages m ${chat}
         WHERE m.sender_type = 'ai' AND m.kind <> 'note' AND m.status <> 'failed' AND m.meta->>'agent_id' IS NOT NULL AND ${within(sql`m.sent_at`)}
      ),
      audited AS (
        SELECT cv.id AS conversation_id, cv.organization_id, cv.contact_id, a.field, a.old_value #>> '{}' AS was, a.new_value #>> '{}' AS became, a.new_value->>'status' AS status
          FROM audit_logs a JOIN conversations cv ON cv.organization_id = a.organization_id AND cv.id = a.entity_id AND cv.deleted_at IS NULL
         WHERE a.entity_type = 'conversation' AND a.field IN ('owner_id', 'ai_agent') AND ${within(sql`a.at`)}
      ),
      attended AS (
        SELECT agent_id, contact_id FROM said
        UNION SELECT g.id, x.contact_id FROM audited x JOIN agents g ON g.id::text = x.became WHERE x.field = 'owner_id'
      ),
      passed AS (
        SELECT g.id AS agent_id, x.contact_id FROM audited x JOIN agents g ON g.id::text = x.was
         WHERE x.field = 'owner_id' AND x.became IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agents o WHERE o.id::text = x.became)
        UNION SELECT s.agent_id, x.contact_id FROM audited x JOIN ai_conversation_state s ON s.organization_id = x.organization_id AND s.conversation_id = x.conversation_id
         WHERE x.field = 'ai_agent' AND x.status = 'handed_off'
      ),
      replies AS (
        SELECT f.agent_id, avg(EXTRACT(EPOCH FROM (f.sent_at - q.asked))) AS seconds
          FROM (SELECT DISTINCT conversation_id FROM said) c
          JOIN LATERAL (SELECT (m.meta->>'agent_id')::uuid AS agent_id, m.sender_type, m.sent_at FROM messages m
                         WHERE m.conversation_id = c.conversation_id AND m.direction = 'out' AND m.sender_type IN ('human', 'ai') AND m.kind <> 'note' AND m.status <> 'failed'
                         ORDER BY m.sent_at, m.id LIMIT 1) f ON f.sender_type = 'ai' AND ${within(sql`f.sent_at`)}
          JOIN LATERAL (SELECT min(m.sent_at) AS asked FROM messages m WHERE m.conversation_id = c.conversation_id AND m.direction = 'in' AND m.sent_at <= f.sent_at) q ON q.asked IS NOT NULL
         GROUP BY f.agent_id
      ),
      booked AS (
        SELECT t.agent_id, count(DISTINCT a.id)::int AS n FROM ai_tool_calls t JOIN appointments a ON a.organization_id = t.organization_id AND a.id = t.entity_id
         WHERE t.tool = 'book_appointment' AND t.outcome = 'done' AND a.status <> 'cancelled' AND ${within(sql`a.starts_at`)}
         GROUP BY t.agent_id
      ),
      sold AS (
        SELECT g.id AS agent_id, count(*)::int AS n, sum(s.amount) AS revenue FROM sales s JOIN agents g ON EXISTS (
                 SELECT 1 FROM messages m ${chat} WHERE cv.organization_id = s.organization_id AND cv.contact_id = s.contact_id AND m.sender_type = 'ai' AND m.status <> 'failed' AND m.meta->>'agent_id' = g.id::text AND m.sent_at <= s.created_at)
         WHERE s.status = 'active' AND ${within(sql`s.created_at`)}
         GROUP BY g.id
      ),
      x AS (
        SELECT g.id, g.name,
               (SELECT count(*)::int FROM contacts c WHERE c.owner_id = g.id AND c.deleted_at IS NULL AND ${within(sql`c.created_at`)}) AS leads,
               (SELECT count(DISTINCT contact_id)::int FROM attended t WHERE t.agent_id = g.id) AS attended,
               (SELECT count(DISTINCT contact_id)::int FROM passed t WHERE t.agent_id = g.id) AS passed,
               COALESCE((SELECT n FROM booked b WHERE b.agent_id = g.id), 0) AS appointments,
               COALESCE((SELECT n FROM sold v WHERE v.agent_id = g.id), 0) AS sales,
               COALESCE((SELECT revenue FROM sold v WHERE v.agent_id = g.id), 0)::text AS revenue,
               (SELECT seconds FROM replies r WHERE r.agent_id = g.id)::text AS avg_response
          FROM agents g
      )
      SELECT * FROM x WHERE leads + attended + passed + appointments + sales > 0 ORDER BY x.name, x.id`);
    return res.rows;
  }

  private async build(tx: TenantTx, scope: AnalyticsScope, name: ReportName, p: Period, tz: string, currency: string, mode: WinningMode = 'cohort'): Promise<ReportView> {
    const base = { report: name, period: { from: p.from.toISOString(), to: p.to.toISOString() }, timezone: tz, currency };
    const from = p.from.toISOString();
    const to = p.to.toISOString();
    const cap = MAX_REPORT_ROWS + 1;
    switch (name) {
      case 'winning_ads': {
        // Por anuncio (la clave es el id del anuncio de Meta; sin id, su nombre; sin nada, la campaña). El alcance por persona es el del RESPONSABLE del contacto
        const key = sql`COALESCE(c.first_touch_ad_id, 'n:' || c.first_touch_ad, 'c:' || c.first_touch_campaign, 'sin-anuncio')`;
        const inPeriod = sql`b.first_touch_at >= ${from}::timestamptz AND b.first_touch_at < ${to}::timestamptz`;
        const cohortOnly = mode === 'cohort' ? inPeriod : sql`TRUE`;
        const apptTime = mode === 'conversion' ? sql`a.created_at >= ${from}::timestamptz AND a.created_at < ${to}::timestamptz` : sql`TRUE`;
        const saleTime = mode === 'conversion' ? sql`s.created_at >= ${from}::timestamptz AND s.created_at < ${to}::timestamptz` : sql`TRUE`;
        const res = await tx.execute<{ k: string; ad: string | null; campaign: string | null; ad_id: string | null; headline: string | null; thumbnail_url: string | null; chats: number; appts: number; sales: number; revenue: string }>(sql`
          WITH b AS (
            SELECT c.organization_id, c.id, c.first_touch_at, ${key} AS k, c.first_touch_ad AS ad, c.first_touch_campaign AS campaign, c.first_touch_ad_id AS ad_id
              FROM contacts c
             WHERE c.deleted_at IS NULL AND c.first_touch_at IS NOT NULL AND ${own(scope, sql`c.owner_id`)}
          ),
          ch AS (SELECT k, max(ad) AS ad, max(campaign) AS campaign, max(ad_id) AS ad_id, (count(*) FILTER (WHERE ${inPeriod}))::int AS chats FROM b GROUP BY k),
          ap AS (SELECT b.k, count(DISTINCT a.contact_id)::int AS appts FROM b JOIN appointments a ON a.organization_id = b.organization_id AND a.contact_id = b.id
                  WHERE a.status <> 'cancelled' AND a.created_at >= b.first_touch_at AND ${cohortOnly} AND ${apptTime} GROUP BY b.k),
          sl AS (SELECT b.k, count(*)::int AS sales, COALESCE(sum(s.amount), 0)::text AS revenue FROM b JOIN sales s ON s.organization_id = b.organization_id AND s.contact_id = b.id
                  WHERE s.status = 'active' AND s.created_at >= b.first_touch_at AND ${cohortOnly} AND ${saleTime} GROUP BY b.k)
          SELECT ch.k, ch.ad, ch.campaign, ch.ad_id, ch.chats, COALESCE(ap.appts, 0) AS appts, COALESCE(sl.sales, 0) AS sales, COALESCE(sl.revenue, '0') AS revenue,
                 pic.headline, pic.thumbnail_url
            FROM ch
            LEFT JOIN ap ON ap.k = ch.k
            LEFT JOIN sl ON sl.k = ch.k
            LEFT JOIN LATERAL (SELECT e.headline, e.thumbnail_url FROM contact_touch_events e JOIN b b2 ON b2.organization_id = e.organization_id AND b2.id = e.contact_id AND b2.k = ch.k
                                WHERE e.kind = 'ad_click' AND (e.headline IS NOT NULL OR e.thumbnail_url IS NOT NULL) ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) pic ON TRUE
           WHERE ch.chats > 0 OR COALESCE(sl.sales, 0) > 0 OR COALESCE(ap.appts, 0) > 0
           ORDER BY (CASE WHEN ch.chats > 0 THEN COALESCE(sl.sales, 0)::numeric / ch.chats ELSE 0 END) DESC, COALESCE(sl.sales, 0) DESC, ch.chats DESC, ch.k
           LIMIT ${cap}`);
        const truncated = res.rows.length > MAX_REPORT_ROWS;
        const list = res.rows.slice(0, MAX_REPORT_ROWS);
        const pct = (sales: number, chats: number): string => (chats > 0 ? `${((sales / chats) * 100).toFixed(1)} %` : '—');
        const rows = list.map((r) => ({
          ad: r.k === 'sin-anuncio' ? 'Sin datos del anuncio' : (r.ad ?? r.headline ?? 'Anuncio sin nombre'),
          campaign: r.campaign ?? '',
          chats: r.chats,
          appointments: r.appts,
          sales: r.sales,
          revenue: money(r.revenue),
          close_rate: pct(r.sales, r.chats),
          ad_id: r.ad_id,
          headline: r.headline,
          thumbnail_url: r.thumbnail_url,
        }));
        const sum = (f: (r: (typeof list)[number]) => number): number => list.reduce((a, r) => a + f(r), 0);
        return {
          ...base,
          title: mode === 'conversion' ? 'Escalamiento (por fecha de conversión)' : 'Escalamiento (por fecha de llegada)',
          columns: [
            { key: 'ad', label: 'Anuncio', type: 'text' }, { key: 'campaign', label: 'Campaña', type: 'text' }, { key: 'chats', label: 'Chats nuevos', type: 'number' }, { key: 'appointments', label: 'Citas', type: 'number' },
            { key: 'sales', label: 'Ventas', type: 'number' }, { key: 'revenue', label: 'Ingresos', type: 'money' }, { key: 'close_rate', label: 'Cierre', type: 'text' },
          ],
          rows,
          totals: { chats: sum((r) => r.chats), appointments: sum((r) => r.appts), sales: sum((r) => r.sales), revenue: money(list.reduce((a, r) => a + num(r.revenue), 0)) },
          truncated,
        };
      }
      case 'follow_ups': {
        // Una fila por seguimiento (cadena) que EMPEZÓ en el periodo, con el mismo alcance que la tarjeta de Analítica: las conversaciones que la persona atiende
        const res = await tx.execute<{ started: string; contact: string; owner_id: string | null; agent: string; origin: string; status: string; sent: number; total: number; replied_step: number | null; recovered: boolean; ended: string | null }>(sql`
          SELECT to_char(c.started_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI') AS started, ct.name AS contact, cv.owner_id, a.name AS agent, c.origin, c.status, c.last_step_sent AS sent, c.total_steps AS total, c.replied_step, c.recovered,
                 to_char(c.ended_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI') AS ended
            FROM agent_follow_up_chains c
            JOIN conversations cv ON cv.organization_id = c.organization_id AND cv.id = c.conversation_id
            JOIN contacts ct ON ct.organization_id = c.organization_id AND ct.id = c.contact_id
            JOIN agents a ON a.organization_id = c.organization_id AND a.id = c.agent_id
           WHERE c.started_at >= ${from}::timestamptz AND c.started_at < ${to}::timestamptz AND cv.deleted_at IS NULL AND ct.deleted_at IS NULL AND ${own(scope, sql`cv.owner_id`)}
           ORDER BY c.started_at DESC, c.id DESC LIMIT ${cap}`);
        const truncated = res.rows.length > MAX_REPORT_ROWS;
        const list = res.rows.slice(0, MAX_REPORT_ROWS);
        const rows = list.map((r) => ({
          started: r.started, contact: r.contact, owner: pendingPerson(r.owner_id), agent: r.agent, origin: r.origin === 'manual' ? 'A mano' : r.origin === 'form' ? 'Por formulario' : 'Automático', status: FOLLOW_UP_STATUS_LABEL[r.status] ?? r.status,
          sent: r.sent, total: r.total, replied_step: r.replied_step ?? '', recovered: r.recovered ? 'Sí' : 'No', ended: r.ended ?? '',
        }));
        return {
          ...base,
          title: 'Seguimientos con IA',
          columns: [
            { key: 'started', label: 'Empezó', type: 'date' }, { key: 'contact', label: 'Cliente', type: 'text' }, { key: 'owner', label: 'Responsable', type: 'person' }, { key: 'agent', label: 'Agente', type: 'text' }, { key: 'origin', label: 'Origen', type: 'text' },
            { key: 'status', label: 'Estado', type: 'status' }, { key: 'sent', label: 'Pasos enviados', type: 'number' }, { key: 'total', label: 'Pasos en total', type: 'number' }, { key: 'replied_step', label: 'Respondió al paso', type: 'number' },
            { key: 'recovered', label: 'Recuperado', type: 'text' }, { key: 'ended', label: 'Terminó', type: 'date' },
          ],
          rows,
          totals: { sent: list.reduce((n, r) => n + r.sent, 0) },
          truncated,
        };
      }
      case 'sales': {
        const res = await tx.execute<{ created: string; contact: string; channel: string; seller_id: string; product: string; quantity: number; amount: string; paid: string; status: string }>(sql`
          SELECT to_char(s.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI') AS created, c.name AS contact, c.channel, s.seller_id, s.product_name AS product, s.quantity, s.amount::text AS amount,
                 COALESCE(pay.paid, 0)::text AS paid, s.status
            FROM sales s
            JOIN contacts c ON c.organization_id = s.organization_id AND c.id = s.contact_id
            LEFT JOIN LATERAL (SELECT SUM(CASE WHEN x.kind = 'payment' THEN x.amount ELSE -x.amount END) AS paid FROM sale_payments x WHERE x.organization_id = s.organization_id AND x.sale_id = s.id) pay ON TRUE
           WHERE s.created_at >= ${from}::timestamptz AND s.created_at < ${to}::timestamptz AND ${own(scope, sql`s.seller_id`)}
           ORDER BY s.created_at DESC, s.id DESC LIMIT ${cap}`);
        const truncated = res.rows.length > MAX_REPORT_ROWS;
        const rows = res.rows.slice(0, MAX_REPORT_ROWS).map((r) => {
          const active = r.status === 'active';
          return { created: r.created, contact: r.contact, channel: CHANNEL_LABEL[r.channel] ?? 'Otro', seller: pendingPerson(r.seller_id), product: r.product, quantity: r.quantity, amount: money(r.amount), paid: money(r.paid), balance: active ? money(Math.max(num(r.amount) - num(r.paid), 0)) : '0.00', status: active ? 'Vigente' : 'Anulada' };
        });
        const act = res.rows.slice(0, MAX_REPORT_ROWS).filter((r) => r.status === 'active');
        return {
          ...base,
          title: 'Ventas',
          columns: [
            { key: 'created', label: 'Fecha', type: 'date' }, { key: 'contact', label: 'Cliente', type: 'text' }, { key: 'channel', label: 'Origen', type: 'text' }, { key: 'seller', label: 'Vendedor', type: 'person' }, { key: 'product', label: 'Producto', type: 'text' },
            { key: 'quantity', label: 'Cantidad', type: 'number' }, { key: 'amount', label: 'Total', type: 'money' }, { key: 'paid', label: 'Cobrado', type: 'money' }, { key: 'balance', label: 'Saldo', type: 'money' }, { key: 'status', label: 'Estado', type: 'status' },
          ],
          rows,
          totals: { amount: money(act.reduce((a, r) => a + num(r.amount), 0)), paid: money(act.reduce((a, r) => a + num(r.paid), 0)), balance: money(act.reduce((a, r) => a + Math.max(num(r.amount) - num(r.paid), 0), 0)), quantity: act.reduce((a, r) => a + r.quantity, 0) },
          truncated,
        };
      }
      case 'appointments': {
        const res = await tx.execute<{ starts: string; contact: string; owner_id: string; kind: string; duration: number; status: string; sent: number; total: number }>(sql`
          SELECT to_char(a.starts_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI') AS starts, c.name AS contact, a.owner_id, a.kind, a.duration_minutes AS duration, a.status,
                 (SELECT count(*)::int FROM appointment_reminders r WHERE r.organization_id = a.organization_id AND r.appointment_id = a.id AND r.status = 'sent') AS sent,
                 (SELECT count(*)::int FROM appointment_reminders r WHERE r.organization_id = a.organization_id AND r.appointment_id = a.id AND r.status <> 'cancelled') AS total
            FROM appointments a
            JOIN contacts c ON c.organization_id = a.organization_id AND c.id = a.contact_id
           WHERE a.starts_at >= ${from}::timestamptz AND a.starts_at < ${to}::timestamptz AND ${own(scope, sql`a.owner_id`)}
           ORDER BY a.starts_at, a.id LIMIT ${cap}`);
        const labels: Record<string, string> = { scheduled: 'Agendada', completed: 'Completada', cancelled: 'Cancelada' };
        const truncated = res.rows.length > MAX_REPORT_ROWS;
        const rows = res.rows.slice(0, MAX_REPORT_ROWS).map((r) => ({ starts: r.starts, contact: r.contact, owner: pendingPerson(r.owner_id), kind: r.kind, duration: r.duration, status: labels[r.status] ?? r.status, reminders: `${r.sent}/${r.total}` }));
        return {
          ...base,
          title: 'Citas',
          columns: [
            { key: 'starts', label: 'Fecha y hora', type: 'date' }, { key: 'contact', label: 'Cliente', type: 'text' }, { key: 'owner', label: 'Responsable', type: 'person' }, { key: 'kind', label: 'Tipo', type: 'text' },
            { key: 'duration', label: 'Duración (min)', type: 'number' }, { key: 'status', label: 'Estado', type: 'status' }, { key: 'reminders', label: 'Recordatorios enviados', type: 'text' },
          ],
          rows,
          totals: { duration: res.rows.slice(0, MAX_REPORT_ROWS).reduce((a, r) => a + r.duration, 0) },
          truncated,
        };
      }
      case 'funnel': {
        const f = await this.funnelRows(tx, scope, p);
        const kindLabel = { open: 'Abierta', won: 'Ganada', lost: 'Perdida' } as const;
        return {
          ...base,
          title: 'Embudo',
          columns: [
            { key: 'pipeline', label: 'Pipeline', type: 'text' }, { key: 'stage', label: 'Etapa', type: 'text' }, { key: 'kind', label: 'Tipo de etapa', type: 'status' },
            { key: 'count', label: 'Oportunidades', type: 'number' }, { key: 'amount', label: 'Valor', type: 'money' },
          ],
          rows: f.map((r) => ({ pipeline: r.pipeline, stage: r.stage, kind: kindLabel[r.kind], count: r.n, amount: money(r.amount) })),
          totals: { count: f.reduce((a, r) => a + r.n, 0), amount: money(f.reduce((a, r) => a + num(r.amount), 0)) },
          truncated: false,
        };
      }
      case 'advisors': {
        const res = await tx.execute<{ user_id: string; leads: number; appointments: number; sales: number; revenue: string; avg_response: string }>(sql`
          WITH people AS (
            SELECT owner_id AS user_id FROM contacts WHERE owner_id IS NOT NULL AND deleted_at IS NULL AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
            UNION SELECT owner_id FROM appointments WHERE owner_id IS NOT NULL AND starts_at >= ${from}::timestamptz AND starts_at < ${to}::timestamptz
            UNION SELECT seller_id FROM sales WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
            UNION SELECT owner_id FROM response_timers WHERE kind = 'first' AND stop_reason = 'human_reply' AND stopped_at >= ${from}::timestamptz AND stopped_at < ${to}::timestamptz AND owner_id IS NOT NULL
          )
          SELECT * FROM (
          SELECT p.user_id,
                 (SELECT count(*)::int FROM contacts c WHERE c.owner_id = p.user_id AND c.deleted_at IS NULL AND c.created_at >= ${from}::timestamptz AND c.created_at < ${to}::timestamptz) AS leads,
                 (SELECT count(*)::int FROM appointments a WHERE a.owner_id = p.user_id AND a.status <> 'cancelled' AND a.starts_at >= ${from}::timestamptz AND a.starts_at < ${to}::timestamptz) AS appointments,
                 (SELECT count(*)::int FROM sales s WHERE s.seller_id = p.user_id AND s.status = 'active' AND s.created_at >= ${from}::timestamptz AND s.created_at < ${to}::timestamptz) AS sales,
                 (SELECT COALESCE(sum(s.amount), 0)::text FROM sales s WHERE s.seller_id = p.user_id AND s.status = 'active' AND s.created_at >= ${from}::timestamptz AND s.created_at < ${to}::timestamptz) AS revenue,
                 (SELECT COALESCE(avg(t.response_seconds), 0)::text FROM response_timers t WHERE t.owner_id = p.user_id AND t.kind = 'first' AND t.stop_reason = 'human_reply' AND t.stopped_at >= ${from}::timestamptz AND t.stopped_at < ${to}::timestamptz) AS avg_response
            FROM people p
           WHERE ${own(scope, sql`p.user_id`)} AND NOT EXISTS (SELECT 1 FROM agents g WHERE g.id = p.user_id)
          ) q ORDER BY q.revenue::numeric DESC, q.user_id`);
        const people = res.rows.map((r) => ({ advisor: pendingPerson(r.user_id), leads: r.leads, appointments: r.appointments, sales: r.sales, revenue: money(r.revenue), avg_response: Math.round(num(r.avg_response)) }));
        // ADR-101: los agentes de IA van aparte y solo para quien ve toda la empresa (un asesor solo ve su fila)
        const bots = scope.viewAll ? await this.agentRows(tx, from, to) : [];
        const rows = [
          ...people.map((r) => (bots.length > 0 ? { ...r, attended: null, passed: null } : r)),
          ...bots.map((r) => ({ advisor: { id: r.id, name: seatName(r.name) }, leads: r.leads, appointments: r.appointments, sales: r.sales, revenue: money(r.revenue), avg_response: r.avg_response === null ? null : Math.round(num(r.avg_response)), attended: r.attended, passed: r.passed })),
        ];
        const withBots = bots.length > 0;
        const sum = (list: ReadonlyArray<Record<string, unknown>>, key: string): number => list.reduce((a, r) => a + num(r[key]), 0);
        return {
          ...base,
          title: 'Asesores',
          columns: [
            { key: 'advisor', label: 'Asesor', type: 'person' }, { key: 'leads', label: 'Contactos nuevos', type: 'number' }, { key: 'appointments', label: withBots ? 'Citas (IA: las que agendó)' : 'Citas', type: 'number' },
            { key: 'sales', label: withBots ? 'Ventas (IA: en las que participó)' : 'Ventas', type: 'number' }, { key: 'revenue', label: withBots ? 'Ingresos (IA: de esas ventas)' : 'Ingresos', type: 'money' }, { key: 'avg_response', label: 'Primera respuesta promedio', type: 'duration' },
            ...(withBots ? [{ key: 'attended', label: 'Clientes que atendió la IA', type: 'number' as const }, { key: 'passed', label: 'Pasó a una persona', type: 'number' as const }] : []),
          ],
          rows,
          // Las citas y ventas de la IA no se suman: la persona que atiende o vende ya las tiene en su fila. Los contactos sí: cada uno tiene un solo responsable
          totals: {
            leads: sum(rows, 'leads'), appointments: sum(people, 'appointments'), sales: sum(people, 'sales'), revenue: money(sum(people, 'revenue')),
            ...(withBots ? { attended: sum(bots, 'attended'), passed: sum(bots, 'passed') } : {}),
          },
          ...(withBots ? { note: 'Las citas, ventas e ingresos de la IA no se suman en el total, para no contar dos veces lo que ya figura en la fila de una persona. La primera respuesta de la IA se mide en tiempo de reloj; la del equipo, en horario de atención.' } : {}),
          truncated: false,
        };
      }
    }
  }
}
