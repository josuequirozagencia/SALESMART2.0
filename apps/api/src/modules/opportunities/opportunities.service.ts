import { Inject, Injectable, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL, gte, lt } from 'drizzle-orm';
import { isAgentSeat } from '../agent-seats';
import { contactPhones, contacts, Database, opportunities, pipelines, pipelineStages, stageHistory, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { DomainEventBus } from '../events';
import { writeAudit } from '../audit';
import { ContactsService, type ContactScope, type DateContext } from '../contacts';
import { resolveDateFilter } from '../../time/date-filter';
import { OrgMembersService } from '../organizations';
import { PipelinesService } from '../pipelines';
import { SystemTagsService, TagChangeBus, type TagView } from '../tags';
import type { CreateOpportunityDto, ListOpportunitiesQuery, MoveOpportunityDto, SummaryQuery, UpdateOpportunityDto } from './opportunities.dto';
import { followUpSummaries } from '../../db/follow-up-summary';
import { qualificationSummaries, type QualificationSummary } from '../../db/qualification-summary';

type OppRow = typeof opportunities.$inferSelect;
type StageRow = typeof pipelineStages.$inferSelect;
interface Scope {
  readonly userId: string;
  readonly viewAll: boolean;
}
type Filters = Pick<ListOpportunitiesQuery, 'contact' | 'status' | 'q' | 'owner' | 'source' | 'tag' | 'min' | 'follow_up' | 'created_preset' | 'created_from' | 'created_to' | 'entered_preset' | 'entered_from' | 'entered_to'>;

export interface OpportunityContact {
  id: string;
  name: string;
  email: string | null;
  /** Teléfono principal. */
  phone: string | null;
  source: string;
  tags: TagView[];
  /**
   * Seguimiento de la IA del contacto (ADR-87): la cadena vigente de una de sus conversaciones abiertas —la que está en curso o en pausa si hay varias, si no la más reciente—. `null` si no hay ninguna.
   * Solo datos para el chip; el detalle vive en la conversación.
   */
  follow_up: { status: string; step: number; total: number } | null;
  /** Prospecto calificado (ADR-102). */
  qualification: QualificationSummary | null;
}
export interface OpportunityView {
  id: string;
  pipeline_id: string;
  stage_id: string;
  status: 'open' | 'won' | 'lost';
  /** Texto con 2 decimales («1500.00»): el dinero no pasa por flotantes. */
  amount: string;
  currency: string;
  owner: { id: string; name: string } | null;
  lost_reason: string | null;
  closed_at: string | null;
  stage_entered_at: string;
  created_at: string;
  contact: OpportunityContact;
}
export interface HistoryEntry {
  id: string;
  at: string;
  from_stage: { id: string; name: string } | null;
  to_stage: { id: string; name: string };
  user: { id: string; name: string } | null;
  origin: string;
}
export interface OpportunityDetail extends OpportunityView {
  history: HistoryEntry[];
}
export interface StageSummary {
  stage_id: string;
  count: number;
  total: string;
}

const AUDIT = 'opportunity';
/** «Venta», sin distinguir mayúsculas ni espacios alrededor. La migración 0212 usa la misma regla. */
const isSaleTagName = (name: string): boolean => name.trim().toLowerCase() === 'venta';
const TS_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/;
const UUID_TEXT = /^[0-9a-f-]{36}$/i;
const like = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const bad = (path: string, code: string, message: string): ValidationError => new ValidationError([{ path, code, message }]);

/** A qué etapa puede avanzar el agente de IA a un contacto (ADR-96). `create` = todavía no tiene oportunidad: se crearía en esa etapa. */
export interface AiStageTarget {
  stageId: string;
  stageName: string;
  pipelineId: string;
  pipelineName: string;
  create: boolean;
}
export interface AiStagePlan {
  /** La etapa de la oportunidad abierta (o, sin abiertas, la de la última cerrada); null si el contacto no tiene ninguna. */
  current: { pipelineName: string; stageName: string; status: 'open' | 'won' | 'lost' } | null;
  targets: AiStageTarget[];
}

/**
 * Oportunidades (M4.2, ADR-49): un contacto en un pipeline. Con `contacts.view_all` se ven todas; sin él, solo las asignadas a la persona (404 uniforme para
 * las demás). Las reglas de la base las respaldan: una abierta por contacto y pipeline, motivo de pérdida coherente con el estado, historial solo de inserción.
 * Los permisos (`opportunities.read|write`) los exige el controlador.
 */
/** Motivo de pérdida cuando una regla cierra una oportunidad sin indicar otro (ADR-87). */
export const DEFAULT_LOST_REASON = 'Sin respuesta';

@Injectable()
export class OpportunitiesService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | undefined;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contactsSvc: ContactsService,
    @Inject(PipelinesService) private readonly pipelinesSvc: PipelinesService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(SystemTagsService) private readonly systemTags: SystemTagsService,
    @Optional() @Inject(DomainEventBus) private readonly events?: DomainEventBus,
    @Optional() @Inject(TagChangeBus) private readonly tagBus?: TagChangeBus,
  ) {}

  /**
   * Una etiqueta PROPIA de la empresa llamada «Venta» (de antes de la del sistema, o traída de GoHighLevel) también gana la oportunidad (ADR-108). La del sistema no se escucha: solo la pone la venta,
   * que ya llama a `markWon` con su monto.
   */
  onModuleInit(): void {
    this.unsubscribe = this.tagBus?.subscribe(async (tx, c) => {
      if (c.op === 'add' && c.tagKind === 'custom' && isSaleTagName(c.tagName)) await this.markWon(tx, c.contactId, null);
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /**
   * El lead cambia de manos (transferir una conversación, M5.5): las oportunidades ABIERTAS del contacto que eran de quien lo tenía —o de nadie— pasan a la nueva persona.
   * Las de otra persona, las ganadas y las perdidas no se tocan. Dentro de la transacción de quien llama; cada cambio queda auditado (como acción manual salvo que la haga la
   * reasignación automática del SLA, `source: 'automation'`). Devuelve cuántas movió.
   */
  async reassignOpenOwner(tx: TenantTx, contactId: string, from: string | null, to: string | null, source: 'manual' | 'automation' = 'manual'): Promise<number> {
    const rows = await tx
      .select({ id: opportunities.id, ownerId: opportunities.ownerId })
      .from(opportunities)
      .where(and(eq(opportunities.contactId, contactId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt), from === null ? isNull(opportunities.ownerId) : or(isNull(opportunities.ownerId), eq(opportunities.ownerId, from))))
      .for('update');
    for (const r of rows) {
      if (r.ownerId === to) continue;
      await tx.update(opportunities).set({ ownerId: to, updatedAt: new Date() }).where(eq(opportunities.id, r.id));
      await writeAudit(tx, { entityType: 'opportunity', entityId: r.id, field: 'owner_id', oldValue: r.ownerId, newValue: to, source });
    }
    return rows.filter((r) => r.ownerId !== to).length;
  }

  /**
   * El contacto compró (F14, ADR-108): queda en la etapa ganada. Lo llaman la venta y la etiqueta propia «Venta», dentro de su transacción. En este orden:
   * la oportunidad ABIERTA más reciente pasa a ganada; si no hay abierta y ya hay una ganada, no hace nada; si solo hay perdidas, la más reciente pasa a ganada; sin ninguna, se crea ya ganada en el
   * primer pipeline (con el monto y el responsable indicados). Historial de origen `system`, auditoría y aviso `stage_changed` (nunca `opportunity_created`: no es un lead nuevo). Devuelve el id de la
   * oportunidad que quedó ganada AHORA, o null.
   */
  async markWon(tx: TenantTx, contactId: string, userId: string | null, fresh: { amount?: string; currency?: string; ownerId?: string | null } = {}): Promise<string | null> {
    const latest = async (status: 'open' | 'won' | 'lost'): Promise<OppRow | undefined> =>
      (
        await tx
          .select()
          .from(opportunities)
          .where(and(eq(opportunities.contactId, contactId), eq(opportunities.status, status), isNull(opportunities.deletedAt)))
          .orderBy(desc(opportunities.createdAt), desc(opportunities.id))
          .limit(1)
          .for('update')
      )[0];
    const open = await latest('open');
    if (open) return this.win(tx, open, userId);
    // Dos avisos a la vez (una venta y una etiqueta) no deben crear dos ganadas: se espera el turno del contacto y se vuelve a mirar
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`won:${contactId}`}, 0))`);
    if (await latest('won')) return null;
    const lost = await latest('lost');
    if (lost) return this.win(tx, lost, userId);
    return this.createWon(tx, contactId, userId, fresh);
  }

  private async win(tx: TenantTx, opp: OppRow, userId: string | null): Promise<string | null> {
    const won = await this.wonStageOf(tx, opp.pipelineId);
    if (!won) return null;
    const now = new Date();
    await tx.update(opportunities).set({ stageId: won.id, status: 'won', lostReason: null, closedAt: now, stageEnteredAt: now, updatedAt: now }).where(eq(opportunities.id, opp.id));
    await tx.insert(stageHistory).values({ opportunityId: opp.id, fromStageId: opp.stageId, toStageId: won.id, userId, origin: 'system' });
    await writeAudit(tx, { entityType: AUDIT, entityId: opp.id, field: 'stage_id', oldValue: opp.stageId, newValue: { stage_id: won.id, status: 'won' }, source: 'automation' });
    await this.events?.emit(tx, { type: 'stage_changed', contactId: opp.contactId, key: `stage_changed:${opp.id}:${won.id}:${now.getTime()}`, opportunityId: opp.id, pipelineId: opp.pipelineId, fromStageId: opp.stageId, toStageId: won.id, status: 'won' });
    return opp.id;
  }

  private async createWon(tx: TenantTx, contactId: string, userId: string | null, fresh: { amount?: string; currency?: string; ownerId?: string | null }): Promise<string | null> {
    await this.pipelinesSvc.ensureDefault(tx);
    const pipeline = await this.pipelineFor(tx, undefined);
    const won = await this.wonStageOf(tx, pipeline.id);
    if (!won) return null;
    const [contact] = await tx.select({ ownerId: contacts.ownerId }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    const ownerId = fresh.ownerId ?? contact?.ownerId ?? null;
    const amount = fresh.amount ?? '0.00';
    const now = new Date();
    const [row] = await tx
      .insert(opportunities)
      .values({ pipelineId: pipeline.id, stageId: won.id, contactId, amount, ...(fresh.currency ? { currency: fresh.currency } : {}), ownerId, status: 'won', closedAt: now, stageEnteredAt: now, createdBy: userId })
      .returning({ id: opportunities.id });
    await tx.insert(stageHistory).values({ opportunityId: row!.id, fromStageId: null, toStageId: won.id, userId, origin: 'system' });
    await writeAudit(tx, { entityType: AUDIT, entityId: row!.id, newValue: { contact_id: contactId, pipeline_id: pipeline.id, stage_id: won.id, status: 'won', amount, owner_id: ownerId }, source: 'automation' });
    await this.events?.emit(tx, { type: 'stage_changed', contactId, key: `stage_changed:${row!.id}:${won.id}:${now.getTime()}`, opportunityId: row!.id, pipelineId: pipeline.id, fromStageId: null, toStageId: won.id, status: 'won' });
    return row!.id;
  }

  private async wonStageOf(tx: TenantTx, pipelineId: string): Promise<StageRow | undefined> {
    return (await tx.select().from(pipelineStages).where(and(eq(pipelineStages.pipelineId, pipelineId), eq(pipelineStages.kind, 'won'), isNull(pipelineStages.deletedAt))).limit(1))[0];
  }

  /**
   * Se agenda una cita (M6.3, ADR-18): la oportunidad ABIERTA más reciente del contacto pasa a la «etapa de cita» de su pipeline, si el pipeline tiene una vigente y visible. Si ya está
   * en esa etapa, o más adelante en el embudo, no se retrocede. Historial con origen `system` y auditoría. Devuelve el id de la oportunidad movida (o la que ya estaba lista), o null.
   */
  async moveToAppointmentStage(tx: TenantTx, contactId: string, userId: string | null): Promise<string | null> {
    const [opp] = await tx
      .select()
      .from(opportunities)
      .where(and(eq(opportunities.contactId, contactId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt)))
      .orderBy(desc(opportunities.createdAt))
      .limit(1)
      .for('update');
    if (!opp) return null;
    const [pipe] = await tx.select({ stageId: pipelines.appointmentStageId }).from(pipelines).where(eq(pipelines.id, opp.pipelineId)).limit(1);
    if (!pipe?.stageId) return opp.id;
    const [target] = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.id, pipe.stageId), eq(pipelineStages.pipelineId, opp.pipelineId), isNull(pipelineStages.deletedAt))).limit(1);
    if (!target || target.isHidden || target.kind !== 'open') return opp.id;
    const [cur] = await tx.select({ position: pipelineStages.position }).from(pipelineStages).where(eq(pipelineStages.id, opp.stageId)).limit(1);
    if (cur && cur.position >= target.position) return opp.id;
    const now = new Date();
    await tx.update(opportunities).set({ stageId: target.id, stageEnteredAt: now, updatedAt: now }).where(eq(opportunities.id, opp.id));
    await tx.insert(stageHistory).values({ opportunityId: opp.id, fromStageId: opp.stageId, toStageId: target.id, userId, origin: 'system' });
    await writeAudit(tx, { entityType: AUDIT, entityId: opp.id, field: 'stage_id', oldValue: opp.stageId, newValue: { stage_id: target.id, status: 'open' }, source: 'automation' });
    await this.events?.emit(tx, { type: 'stage_changed', contactId, key: `stage_changed:${opp.id}:${target.id}:${now.getTime()}`, opportunityId: opp.id, pipelineId: opp.pipelineId, fromStageId: opp.stageId, toStageId: target.id, status: 'open' });
    return opp.id;
  }

  /**
   * Lo que el agente de IA sabe y puede hacer con la etapa de un contacto (ADR-96). Reglas, las mismas para ofrecer y para ejecutar: solo etapas abiertas y visibles de las que se le permitieron; **solo hacia
   * adelante** (nunca retrocede ni cierra); se crea una oportunidad solo si `create`, el contacto no tiene ninguna abierta y nunca tuvo una en ese pipeline. Sin contacto (simulador) se ofrecen todas.
   */
  async aiStagePlan(tx: TenantTx, contactId: string | null, stageIds: readonly string[], create: boolean): Promise<AiStagePlan> {
    const allowed =
      stageIds.length === 0
        ? []
        : await tx
            .select({ stageId: pipelineStages.id, stageName: pipelineStages.name, position: pipelineStages.position, pipelineId: pipelines.id, pipelineName: pipelines.name })
            .from(pipelineStages)
            .innerJoin(pipelines, and(eq(pipelines.organizationId, pipelineStages.organizationId), eq(pipelines.id, pipelineStages.pipelineId)))
            .where(and(inArray(pipelineStages.id, [...stageIds]), eq(pipelineStages.kind, 'open'), eq(pipelineStages.isHidden, false), isNull(pipelineStages.deletedAt), isNull(pipelines.deletedAt)))
            .orderBy(asc(pipelines.position), asc(pipelineStages.position));
    const target = (a: (typeof allowed)[number], isNew: boolean): AiStageTarget => ({ stageId: a.stageId, stageName: a.stageName, pipelineId: a.pipelineId, pipelineName: a.pipelineName, create: isNew });
    if (contactId === null) return { current: null, targets: allowed.map((a) => target(a, false)) };
    const mine = await tx
      .select({ pipelineId: opportunities.pipelineId, pipelineName: pipelines.name, stageName: pipelineStages.name, position: pipelineStages.position, status: opportunities.status })
      .from(opportunities)
      .innerJoin(pipelines, and(eq(pipelines.organizationId, opportunities.organizationId), eq(pipelines.id, opportunities.pipelineId)))
      .innerJoin(pipelineStages, and(eq(pipelineStages.organizationId, opportunities.organizationId), eq(pipelineStages.id, opportunities.stageId)))
      .where(and(eq(opportunities.contactId, contactId), isNull(opportunities.deletedAt)))
      .orderBy(desc(opportunities.createdAt));
    const open = mine.filter((o) => o.status === 'open');
    const shown = open.find((o) => allowed.some((a) => a.pipelineId === o.pipelineId)) ?? open[0] ?? mine[0];
    const targets: AiStageTarget[] = [];
    for (const a of allowed) {
      const cur = open.find((o) => o.pipelineId === a.pipelineId);
      if (cur) {
        if (a.position > cur.position) targets.push(target(a, false));
      } else if (create && open.length === 0 && !mine.some((o) => o.pipelineId === a.pipelineId)) targets.push(target(a, true));
    }
    return { current: shown ? { pipelineName: shown.pipelineName, stageName: shown.stageName, status: shown.status as 'open' | 'won' | 'lost' } : null, targets };
  }

  /**
   * El agente de IA avanza (o abre) la oportunidad de un contacto (ADR-96), con historial y auditoría de origen `ai` y anunciando el cambio a las automatizaciones. Vuelve a comprobar las reglas de `aiStagePlan`
   * con la oportunidad bloqueada: lo que se ofreció antes puede haber cambiado. Dentro de la transacción de quien llama.
   */
  async moveByAi(tx: TenantTx, input: { contactId: string; stageId: string; create: boolean; ownerId: string | null }): Promise<{ status: 'moved' | 'created'; from: string | null; to: string; opportunityId: string } | { status: 'not_allowed' }> {
    await tx.select({ id: opportunities.id }).from(opportunities).where(and(eq(opportunities.contactId, input.contactId), isNull(opportunities.deletedAt))).for('update');
    const plan = await this.aiStagePlan(tx, input.contactId, [input.stageId], input.create);
    const to = plan.targets[0];
    if (!to) return { status: 'not_allowed' };
    const now = new Date();
    if (to.create) {
      const [row] = await tx.insert(opportunities).values({ pipelineId: to.pipelineId, stageId: to.stageId, contactId: input.contactId, amount: '0.00', ownerId: input.ownerId, status: 'open', createdBy: null }).returning({ id: opportunities.id });
      await tx.insert(stageHistory).values({ opportunityId: row!.id, fromStageId: null, toStageId: to.stageId, userId: null, origin: 'ai' });
      await writeAudit(tx, { entityType: AUDIT, entityId: row!.id, newValue: { contact_id: input.contactId, pipeline_id: to.pipelineId, stage_id: to.stageId, amount: '0.00', owner_id: input.ownerId }, source: 'ai' });
      await this.events?.emit(tx, { type: 'opportunity_created', contactId: input.contactId, key: `opportunity_created:${row!.id}`, opportunityId: row!.id, pipelineId: to.pipelineId, stageId: to.stageId });
      return { status: 'created', from: null, to: to.stageName, opportunityId: row!.id };
    }
    const [opp] = await tx
      .select({ id: opportunities.id, stageId: opportunities.stageId, stageName: pipelineStages.name })
      .from(opportunities)
      .innerJoin(pipelineStages, and(eq(pipelineStages.organizationId, opportunities.organizationId), eq(pipelineStages.id, opportunities.stageId)))
      .where(and(eq(opportunities.contactId, input.contactId), eq(opportunities.pipelineId, to.pipelineId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt)))
      .limit(1);
    if (!opp) return { status: 'not_allowed' };
    await tx.update(opportunities).set({ stageId: to.stageId, stageEnteredAt: now, updatedAt: now }).where(eq(opportunities.id, opp.id));
    await tx.insert(stageHistory).values({ opportunityId: opp.id, fromStageId: opp.stageId, toStageId: to.stageId, userId: null, origin: 'ai' });
    await writeAudit(tx, { entityType: AUDIT, entityId: opp.id, field: 'stage_id', oldValue: opp.stageId, newValue: { stage_id: to.stageId, status: 'open' }, source: 'ai' });
    await this.events?.emit(tx, { type: 'stage_changed', contactId: input.contactId, key: `stage_changed:${opp.id}:${to.stageId}:${now.getTime()}`, opportunityId: opp.id, pipelineId: to.pipelineId, fromStageId: opp.stageId, toStageId: to.stageId, status: 'open' });
    return { status: 'moved', from: opp.stageName, to: to.stageName, opportunityId: opp.id };
  }

  /**
   * Una automatización mueve la oportunidad ABIERTA más reciente del contacto en el pipeline de la etapa a esa etapa (M9.3, ADR-54). Solo etapas visibles: ganar tiene su propio proceso (la venta) y no se hace aquí.
   * Mover a «perdida» (ADR-87) CIERRA la oportunidad con su motivo (sin uno, «Sin respuesta»). Historial con origen `automation` y auditoría; anuncia el cambio de etapa (con el origen de la cadena, para cortar ciclos). Devuelve qué pasó.
   * Con `createIfMissing`, si no hay ninguna abierta en ese pipeline la crea en una etapa abierta, a nombre del responsable del contacto y en cero. Con `forwardOnly`, una que ya está en una etapa posterior no se mueve.
   */
  async moveByRule(tx: TenantTx, contactId: string, stageId: string, opts: { lostReason?: string | undefined; createIfMissing?: boolean; forwardOnly?: boolean } = {}): Promise<'moved' | 'created' | 'lost' | 'same' | 'ahead' | 'no_opportunity' | 'invalid_stage'> {
    const { lostReason, createIfMissing = false, forwardOnly = false } = opts;
    const [target] = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.id, stageId), isNull(pipelineStages.deletedAt))).limit(1);
    if (!target || target.isHidden || target.kind === 'won') return 'invalid_stage';
    const openOne = async () =>
      (
        await tx
          .select()
          .from(opportunities)
          .where(and(eq(opportunities.contactId, contactId), eq(opportunities.pipelineId, target.pipelineId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt)))
          .orderBy(desc(opportunities.createdAt))
          .limit(1)
          .for('update')
      )[0];
    let opp = await openOne();
    if (!opp) {
      if (!createIfMissing || target.kind !== 'open') return 'no_opportunity';
      if (await this.createByRule(tx, contactId, target.pipelineId, target.id)) return 'created';
      opp = await openOne(); // alguien la creó a la vez: se trata como existente
      if (!opp) return 'no_opportunity';
    }
    if (opp.stageId === target.id) return 'same';
    if (forwardOnly) {
      const [current] = await tx.select({ position: pipelineStages.position }).from(pipelineStages).where(eq(pipelineStages.id, opp.stageId)).limit(1);
      if (current && current.position > target.position) return 'ahead';
    }
    const now = new Date();
    const status = target.kind === 'lost' ? 'lost' : 'open';
    const closing = status === 'lost' ? { status, lostReason: lostReason ?? DEFAULT_LOST_REASON, closedAt: now } : {};
    await tx.update(opportunities).set({ stageId: target.id, stageEnteredAt: now, updatedAt: now, ...closing }).where(eq(opportunities.id, opp.id));
    await tx.insert(stageHistory).values({ opportunityId: opp.id, fromStageId: opp.stageId, toStageId: target.id, userId: null, origin: 'automation' });
    await writeAudit(tx, { entityType: AUDIT, entityId: opp.id, field: 'stage_id', oldValue: opp.stageId, newValue: { stage_id: target.id, status }, source: 'automation' });
    await this.events?.emit(tx, { type: 'stage_changed', contactId, key: `stage_changed:${opp.id}:${target.id}:${now.getTime()}`, opportunityId: opp.id, pipelineId: opp.pipelineId, fromStageId: opp.stageId, toStageId: target.id, status });
    return status === 'lost' ? 'lost' : 'moved';
  }

  private async createByRule(tx: TenantTx, contactId: string, pipelineId: string, stageId: string): Promise<boolean> {
    const [contact] = await tx.select({ ownerId: contacts.ownerId }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    const ownerId = contact?.ownerId ?? null;
    const [row] = await tx.insert(opportunities).values({ pipelineId, stageId, contactId, amount: '0.00', ownerId, status: 'open', createdBy: null }).onConflictDoNothing().returning({ id: opportunities.id });
    if (!row) return false; // ya hay una abierta (una sola por contacto y pipeline)
    await tx.insert(stageHistory).values({ opportunityId: row.id, fromStageId: null, toStageId: stageId, userId: null, origin: 'automation' });
    await writeAudit(tx, { entityType: AUDIT, entityId: row.id, newValue: { contact_id: contactId, pipeline_id: pipelineId, stage_id: stageId, amount: '0.00', owner_id: ownerId }, source: 'automation' });
    await this.events?.emit(tx, { type: 'opportunity_created', contactId, key: `opportunity_created:${row.id}`, opportunityId: row.id, pipelineId, stageId });
    return true;
  }

  /**
   * Un formulario público trae un lead (M9.1, ADR-09/54): abre una oportunidad en el pipeline y la etapa del formulario (sin ellos, el primer pipeline y su primera etapa abierta) para el contacto, con su historial
   * (origen `system`) y auditoría con origen `api`. Si el contacto YA tiene una oportunidad abierta en ese pipeline no hace nada (no duplica ni mueve lo que una persona ya trabaja). Devuelve la oportunidad
   * creada o null. Dentro de la transacción de quien llama.
   */
  async openForLead(tx: TenantTx, input: { contactId: string; pipelineId: string | null; stageId: string | null; ownerId: string | null }): Promise<string | null> {
    await this.pipelinesSvc.ensureDefault(tx);
    const pipeline = await this.pipelineFor(tx, input.pipelineId ?? undefined);
    const [open] = await tx.select({ id: opportunities.id }).from(opportunities).where(and(eq(opportunities.pipelineId, pipeline.id), eq(opportunities.contactId, input.contactId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt))).limit(1);
    if (open) return null;
    const stage = await this.openStageFor(tx, pipeline.id, input.stageId ?? undefined);
    const [row] = await tx.insert(opportunities).values({ pipelineId: pipeline.id, stageId: stage.id, contactId: input.contactId, amount: '0.00', ownerId: input.ownerId, status: 'open', createdBy: null }).returning({ id: opportunities.id });
    await tx.insert(stageHistory).values({ opportunityId: row!.id, fromStageId: null, toStageId: stage.id, userId: null, origin: 'system' });
    await writeAudit(tx, { entityType: AUDIT, entityId: row!.id, newValue: { contact_id: input.contactId, pipeline_id: pipeline.id, stage_id: stage.id, amount: '0.00', owner_id: input.ownerId }, source: 'api' });
    await this.events?.emit(tx, { type: 'opportunity_created', contactId: input.contactId, key: `opportunity_created:${row!.id}`, opportunityId: row!.id, pipelineId: pipeline.id, stageId: stage.id });
    return row!.id;
  }

  async list(scope: ContactScope, q: ListOpportunitiesQuery): Promise<{ items: OpportunityView[]; next_cursor: string | null }> {
    const sc = this.scope(scope);
    const dates = await this.contactsSvc.dateContext(); // la zona es de identidad: se lee antes de la transacción
    const page = await this.db.withTenant(async (tx) => {
      const where = [...this.where(sc, q, dates)];
      if (q.pipeline) where.push(eq(opportunities.pipelineId, q.pipeline));
      if (q.stage) where.push(eq(opportunities.stageId, q.stage));
      if (q.cursor) {
        const c = this.decode(q.cursor);
        where.push(sql`(${opportunities.stageEnteredAt}, ${opportunities.id}) < (${c.t}::timestamptz, ${c.i}::uuid)`);
      }
      const rows = await tx
        .select({ row: opportunities, key: sql<string>`${opportunities.stageEnteredAt}::text` })
        .from(opportunities)
        .innerJoin(contacts, and(eq(contacts.organizationId, opportunities.organizationId), eq(contacts.id, opportunities.contactId)))
        .where(and(...where))
        .orderBy(desc(opportunities.stageEnteredAt), desc(opportunities.id))
        .limit(q.limit + 1);
      const rest = rows.slice(0, q.limit);
      const last = rest.at(-1);
      return { rows: rest.map((r) => r.row), contacts: await this.contactCards(tx, rest.map((r) => r.row.contactId)), next: rows.length > q.limit && last ? Buffer.from(JSON.stringify({ t: last.key, i: last.row.id })).toString('base64url') : null };
    });
    return { items: await this.views(page.rows, page.contacts), next_cursor: page.next };
  }

  /** Cuántas oportunidades y cuánto valen en cada etapa del pipeline, con los mismos filtros del tablero. */
  async summary(scope: ContactScope, pipelineId: string, q: SummaryQuery): Promise<{ items: StageSummary[] }> {
    const sc = this.scope(scope);
    const dates = await this.contactsSvc.dateContext();
    return this.db.withTenant(async (tx) => {
      const [p] = await tx.select({ id: pipelines.id }).from(pipelines).where(and(eq(pipelines.id, pipelineId), isNull(pipelines.deletedAt))).limit(1);
      if (!p) throw new NotFoundError();
      const rows = await tx
        .select({ stageId: opportunities.stageId, n: sql<number>`count(*)::int`, total: sql<string>`coalesce(sum(${opportunities.amount}), 0)::text` })
        .from(opportunities)
        .innerJoin(contacts, and(eq(contacts.organizationId, opportunities.organizationId), eq(contacts.id, opportunities.contactId)))
        .where(and(...this.where(sc, q, dates), eq(opportunities.pipelineId, pipelineId)))
        .groupBy(opportunities.stageId);
      return { items: rows.map((r) => ({ stage_id: r.stageId, count: r.n, total: Number(r.total).toFixed(2) })) };
    });
  }

  async get(scope: ContactScope, id: string): Promise<OpportunityDetail> {
    const sc = this.scope(scope);
    const found = await this.db.withTenant(async (tx) => {
      const row = await this.visibleById(tx, sc, id);
      return { row, contacts: await this.contactCards(tx, [row.contactId]), history: await this.history(tx, id) };
    });
    return this.detail(found.row, found.contacts, found.history);
  }

  async create(scope: ContactScope, input: CreateOpportunityDto): Promise<OpportunityDetail> {
    const sc = this.scope(scope);
    const requestedOwner = await this.ownerFor(sc, input.owner_id);
    const out = await this.db
      .withTenant(async (tx) => {
        const contact = await this.contactsSvc.visibleContactIn(tx, scope, input.contact_id);
        await this.pipelinesSvc.ensureDefault(tx);
        const pipeline = await this.pipelineFor(tx, input.pipeline_id);
        const stage = await this.openStageFor(tx, pipeline.id, input.stage_id);
        const owner = sc.viewAll ? (requestedOwner === undefined ? contact.ownerId : requestedOwner) : sc.userId;
        const [row] = await tx
          .insert(opportunities)
          .values({ pipelineId: pipeline.id, stageId: stage.id, contactId: contact.id, amount: input.amount ?? '0.00', ownerId: owner, status: 'open', createdBy: sc.userId })
          .returning();
        await tx.insert(stageHistory).values({ opportunityId: row!.id, fromStageId: null, toStageId: stage.id, userId: sc.userId, origin: 'manual' });
        await writeAudit(tx, { entityType: AUDIT, entityId: row!.id, newValue: { contact_id: contact.id, pipeline_id: pipeline.id, stage_id: stage.id, amount: row!.amount, owner_id: owner }, source: 'manual' });
        await this.events?.emit(tx, { type: 'opportunity_created', contactId: contact.id, key: `opportunity_created:${row!.id}`, opportunityId: row!.id, pipelineId: pipeline.id, stageId: stage.id });
        return { row: row!, contacts: await this.contactCards(tx, [contact.id]), history: await this.history(tx, row!.id) };
      })
      .catch((e: unknown) => {
        throw this.openExists(e) ?? e;
      });
    return this.detail(out.row, out.contacts, out.history);
  }

  async update(scope: ContactScope, id: string, input: UpdateOpportunityDto): Promise<OpportunityDetail> {
    const sc = this.scope(scope);
    const owner = input.owner_id === undefined || (await this.keepsAiOwner(sc, id, input.owner_id)) ? undefined : await this.ownerFor(sc, input.owner_id);
    const out = await this.db.withTenant(async (tx) => {
      const cur = await this.lock(tx, sc, id);
      const set: Partial<typeof opportunities.$inferInsert> = {};
      const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
      if (input.amount !== undefined && input.amount !== Number(cur.amount).toFixed(2)) {
        set.amount = input.amount;
        changes.push({ field: 'amount', oldValue: cur.amount, newValue: input.amount });
      }
      if (owner !== undefined && owner !== cur.ownerId) {
        set.ownerId = owner;
        changes.push({ field: 'owner_id', oldValue: cur.ownerId, newValue: owner });
      }
      const row = changes.length === 0 ? cur : (await tx.update(opportunities).set({ ...set, updatedAt: new Date() }).where(eq(opportunities.id, id)).returning())[0]!;
      for (const c of changes) await writeAudit(tx, { entityType: AUDIT, entityId: id, field: c.field, oldValue: c.oldValue, newValue: c.newValue, source: 'manual' });
      return { row, contacts: await this.contactCards(tx, [row.contactId]), history: await this.history(tx, id) };
    });
    return this.detail(out.row, out.contacts, out.history);
  }

  /**
   * Mueve la oportunidad a otra etapa de SU pipeline. A «perdida» exige el motivo; salir de «ganada» o «perdida» la reabre (la venta, cuando exista, no se borra).
   * Mover a la etapa donde ya está no hace nada. Una etapa oculta no recibe oportunidades.
   */
  async move(scope: ContactScope, id: string, input: MoveOpportunityDto): Promise<OpportunityDetail> {
    const sc = this.scope(scope);
    const out = await this.db
      .withTenant(async (tx) => {
        const cur = await this.lock(tx, sc, id);
        const [target] = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.id, input.stage_id), isNull(pipelineStages.deletedAt))).limit(1);
        if (!target || target.pipelineId !== cur.pipelineId) throw bad('stage_id', 'invalid_stage', 'La etapa debe ser de este pipeline');
        if (target.id === cur.stageId) return { row: cur, contacts: await this.contactCards(tx, [cur.contactId]), history: await this.history(tx, id) };
        if (target.isHidden) throw new ConflictError('STAGE_HIDDEN', 'La etapa está oculta: muéstrala para mover oportunidades a ella');
        if (target.kind === 'lost' && !input.lost_reason) throw bad('lost_reason', 'required', 'Escribe el motivo de la pérdida');
        const now = new Date();
        const kind = target.kind as 'open' | 'won' | 'lost';
        const [row] = await tx
          .update(opportunities)
          .set({ stageId: target.id, status: kind, lostReason: kind === 'lost' ? input.lost_reason! : null, closedAt: kind === 'open' ? null : now, stageEnteredAt: now, updatedAt: now })
          .where(eq(opportunities.id, id))
          .returning();
        await tx.insert(stageHistory).values({ opportunityId: id, fromStageId: cur.stageId, toStageId: target.id, userId: sc.userId, origin: 'manual' });
        await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'stage_id', oldValue: cur.stageId, newValue: { stage_id: target.id, status: kind }, source: 'manual' });
        await this.events?.emit(tx, { type: 'stage_changed', contactId: cur.contactId, key: `stage_changed:${id}:${target.id}:${now.getTime()}`, opportunityId: id, pipelineId: cur.pipelineId, fromStageId: cur.stageId, toStageId: target.id, status: kind });
        return { row: row!, contacts: await this.contactCards(tx, [row!.contactId]), history: await this.history(tx, id) };
      })
      .catch((e: unknown) => {
        throw this.openExists(e) ?? e;
      });
    return this.detail(out.row, out.contacts, out.history);
  }

  /** Borrado lógico. */
  async remove(scope: ContactScope, id: string): Promise<{ id: string; deleted: true }> {
    const sc = this.scope(scope);
    return this.db.withTenant(async (tx) => {
      await this.lock(tx, sc, id);
      const now = new Date();
      await tx.update(opportunities).set({ deletedAt: now, updatedAt: now }).where(eq(opportunities.id, id));
      await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'deleted', oldValue: false, newValue: { deleted: true }, source: 'manual' });
      return { id, deleted: true as const };
    });
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** Condiciones comunes del listado y del resumen: vigentes, alcance de la persona y filtros. */
  private where(sc: Scope, f: Filters, dates?: DateContext): SQL[] {
    const w: SQL[] = [isNull(opportunities.deletedAt), isNull(contacts.deletedAt)];
    if (dates) {
      for (const [column, range] of [
        [opportunities.createdAt, resolveDateFilter({ preset: f.created_preset, from: f.created_from, to: f.created_to }, dates.zone, dates.now)],
        [opportunities.stageEnteredAt, resolveDateFilter({ preset: f.entered_preset, from: f.entered_from, to: f.entered_to }, dates.zone, dates.now)],
      ] as const) {
        if (range.from) w.push(gte(column, range.from));
        if (range.to) w.push(lt(column, range.to));
      }
    }
    if (!sc.viewAll) w.push(eq(opportunities.ownerId, sc.userId));
    if (f.contact) w.push(eq(opportunities.contactId, f.contact));
    if (f.status) w.push(eq(opportunities.status, f.status));
    if (f.owner === 'me') w.push(eq(opportunities.ownerId, sc.userId));
    else if (f.owner === 'none') w.push(isNull(opportunities.ownerId));
    else if (f.owner) w.push(eq(opportunities.ownerId, f.owner));
    if (f.source) w.push(eq(contacts.source, f.source));
    if (f.follow_up) {
      const inState = f.follow_up === 'any' ? sql`afc.status IN ('active', 'paused')` : sql`afc.status = ${f.follow_up}`;
      w.push(sql`EXISTS (SELECT 1 FROM agent_follow_up_chains afc JOIN conversations cv ON cv.organization_id = afc.organization_id AND cv.id = afc.conversation_id WHERE afc.organization_id = ${contacts.organizationId} AND afc.contact_id = ${contacts.id} AND afc.is_current AND ${inState} AND cv.status <> 'closed' AND cv.deleted_at IS NULL)`);
    }
    if (f.min !== undefined) w.push(sql`${opportunities.amount} >= ${f.min}`);
    for (const t of f.tag ?? []) w.push(sql`EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.organization_id = ${contacts.organizationId} AND ct.contact_id = ${contacts.id} AND ct.tag_id = ${t}::uuid)`);
    if (f.q) {
      const digits = f.q.replace(/\D/g, '');
      const phone = digits.length >= 3 ? sql` OR EXISTS (SELECT 1 FROM contact_phones cp WHERE cp.organization_id = ${contacts.organizationId} AND cp.contact_id = ${contacts.id} AND cp.deleted_at IS NULL AND cp.e164 LIKE ${`%${digits}%`})` : sql``;
      w.push(sql`(${contacts.name} ILIKE ${like(f.q)} ESCAPE '\\' OR ${contacts.email} ILIKE ${like(f.q)} ESCAPE '\\'${phone})`);
    }
    return w;
  }

  private async visibleById(tx: TenantTx, sc: Scope, id: string): Promise<OppRow> {
    const [row] = await tx
      .select({ row: opportunities })
      .from(opportunities)
      .innerJoin(contacts, and(eq(contacts.organizationId, opportunities.organizationId), eq(contacts.id, opportunities.contactId)))
      .where(and(eq(opportunities.id, id), ...this.where(sc, {})))
      .limit(1);
    if (!row) throw new NotFoundError();
    return row.row;
  }

  private async lock(tx: TenantTx, sc: Scope, id: string): Promise<OppRow> {
    await this.visibleById(tx, sc, id);
    const [row] = await tx.select().from(opportunities).where(and(eq(opportunities.id, id), isNull(opportunities.deletedAt))).for('update').limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  /** ADR-101: el formulario reenvía al responsable actual; si es un agente de IA se deja como está. */
  private async keepsAiOwner(sc: Scope, id: string, requested: string | null): Promise<boolean> {
    if (!sc.viewAll || requested === null) return false;
    return this.db.withTenant(async (tx) => (await this.lock(tx, sc, id)).ownerId === requested && (await isAgentSeat(tx, requested)));
  }

  /** Responsable pedido: sin `view_all`, solo uno mismo; con él, una persona que pueda recibir trabajo (identidad: se consulta FUERA de la transacción). */
  private async ownerFor(sc: Scope, requested: string | null | undefined): Promise<string | null | undefined> {
    if (requested === undefined) return undefined;
    if (!sc.viewAll) {
      if (requested !== sc.userId) throw new ForbiddenError('OWNER_NOT_ALLOWED', 'Solo puedes asignarte oportunidades a ti');
      return requested;
    }
    if (requested !== null && !(await this.members.canBeAssigned(requested))) throw bad('owner_id', 'invalid_owner', 'Esa persona no puede recibir oportunidades');
    return requested;
  }

  private async pipelineFor(tx: TenantTx, id: string | undefined): Promise<typeof pipelines.$inferSelect> {
    const [p] = await tx
      .select()
      .from(pipelines)
      .where(and(isNull(pipelines.deletedAt), id ? eq(pipelines.id, id) : sql`true`))
      .orderBy(asc(pipelines.position), asc(pipelines.id))
      .limit(1);
    if (!p) throw id ? bad('pipeline_id', 'invalid_pipeline', 'Ese pipeline no existe') : new NotFoundError();
    return p;
  }

  /** La etapa pedida (abierta, visible y de ese pipeline) o, sin pedirla, la primera abierta visible. */
  private async openStageFor(tx: TenantTx, pipelineId: string, requested: string | undefined): Promise<StageRow> {
    const stages = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.pipelineId, pipelineId), isNull(pipelineStages.deletedAt))).orderBy(asc(pipelineStages.position), asc(pipelineStages.id));
    if (requested) {
      const s = stages.find((x) => x.id === requested);
      if (!s) throw bad('stage_id', 'invalid_stage', 'La etapa debe ser de este pipeline');
      if (s.kind !== 'open') throw bad('stage_id', 'invalid_stage', 'Una oportunidad nueva empieza en una etapa abierta');
      if (s.isHidden) throw bad('stage_id', 'invalid_stage', 'La etapa está oculta');
      return s;
    }
    const first = stages.find((s) => s.kind === 'open' && !s.isHidden) ?? stages.find((s) => s.kind === 'open');
    if (!first) throw new NotFoundError();
    return first;
  }

  /** Contacto, teléfono principal, origen y etiquetas de estas oportunidades (para tarjetas y panel). */
  private async contactCards(tx: TenantTx, ids: readonly string[]): Promise<Map<string, OpportunityContact>> {
    const unique = [...new Set(ids)];
    const out = new Map<string, OpportunityContact>();
    if (unique.length === 0) return out;
    const rows = await tx.select({ id: contacts.id, name: contacts.name, email: contacts.email, source: contacts.source }).from(contacts).where(inArray(contacts.id, unique));
    const phones = await tx
      .select({ contactId: contactPhones.contactId, e164: contactPhones.e164 })
      .from(contactPhones)
      .where(and(inArray(contactPhones.contactId, unique), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true)));
    const tags = await this.systemTags.forContacts(tx, unique);
    const followUps = await followUpSummaries(tx, unique);
    const qualified = await qualificationSummaries(tx, unique);
    const phoneOf = new Map(phones.map((p) => [p.contactId, p.e164]));
    for (const r of rows) out.set(r.id, { id: r.id, name: r.name, email: r.email, phone: phoneOf.get(r.id) ?? null, source: r.source, tags: tags.get(r.id) ?? [], follow_up: followUps.get(r.id) ?? null, qualification: qualified.get(r.id) ?? null });
    return out;
  }

  private async history(tx: TenantTx, opportunityId: string) {
    const rows = await tx.select().from(stageHistory).where(eq(stageHistory.opportunityId, opportunityId)).orderBy(desc(stageHistory.at), desc(stageHistory.id));
    const stageIds = [...new Set(rows.flatMap((r) => (r.fromStageId ? [r.fromStageId, r.toStageId] : [r.toStageId])))];
    const names = stageIds.length > 0 ? await tx.select({ id: pipelineStages.id, name: pipelineStages.name }).from(pipelineStages).where(inArray(pipelineStages.id, stageIds)) : [];
    return { rows, names: new Map(names.map((n) => [n.id, n.name])) };
  }

  private async views(rows: readonly OppRow[], cards: Map<string, OpportunityContact>): Promise<OpportunityView[]> {
    const labels = await this.members.labels(rows.flatMap((r) => (r.ownerId ? [r.ownerId] : [])));
    return rows.map((r) => this.view(r, cards, labels));
  }

  private view(r: OppRow, cards: Map<string, OpportunityContact>, labels: Map<string, { id: string; name: string }>): OpportunityView {
    return {
      id: r.id,
      pipeline_id: r.pipelineId,
      stage_id: r.stageId,
      status: r.status as OpportunityView['status'],
      amount: Number(r.amount).toFixed(2),
      currency: r.currency,
      owner: r.ownerId ? (labels.get(r.ownerId) ?? { id: r.ownerId, name: 'Persona desconocida' }) : null,
      lost_reason: r.lostReason,
      closed_at: r.closedAt ? r.closedAt.toISOString() : null,
      stage_entered_at: r.stageEnteredAt.toISOString(),
      created_at: r.createdAt.toISOString(),
      contact: cards.get(r.contactId) ?? { id: r.contactId, name: 'Contacto', email: null, phone: null, source: 'manual', tags: [], follow_up: null, qualification: null },
    };
  }

  private async detail(row: OppRow, cards: Map<string, OpportunityContact>, h: Awaited<ReturnType<OpportunitiesService['history']>>): Promise<OpportunityDetail> {
    const labels = await this.members.labels([...(row.ownerId ? [row.ownerId] : []), ...h.rows.flatMap((r) => (r.userId ? [r.userId] : []))]);
    const stage = (id: string) => ({ id, name: h.names.get(id) ?? 'Etapa' });
    return {
      ...this.view(row, cards, labels),
      history: h.rows.map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        from_stage: r.fromStageId ? stage(r.fromStageId) : null,
        to_stage: stage(r.toStageId),
        user: r.userId ? (labels.get(r.userId) ?? { id: r.userId, name: 'Persona desconocida' }) : null,
        origin: r.origin,
      })),
    };
  }

  private decode(raw: string): { t: string; i: string } {
    try {
      const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { t?: unknown; i?: unknown };
      if (typeof c.t === 'string' && typeof c.i === 'string' && TS_TEXT.test(c.t) && UUID_TEXT.test(c.i)) return { t: c.t, i: c.i };
    } catch {
      /* cae al error de abajo */
    }
    throw bad('cursor', 'invalid_cursor', 'El cursor no es válido');
  }

  private openExists(e: unknown): ConflictError | undefined {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    return cause?.code === '23505' && cause.constraint === 'opportunities_one_open_uq' ? new ConflictError('OPPORTUNITY_OPEN_EXISTS', 'Este contacto ya tiene una oportunidad abierta en ese pipeline') : undefined;
  }

  private scope(s: ContactScope): Scope {
    const userId = TenantContext.current().userId;
    if (!userId) throw new ForbiddenError();
    return { userId, viewAll: s.viewAll };
  }
}
