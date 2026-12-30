import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import {
  agentFollowUpFiles,
  agentFollowUpChains,
  agentFollowUpRuns,
  agentFollowUps,
  agentFollowUpSteps,
  agentFollowUpStepTemplates,
  agents,
  aiConversationState,
  automations,
  channelAccounts,
  contacts,
  conversations,
  Database,
  messageAttachments,
  messages,
  opportunities,
  pipelineStages,
  type TenantTx, noHeldPending, hasHeldPending } from '../../db';
import { AppError } from '../../errors';
import { TenantContext } from '../../tenant';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { AgentReplyBus, AgentRuntimeService, AgentTurnService, type AgentReplyEvent } from '../ai';
import { writeAudit } from '../audit';
import { AttachmentsService } from '../attachments';
import { AutomationEnqueueService } from '../automations';
import { FOLLOW_UP_NOTE, followUpNoteText, type FollowUpNote } from '../conversations';
import { windowOf } from '../inbox';
import { MessageVariablesService } from '../message-variables';
import { OrgDirectoryService, type OrgDirectory } from '../organizations';
import { AiLimitsService } from '../platform';
import { resolveQuickReply, type ResolveContext } from '../quick-replies';
import { RealtimeService } from '../realtime';
import { SendAlertsService } from '../send-alerts';
import { SendLimitsService } from '../send-limits';
import { isOpenAt, nextOpenAt, SlaService } from '../sla';
import { renderedText, TemplatesService } from '../templates';
import {
  cancelReason,
  dueAt,
  ENDS_CHAIN,
  FILE_UNASSIGNED_TTL_MS,
  LEASE_MS,
  outsideWindow,
  planParts,
  RETRY_MS,
  RUN_BATCH,
  SCENARIO,
  shouldStartChain,
  type CancelReason,
  type SkipReason,
  type Snapshot,
} from './follow-up-rules';
import { FollowUpStateService } from './follow-up-state.service';

/** Lo que hace falta de la conversación para decidir y para escribir el mensaje (se lee UNA vez bajo bloqueo). */
interface Loaded {
  run: typeof agentFollowUpRuns.$inferSelect;
  conv: { id: string; status: string; deletedAt: Date | null; ownerId: string | null; queueId: string | null; lastInboundAt: Date | null; channelAccountId: string; contactId: string };
  channel: { provider: string; status: string };
  contactName: string;
  consent: string;
  agentName: string;
  step: typeof agentFollowUpSteps.$inferSelect | null;
  snapshot: Snapshot;
  /** ADR-87: de dónde viene la cadena de este paso. */
  origin: 'auto' | 'manual' | 'form' | 'stage';
  /** La secuencia con la que corre la cadena (ADR-99: puede ser la de una etapa del pipeline). */
  followUpId: string | null;
  stageName: string | null;
}

/** Cuántas cadenas activas se ponen al día por pasada y por empresa. */
const RECONCILE_BATCH = 200;

type Outcome = 'sent' | 'cancelled' | 'skipped' | 'postponed' | 'retry';

/**
 * Motivos por los que un paso omitido pide que una persona actúe (nota en la conversación y tarea). Los que son de toda la empresa —sin créditos, tope del día, conexión caída— no: llenarían la lista
 * de tareas y tienen su propio aviso.
 */
const NEEDS_PERSON: Partial<Record<SkipReason, string>> = {
  window_closed: 'Pasaron más de 24 h desde el último mensaje del cliente y el paso no tiene plantilla para esta conexión.',
  missing_variable: 'Falta un dato del contacto que el mensaje necesita.',
  template_unavailable: 'La plantilla del paso ya no está disponible.',
  ai_unavailable: 'La IA no pudo escribir el mensaje.',
  empty_reply: 'La IA no escribió ningún mensaje.',
  attachment_unavailable: 'Falta uno de sus archivos.',
  attachment_infected: 'El antivirus bloqueó uno de sus archivos.',
};

/** La orden que se le da al modelo para escribir un seguimiento (va como instrucción de sistema, nunca como mensaje del cliente). */
const GUIDANCE =
  'El cliente no ha respondido a tu último mensaje. Escribe UN solo mensaje breve, amable y natural para retomar la conversación, sin presionar. No repitas lo que ya dijiste, no te presentes de nuevo y no inventes datos del negocio. Si hay algo concreto pendiente (una pregunta, una cita), recuérdalo con tacto.';

/** ADR-99: la orden para el primer contacto de una secuencia de etapa. */
const stageGuidance = (stage: string): string =>
  `La oportunidad de este cliente está en la etapa «${stage}» del proceso de venta. Escribe UN solo mensaje breve, amable y natural acorde a esa etapa y a la conversación. No menciones el nombre de la etapa, no repitas lo que ya dijiste, no te presentes de nuevo y no inventes datos del negocio.`;

/**
 * El motor de los seguimientos automáticos (v11 S5, ADR-68). `arm` arma la cadena cuando el agente responde y sigue atendiendo (se registra en `AgentReplyBus`); `runDue` (la tarea periódica) resuelve los
 * pasos que ya les toca: antes de CADA envío, bajo el bloqueo de la conversación, comprueba otra vez que siga haciendo falta (el cliente pudo responder un instante antes), respeta el horario de la cola, la
 * ventana de 24 h, los créditos y el tope diario, y deja constancia de cada desenlace con su motivo. El mensaje sale como `ai` (no cuenta como respuesta humana ni detiene el SLA).
 */
@Injectable()
export class FollowUpRunnerService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AgentReplyBus) private readonly bus: AgentReplyBus,
    @Inject(AgentTurnService) private readonly turns: AgentTurnService,
    @Inject(AgentRuntimeService) private readonly runtime: AgentRuntimeService,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(AutomationEnqueueService) private readonly enqueue: AutomationEnqueueService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(AiLimitsService) private readonly limits: AiLimitsService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(FollowUpStateService) private readonly state: FollowUpStateService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(MessageVariablesService) private readonly variables: MessageVariablesService,
    @Inject(SendAlertsService) private readonly alerts: SendAlertsService,
    @Inject(SendLimitsService) private readonly sendLimits: SendLimitsService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.bus.subscribe((tx, e) => this.arm(tx, e));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  // ------------------------------------------------------------------ armar

  /** El agente respondió y sigue atendiendo: si el escenario está activo y este mensaje del cliente aún no tuvo su cadena, se programa el paso 1. Corre DENTRO de la transacción del agente. */
  async arm(tx: TenantTx, e: AgentReplyEvent): Promise<void> {
    const [fu] = await tx.select({ id: agentFollowUps.id, autoStart: agentFollowUps.autoStart }).from(agentFollowUps).where(and(eq(agentFollowUps.agentId, e.agentId), eq(agentFollowUps.scenario, SCENARIO), eq(agentFollowUps.enabled, true))).limit(1);
    // ADR-87: con «arrancar sola» apagado la secuencia solo se usa cuando una persona la activa en una conversación
    if (!fu || !fu.autoStart) return;
    const [first] = await tx.select({ delay: agentFollowUpSteps.delayMinutes }).from(agentFollowUpSteps).where(and(eq(agentFollowUpSteps.followUpId, fu.id), eq(agentFollowUpSteps.position, 1))).limit(1);
    if (!first) return;
    const [total] = await tx.select({ n: sql<number>`count(*)::int` }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, fu.id));
    const [conv] = await tx.select({ lastInboundAt: conversations.lastInboundAt, ownerId: conversations.ownerId, status: conversations.status, contactId: conversations.contactId }).from(conversations).where(eq(conversations.id, e.conversationId)).limit(1);
    if (!conv || conv.status === 'closed') return;
    // ADR-99: mientras corre la secuencia de una etapa, manda ella
    const [current] = await tx.select({ origin: agentFollowUpChains.origin, status: agentFollowUpChains.status }).from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, e.conversationId), eq(agentFollowUpChains.isCurrent, true))).limit(1);
    if (current?.origin === 'stage' && (current.status === 'active' || current.status === 'paused')) return;
    const chains = await tx.select({ at: agentFollowUpRuns.chainInboundAt }).from(agentFollowUpRuns).where(and(eq(agentFollowUpRuns.conversationId, e.conversationId), eq(agentFollowUpRuns.scenario, SCENARIO)));
    if (!shouldStartChain({ lastInboundAt: conv.lastInboundAt, existingChainInboundAts: chains.map((c) => c.at) })) return;
    const now = new Date();
    // Una cadena anterior que siguiera pendiente ya no aplica (el cliente volvió a escribir)
    await tx.update(agentFollowUpRuns).set({ status: 'cancelled', reason: 'superseded', processedAt: now, processingStartedAt: null, updatedAt: now }).where(and(eq(agentFollowUpRuns.conversationId, e.conversationId), eq(agentFollowUpRuns.status, 'pending')));
    // ADR-87: la cadena como dato (la lista, los filtros y las reglas la consultan); sus pasos son las filas de `agent_follow_up_runs`
    const due = dueAt(e.sentAt, first.delay);
    const chainId = await this.state.startChain(tx, { conversationId: e.conversationId, contactId: conv.contactId, agentId: e.agentId, followUpId: fu.id, origin: 'auto', activatedBy: null, totalSteps: total?.n ?? 1, silenceKind: 'stopped_replying', chainInboundAt: conv.lastInboundAt!, nextSendAt: due, startedAt: now });
    await tx
      .insert(agentFollowUpRuns)
      .values({ agentId: e.agentId, conversationId: e.conversationId, scenario: SCENARIO, chainId, chainInboundAt: conv.lastInboundAt!, anchorAt: e.sentAt, ownerId: conv.ownerId, stepPosition: 1, dueAt: due })
      .onConflictDoNothing();
  }

  // ------------------------------------------------------------------ limpieza de archivos (v15)

  /**
   * Vence los archivos de seguimiento que ya no hacen falta —subidos hace más de 24 h y sin asignar a un paso, o de un agente borrado— y borra del almacenamiento el objeto de los vencidos (quitados de un paso
   * también). Lo ya enviado a clientes no se toca: cada envío tiene su propia copia. Devuelve cuántos objetos borró.
   */
  async cleanupFiles(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - FILE_UNASSIGNED_TTL_MS);
    await this.db.withTenant(async (tx) => {
      await tx.update(agentFollowUpFiles).set({ state: 'expired', updatedAt: now }).where(and(eq(agentFollowUpFiles.state, 'ready'), isNull(agentFollowUpFiles.stepPosition), lt(agentFollowUpFiles.createdAt, cutoff)));
      await tx
        .update(agentFollowUpFiles)
        .set({ state: 'expired', stepPosition: null, updatedAt: now })
        .where(and(eq(agentFollowUpFiles.state, 'ready'), sql`${agentFollowUpFiles.followUpId} IN (SELECT f.id FROM ${agentFollowUps} f JOIN ${agents} a ON a.id = f.agent_id AND a.organization_id = f.organization_id WHERE a.deleted_at IS NOT NULL)`));
    });
    const gone = await this.db.withTenant((tx) =>
      tx.select({ id: agentFollowUpFiles.id, key: agentFollowUpFiles.storageKey }).from(agentFollowUpFiles).where(and(eq(agentFollowUpFiles.state, 'expired'), sql`${agentFollowUpFiles.storageKey} IS NOT NULL`)).orderBy(asc(agentFollowUpFiles.updatedAt)).limit(50),
    );
    for (const g of gone) {
      await this.files.remove(g.key!);
      await this.db.withTenant((tx) => tx.update(agentFollowUpFiles).set({ storageKey: null, updatedAt: now }).where(eq(agentFollowUpFiles.id, g.id)));
    }
    return gone.length;
  }

  // ------------------------------------------------------------------ la tarea

  /** Una pasada de la tarea para la empresa del contexto: toma los pasos que ya les toca (con arrendamiento) y resuelve cada uno. Devuelve cuántos tocó. */
  async runDue(now: Date): Promise<number> {
    const reconciled = await this.reconcile(now);
    const dir = await this.directory.current(); // identidad: ANTES de la transacción de negocio
    const cutoff = new Date(now.getTime() - LEASE_MS);
    const ids = await this.db.withTenant(async (tx) => {
      const rows = await tx
        .select({ id: agentFollowUpRuns.id })
        .from(agentFollowUpRuns)
        .where(and(eq(agentFollowUpRuns.status, 'pending'), lte(agentFollowUpRuns.dueAt, now), sql`NOT EXISTS (SELECT 1 FROM agent_follow_up_chains ch WHERE ch.organization_id = ${agentFollowUpRuns.organizationId} AND ch.id = ${agentFollowUpRuns.chainId} AND ch.status = 'paused')`, or(isNull(agentFollowUpRuns.processingStartedAt), lt(agentFollowUpRuns.processingStartedAt, cutoff)), noHeldPending(sql`${agentFollowUpRuns.organizationId}`, sql`${agentFollowUpRuns.conversationId}`)))
        .orderBy(asc(agentFollowUpRuns.dueAt))
        .limit(RUN_BATCH)
        .for('update', { skipLocked: true });
      if (rows.length > 0) await tx.update(agentFollowUpRuns).set({ processingStartedAt: now }).where(inArray(agentFollowUpRuns.id, rows.map((r) => r.id)));
      return rows.map((r) => r.id);
    });
    let touched = 0;
    for (const id of ids) {
      try {
        if ((await this.processOne(id, now, dir)) !== 'retry') touched += 1;
      } catch (e) {
        this.log.error({ err: e instanceof Error ? e.message : 'desconocido', run_id: id }, 'un seguimiento falló y se reintentará');
        await this.db.withTenant((tx) => tx.update(agentFollowUpRuns).set({ processingStartedAt: null, dueAt: new Date(now.getTime() + RETRY_MS), updatedAt: now }).where(and(eq(agentFollowUpRuns.id, id), eq(agentFollowUpRuns.status, 'pending')))).catch(() => undefined);
      }
    }
    return touched + reconciled;
  }

  /**
   * Pone al día las cadenas ACTIVAS cuyo paso todavía no vence (ADR-87): lo que ya no hace falta (una persona escribió, se revocó el consentimiento, la conversación se finalizó, el agente se desvinculó…) se cancela
   * ahora y no cuando el paso venza, así la lista y los filtros nunca muestran un seguimiento que ya no va a salir. Las cadenas pausadas no se tocan. Devuelve cuántas cerró.
   */
  async reconcile(now: Date): Promise<number> {
    const ids = await this.db.withTenant((tx) =>
      tx
        .select({ id: agentFollowUpRuns.id })
        .from(agentFollowUpRuns)
        .where(and(eq(agentFollowUpRuns.status, 'pending'), gt(agentFollowUpRuns.dueAt, now), sql`EXISTS (SELECT 1 FROM agent_follow_up_chains ch WHERE ch.organization_id = ${agentFollowUpRuns.organizationId} AND ch.id = ${agentFollowUpRuns.chainId} AND ch.status = 'active')`))
        .orderBy(asc(agentFollowUpRuns.dueAt))
        .limit(RECONCILE_BATCH),
    );
    let closed = 0;
    for (const { id } of ids) {
      try {
        const done = await this.db.withTenant(async (tx) => {
          const l = await this.load(tx, id, true);
          if (!l || l.run.status !== 'pending') return false;
          const reason = cancelReason({ chainInboundAt: l.run.chainInboundAt, ownerId: l.run.ownerId, origin: l.origin }, l.snapshot);
          if (!reason) return false;
          await this.resolve(tx, l, 'cancelled', reason, now, true);
          if (l.conv) this.realtime.touchHere(l.conv.id, {});
          return true;
        });
        if (done) closed += 1;
      } catch (e) {
        this.log.error({ err: e instanceof Error ? e.message : 'desconocido', run_id: id }, 'no se pudo poner al día un seguimiento');
      }
    }
    return closed;
  }

  /** Resuelve UN paso en tres tiempos: (A) decidir bajo bloqueo, (B) escribir el texto fuera de la transacción (la IA tarda y cobra), (C) volver a comprobar y enviar bajo bloqueo. */
  private async processOne(id: string, now: Date, dir: OrgDirectory): Promise<Outcome> {
    const dailyMax = (await this.limits.resolve()).followUpsPerDay; // el tope lo fija el Súper Admin; se lee ANTES de abrir la transacción de la empresa
    // A) decidir
    const a = await this.db.withTenant(async (tx) => {
      const l = await this.load(tx, id);
      if (!l || l.run.status !== 'pending') return { kind: 'gone' as const };
      const reason = cancelReason({ chainInboundAt: l.run.chainInboundAt, ownerId: l.run.ownerId, origin: l.origin }, l.snapshot);
      if (reason) return { kind: 'cancel' as const, reason };
      // Horario de la cola: fuera de él se pospone al siguiente tramo abierto (también con el agente «a toda hora»)
      const cal = (await this.sla.calendars(tx, dir.timeZone)).forQueue(l.conv.queueId);
      if (!isOpenAt(cal, now)) {
        const next = nextOpenAt(cal, now);
        return { kind: 'postpone' as const, at: next ?? new Date(now.getTime() + 60 * 60_000) };
      }
      const step = l.step!;
      const stageName = l.stageName;
      const sendsMessage = step.mode !== 'none';
      // ADR-94: fuera de la ventana de 24 h sale la plantilla aprobada del paso para esta conexión; sin ella, se omite
      let fallback: { templateId: string; params: Record<string, string>; backup: { templateId: string; params: Record<string, string> } | null } | null = null;
      if (sendsMessage) {
        if (l.channel.status !== 'active') return { kind: 'skip' as const, reason: 'channel_unavailable' as SkipReason };
        // ADR-100: con el tope del contacto alcanzado el paso se deja para cuando vuelva a haber cupo (antes de gastar créditos)
        const capped = await this.sendLimits.check(tx, l.conv.contactId, now, { lock: false });
        if (capped) return { kind: 'capped' as const, at: capped.until, chainId: l.run.chainId };
        if (!windowOf(l.conv.lastInboundAt, now, l.channel.provider).open) {
          const chosen = await tx
            .select({ position: agentFollowUpStepTemplates.stepPosition, templateId: agentFollowUpStepTemplates.templateId, params: agentFollowUpStepTemplates.params, backupTemplateId: agentFollowUpStepTemplates.backupTemplateId, backupParams: agentFollowUpStepTemplates.backupParams })
            .from(agentFollowUpStepTemplates)
            .where(and(eq(agentFollowUpStepTemplates.followUpId, step.followUpId), eq(agentFollowUpStepTemplates.channelAccountId, l.conv.channelAccountId)));
          const plan = outsideWindow(step.position, chosen.map((c) => c.position));
          if (!plan.send) return { kind: 'skip' as const, reason: 'window_closed' as SkipReason, endsChain: plan.endsChain };
          const own = chosen.find((c) => c.position === step.position)!;
          fallback = { templateId: own.templateId, params: own.params, backup: own.backupTemplateId ? { templateId: own.backupTemplateId, params: own.backupParams } : null };
        }
        const [sent] = await tx.select({ n: sql<number>`count(*)::int` }).from(agentFollowUpRuns).where(and(eq(agentFollowUpRuns.status, 'sent'), gt(agentFollowUpRuns.processedAt, new Date(now.getTime() - 24 * 3_600_000))));
        if ((sent?.n ?? 0) >= dailyMax) return { kind: 'skip' as const, reason: 'daily_limit' as SkipReason };
      }
      // v15: los archivos del paso (solo los pasos de texto fijo los llevan). GoHighLevel es de solo texto: ese paso no puede salir
      const stepFiles = step.mode === 'fixed_text' && !fallback ? await tx.select().from(agentFollowUpFiles).where(and(eq(agentFollowUpFiles.followUpId, step.followUpId), eq(agentFollowUpFiles.stepPosition, step.position), eq(agentFollowUpFiles.state, 'ready'))).orderBy(asc(agentFollowUpFiles.sortOrder)) : [];
      if (stepFiles.length > 0 && l.channel.provider === 'ghl') return { kind: 'skip' as const, reason: 'channel_unavailable' as SkipReason };
      let history: Array<{ role: 'user' | 'assistant'; text: string }> = [];
      if (step.mode === 'ai' && !fallback) {
        const recent = await tx
          .select({ direction: messages.direction, kind: messages.kind, body: messages.body, status: messages.status })
          .from(messages)
          .where(and(eq(messages.conversationId, l.conv.id), sql`${messages.status} <> 'internal'`, sql`${messages.kind} <> 'note'`, sql`${messages.meta}->'deleted' IS NULL`))
          .orderBy(desc(messages.sentAt), desc(messages.id))
          .limit(14);
        history = [...recent]
          .reverse()
          .filter((m) => m.kind === 'text' && m.body && (m.direction === 'in' || m.status !== 'failed'))
          .map((m) => ({ role: m.direction === 'in' ? ('user' as const) : ('assistant' as const), text: m.body!.slice(0, 1500) }));
      }
      // Los datos para las variables del texto fijo o de la plantilla (empresa, asesor, cita, campos del contacto): solo lo que usan
      const texts = fallback ? [...Object.values(fallback.params), ...Object.values(fallback.backup?.params ?? {})] : step.mode === 'fixed_text' ? [step.fixedText ?? ''] : [];
      const vars: ResolveContext | null = texts.length > 0 ? await this.variables.contextFor(tx, { contactId: l.conv.contactId, advisorId: l.conv.ownerId, texts, dir, now, agentName: l.agentName }) : null;
      return { kind: 'go' as const, stageName, fallback, step, vars, contactName: l.contactName, agentName: l.agentName, agentId: l.run.agentId, contactId: l.conv.contactId, history, stepFiles };
    });
    if (a.kind === 'gone') return 'skipped';
    if (a.kind === 'cancel') return this.finishRun(id, 'cancelled', a.reason, now);
    const skip = (why: SkipReason, endsChain: boolean, missing?: readonly string[]): Promise<Outcome> =>
      this.finishRun(id, 'skipped', why, now, endsChain, { dir, ...(missing ? { missing } : {}) });
    if (a.kind === 'skip') return skip(a.reason, a.endsChain ?? ENDS_CHAIN.has(a.reason));
    if (a.kind === 'capped') {
      await this.db.withTenant((tx) => this.postponeForCap(tx, id, a.chainId, a.at, now));
      return 'postponed';
    }
    if (a.kind === 'postpone') {
      await this.db.withTenant((tx) => tx.update(agentFollowUpRuns).set({ dueAt: a.at, processingStartedAt: null, updatedAt: now }).where(eq(agentFollowUpRuns.id, id)));
      return 'postponed';
    }

    // B) el texto (o los valores de la plantilla: entonces no se llama a la IA ni se gastan créditos)
    let text: string | null = null;
    // La plantilla del paso y, si la tiene, la alternativa (ADR-100): se usa la primera que se pueda enviar
    let candidates: Array<{ templateId: string; values: Record<string, string> }> = [];
    if (a.fallback) {
      const missing: string[] = [];
      for (const option of [a.fallback, a.fallback.backup]) {
        if (!option) continue;
        const values: Record<string, string> = {};
        let complete = true;
        for (const [key, raw] of Object.entries(option.params)) {
          const r = resolveQuickReply(raw, a.vars!);
          const value = r.text.replace(/\s+/g, ' ').trim();
          if (r.missing.length > 0 || value === '') {
            complete = false;
            missing.push(...r.missing);
          }
          values[key] = value;
        }
        if (complete) candidates = [...candidates, { templateId: option.templateId, values }];
      }
      if (candidates.length === 0) return skip('missing_variable', false, [...new Set(missing)]);
    } else if (a.step.mode === 'fixed_text') {
      const r = resolveQuickReply(a.step.fixedText ?? '', a.vars!);
      if (r.missing.length > 0 || r.text.trim() === '') return skip('missing_variable', false, r.missing);
      text = r.text.trim();
    } else if (a.step.mode === 'ai') {
      try {
        const last = [...a.history].reverse().find((m) => m.role === 'user')?.text;
        const staged = a.stageName !== null;
        const turn = await this.turns.run({ agentId: a.agentId, message: staged ? 'Escribe el mensaje que corresponde ahora a este cliente.' : 'El cliente no ha respondido. Retoma la conversación.', guidance: staged ? stageGuidance(a.stageName!) : GUIDANCE, ...(last ? { searchQuery: last } : {}), history: a.history, contactId: a.contactId, kind: 'follow_up' });
        text = turn.replies.join('\n\n').trim();
        if (text === '') return skip('empty_reply', false);
      } catch (e) {
        const code = (e as { code?: string } | null)?.code;
        if (code === 'AI_NO_CREDITS') return skip('no_credits', true);
        if (code === 'AI_NOT_CONFIGURED' || code === 'AI_BUSY') {
          await this.db.withTenant((tx) => tx.update(agentFollowUpRuns).set({ processingStartedAt: null, dueAt: new Date(now.getTime() + RETRY_MS), updatedAt: now }).where(eq(agentFollowUpRuns.id, id)));
          return 'retry';
        }
        this.log.warn({ err: e instanceof Error ? e.message : 'desconocido', run_id: id }, 'la IA no pudo escribir el seguimiento');
        return skip('ai_unavailable', false);
      }
    }

    // B2) v15: cada archivo se COPIA a un adjunto propio de su mensaje (un archivo quitado del paso después no rompe lo ya enviado) y se revisa otra vez con el antivirus. Fuera de la transacción: leer y guardar tarda
    const copies: Array<{ id: string; key: string; scan: 'clean' | 'skipped'; file: (typeof a.stepFiles)[number] }> = [];
    const dropCopies = async (): Promise<void> => {
      for (const c of copies) await this.files.remove(c.key);
    };
    if (a.stepFiles.length > 0) {
      const organizationId = TenantContext.current().organizationId;
      for (const f of a.stepFiles) {
        try {
          if (!f.storageKey) throw new AppError(404, 'NOT_FOUND', 'Falta el archivo');
          const bytes = await this.files.read(f.storageKey);
          const copyId = uuidv7();
          const stored = await this.files.scanAndStore(organizationId, copyId, { bytes, mime: f.mimeType });
          copies.push({ id: copyId, key: stored.key, scan: stored.scanStatus, file: f });
        } catch (e) {
          await dropCopies();
          const code = (e as { code?: string } | null)?.code;
          if (code === 'ATTACHMENT_INFECTED') return skip('attachment_infected', true);
          if (code === 'NOT_FOUND') return skip('attachment_unavailable', true);
          // Almacenamiento o antivirus caídos un momento: se reintenta, no se descarta el paso
          await this.db.withTenant((tx) => tx.update(agentFollowUpRuns).set({ processingStartedAt: null, dueAt: new Date(now.getTime() + RETRY_MS), updatedAt: now }).where(and(eq(agentFollowUpRuns.id, id), eq(agentFollowUpRuns.status, 'pending'))));
          return 'retry';
        }
      }
    }

    // C) volver a comprobar y enviar
    return this.db.withTenant(async (tx) => {
      // El tope se vuelve a mirar AQUÍ, con su candado y antes de bloquear la conversación: otra regla pudo escribirle mientras tanto
      const capped = a.step.mode === 'none' ? null : await this.sendLimits.check(tx, a.contactId, now);
      if (capped) {
        await dropCopies();
        await this.postponeForCap(tx, id, null, capped.until, now);
        return 'postponed' as const;
      }
      const l = await this.load(tx, id, true);
      if (!l || l.run.status !== 'pending') {
        await dropCopies();
        return 'skipped' as const;
      }
      const reason = cancelReason({ chainInboundAt: l.run.chainInboundAt, ownerId: l.run.ownerId, origin: l.origin }, l.snapshot);
      if (reason) {
        await dropCopies();
        await this.resolve(tx, l, 'cancelled', reason, now, true); // cancelar termina la cadena
        return 'cancelled' as const;
      }
      // ADR-83: una persona está a punto de escribirle al cliente; el paso se vuelve a mirar después (si ella envía, se cancela solo)
      if (await hasHeldPending(tx, l.conv.id)) {
        await dropCopies();
        await tx.update(agentFollowUpRuns).set({ processingStartedAt: null, dueAt: new Date(now.getTime() + RETRY_MS), updatedAt: now }).where(eq(agentFollowUpRuns.id, id));
        return 'retry' as const;
      }
      const step = l.step!;
      let messageId: string | null = null;
      const messageIds: string[] = [];
      let templateName: string | null = null;
      if (a.fallback) {
        // La plantilla se arma AQUÍ, con lo que Meta tiene aprobado ahora: pudo pausarse o borrarse después de elegirla
        let built: { name: string; body: string; meta: Record<string, unknown> } | null = null;
        for (const option of candidates) {
          try {
            const row = await this.templates.getSendable(tx, l.conv.channelAccountId, option.templateId);
            const p = this.templates.prepare(row, option.values);
            built = { name: row.name, body: renderedText(p.rendered), meta: { template: { id: row.id, name: row.name, language: row.language, category: row.category, buttons: p.rendered.buttons, send: p.send } } };
            break;
          } catch (e) {
            if (!(e instanceof AppError)) throw e;
          }
        }
        if (!built) {
          await this.resolve(tx, l, 'skipped', 'template_unavailable', now, false);
          await this.reportSkip(tx, l, 'template_unavailable', dir, now);
          return 'skipped' as const;
        }
        templateName = built.name;
        const [m] = await tx
          .insert(messages)
          .values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'automation', kind: 'template', body: built.body, status: 'queued', sentAt: now, attempts: 0, nextAttemptAt: now, meta: { ...built.meta, agent_id: l.run.agentId, follow_up: step.position, proactive: true } })
          .returning({ id: messages.id });
        messageId = m!.id;
        messageIds.push(m!.id);
        await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${now}::timestamptz), ${now}::timestamptz)`, updatedAt: now }).where(eq(conversations.id, l.conv.id));
      } else if (copies.length > 0 && text !== null) {
        // Texto y archivos, EN ORDEN y uno por mensaje (el texto de pie del primero si lleva pie; si no, antes). Mensajes automáticos: no cuentan como respuesta humana
        const parts = planParts(text, copies.map((c) => ({ id: c.id, kind: c.file.kind as 'image' | 'video' | 'audio' | 'document' })));
        for (const [i, part] of parts.entries()) {
          const at = new Date(now.getTime() + i);
          if (part.type === 'text') {
            const [m] = await tx
              .insert(messages)
              .values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'automation', kind: 'text', body: part.body, status: 'queued', sentAt: at, attempts: 0, nextAttemptAt: now, meta: { agent_id: l.run.agentId, follow_up: step.position, ...(i === 0 ? { proactive: true } : {}) } })
              .returning({ id: messages.id });
            messageId = m!.id;
            messageIds.push(m!.id);
          } else {
            const c = copies.find((x) => x.id === part.fileId)!;
            const [m] = await tx
              .insert(messages)
              .values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'automation', kind: part.kind, body: part.caption, status: 'queued', sentAt: at, attempts: 0, nextAttemptAt: now, meta: { agent_id: l.run.agentId, follow_up: step.position, ...(i === 0 ? { proactive: true } : {}) } })
              .returning({ id: messages.id });
            messageId = m!.id;
            messageIds.push(m!.id);
            await tx.insert(messageAttachments).values({ id: c.id, conversationId: l.conv.id, messageId: m!.id, direction: 'out', kind: c.file.kind, mimeType: c.file.mimeType, filename: c.file.filename, sizeBytes: c.file.sizeBytes, storageKey: c.key, checksum: c.file.checksum, state: 'ready', scanStatus: c.scan });
          }
        }
        await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${now}::timestamptz), ${now}::timestamptz)`, updatedAt: now }).where(eq(conversations.id, l.conv.id));
      } else if (text !== null) {
        const [m] = await tx
          .insert(messages)
          .values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'ai', kind: 'text', body: text, status: 'queued', sentAt: now, attempts: 0, nextAttemptAt: now, meta: { agent_id: l.run.agentId, follow_up: step.position, proactive: true } })
          .returning({ id: messages.id });
        messageId = m!.id;
        messageIds.push(m!.id);
        await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${now}::timestamptz), ${now}::timestamptz)`, updatedAt: now }).where(eq(conversations.id, l.conv.id));
      }
      let automationNote = '';
      if (step.startAutomationId) automationNote = await this.startAutomation(tx, l, step.startAutomationId, id);
      const note: FollowUpNote = {
        step: step.position,
        agent: l.agentName,
        detail: `${templateName !== null ? ` con la plantilla «${templateName}» (pasaron las 24 h)` : text === null ? ' (sin mensaje)' : ''}${copies.length > 0 ? ` con ${copies.length} ${copies.length === 1 ? 'archivo' : 'archivos'}` : ''}${automationNote}`,
        message_ids: messageIds,
      };
      // Los mensajes solo están EN COLA: la nota no afirma que salieron; el hilo muestra su texto al día según lo que pasó con ellos (`followUpNoteTexts`)
      await tx.insert(messages).values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: followUpNoteText(note, messageIds.length > 0 ? 'pending' : 'sent'), status: 'internal', sentAt: now, meta: { [FOLLOW_UP_NOTE]: note } });
      await writeAudit(tx, { entityType: 'conversation', entityId: l.conv.id, field: 'ai_follow_up', oldValue: null, newValue: { step: step.position, mode: step.mode, template: templateName, automation: step.startAutomationId, files: copies.map((c) => ({ kind: c.file.kind, size_bytes: c.file.sizeBytes })) }, source: 'ai' }); // solo tipo y tamaño: nunca el contenido
      await this.resolve(tx, l, 'sent', null, now, false);
      this.realtime.touchHere(l.conv.id, messageId ? { message: { id: messageId, kind: 'created' } } : {});
      return 'sent' as const;
    });
  }

  /** ADR-100: el paso espera a que el contacto vuelva a tener cupo; la cadena muestra la nueva hora. */
  private async postponeForCap(tx: TenantTx, runId: string, chainId: string | null, at: Date, now: Date): Promise<void> {
    const [run] = await tx
      .update(agentFollowUpRuns)
      .set({ dueAt: at, processingStartedAt: null, updatedAt: now })
      .where(and(eq(agentFollowUpRuns.id, runId), eq(agentFollowUpRuns.status, 'pending')))
      .returning({ chainId: agentFollowUpRuns.chainId });
    const chain = chainId ?? run?.chainId;
    if (run && chain) await tx.update(agentFollowUpChains).set({ nextSendAt: at, updatedAt: now }).where(and(eq(agentFollowUpChains.id, chain), eq(agentFollowUpChains.status, 'active')));
  }

  /** Cierra un paso sin enviar nada (cancelado u omitido) y, si corresponde, arma el siguiente. */
  private async finishRun(id: string, status: 'cancelled' | 'skipped', reason: CancelReason | SkipReason, now: Date, endsChain = false, report?: { dir: OrgDirectory; missing?: readonly string[] }): Promise<Outcome> {
    await this.db.withTenant(async (tx) => {
      const l = await this.load(tx, id, true);
      if (!l || l.run.status !== 'pending') return;
      await this.resolve(tx, l, status, reason, now, status === 'cancelled' ? true : endsChain);
      if (report) await this.reportSkip(tx, l, reason as SkipReason, report.dir, now, report.missing);
    });
    return status;
  }

  /** Un paso omitido que pide una persona: queda dicho en la conversación («qué hizo el agente») y, si tiene responsable, como tarea suya. */
  private async reportSkip(tx: TenantTx, l: Loaded, reason: SkipReason, dir: OrgDirectory, now: Date, missing?: readonly string[]): Promise<void> {
    const base = NEEDS_PERSON[reason];
    if (!base || !l.conv) return;
    const why = missing && missing.length > 0 ? `Falta el dato ${missing.map((m) => `{{${m}}}`).join(', ')}.` : base;
    const rest = ENDS_CHAIN.has(reason) ? ' No se enviarán los pasos siguientes.' : '';
    await tx.insert(messages).values({ conversationId: l.conv.id, channelAccountId: l.conv.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: `Seguimiento ${l.run.stepPosition} del agente ${l.agentName} no se envió: ${why.charAt(0).toLowerCase()}${why.slice(1)}${rest}`.slice(0, 2000), status: 'internal', sentAt: now });
    await this.alerts.skipped(tx, { contactId: l.conv.contactId, ownerId: l.conv.ownerId, what: `El seguimiento ${l.run.stepPosition} del agente ${l.agentName}`, reason: why, source: 'ai', dir, now });
  }

  /** Deja el desenlace del paso y, si no terminó la cadena, programa el siguiente contado desde AHORA (el momento del envío o de la omisión). */
  private async resolve(tx: TenantTx, l: Loaded, status: 'sent' | 'skipped' | 'cancelled', reason: string | null, now: Date, endsChain: boolean): Promise<void> {
    await tx.update(agentFollowUpRuns).set({ status, reason, processedAt: now, processingStartedAt: null, updatedAt: now }).where(eq(agentFollowUpRuns.id, l.run.id));
    const done = (nextDue: Date | null, sequenceDone: boolean): Promise<void> => this.state.stepResolved(tx, l.run.chainId, { position: l.run.stepPosition, stepStatus: status, reason, endsChain, nextDue, sequenceDone }, now);
    if (endsChain) return done(null, false);
    const [cfg] = l.followUpId ? await tx.select({ id: agentFollowUps.id }).from(agentFollowUps).where(and(eq(agentFollowUps.id, l.followUpId), eq(agentFollowUps.enabled, true))).limit(1) : [];
    if (!cfg) return done(null, true);
    const [next] = await tx.select({ delay: agentFollowUpSteps.delayMinutes }).from(agentFollowUpSteps).where(and(eq(agentFollowUpSteps.followUpId, cfg.id), eq(agentFollowUpSteps.position, l.run.stepPosition + 1))).limit(1);
    if (!next) return done(null, true);
    const nextDue = dueAt(now, next.delay);
    await tx
      .insert(agentFollowUpRuns)
      .values({ agentId: l.run.agentId, conversationId: l.run.conversationId, scenario: l.run.scenario, chainId: l.run.chainId, chainInboundAt: l.run.chainInboundAt, anchorAt: now, ownerId: l.run.ownerId, stepPosition: l.run.stepPosition + 1, dueAt: nextDue })
      .onConflictDoNothing();
    return done(nextDue, false);
  }

  /** Inicia la automatización elegida para el contacto (con las defensas de siempre). Un fallo NO impide el seguimiento: queda dicho en la nota. */
  private async startAutomation(tx: TenantTx, l: Loaded, automationId: string, runId: string): Promise<string> {
    const [rule] = await tx.select().from(automations).where(and(eq(automations.id, automationId), isNull(automations.deletedAt))).limit(1);
    if (!rule || rule.status !== 'active') return ' · la automatización elegida no está activa';
    try {
      const r = await this.enqueue.callRule(tx, rule, l.conv.contactId, null, `follow-up:${runId}`);
      return r === 'queued' ? ` · se inició «${rule.name}»` : ` · «${rule.name}» no se inició (${r})`;
    } catch (e) {
      this.log.warn({ err: e instanceof Error ? e.message : 'desconocido', run_id: runId }, 'no se pudo iniciar la automatización del seguimiento');
      return ` · «${rule.name}» no se pudo iniciar`;
    }
  }

  /** La conversación, el agente y todo lo que decide si el paso sigue haciendo falta, leído UNA vez (con `lock`, bajo el bloqueo de la conversación). */
  private async load(tx: TenantTx, runId: string, lock = false): Promise<Loaded | null> {
    const [run] = await tx.select().from(agentFollowUpRuns).where(eq(agentFollowUpRuns.id, runId)).limit(1);
    if (!run) return null;
    const [chainRow] = await tx.select({ origin: agentFollowUpChains.origin, followUpId: agentFollowUpChains.followUpId }).from(agentFollowUpChains).where(eq(agentFollowUpChains.id, run.chainId)).limit(1);
    const origin = chainRow?.origin === 'manual' || chainRow?.origin === 'form' || chainRow?.origin === 'stage' ? chainRow.origin : 'auto';
    const q = tx
      .select({ id: conversations.id, status: conversations.status, deletedAt: conversations.deletedAt, ownerId: conversations.ownerId, queueId: conversations.queueId, lastInboundAt: conversations.lastInboundAt, channelAccountId: conversations.channelAccountId, contactId: conversations.contactId })
      .from(conversations)
      .where(eq(conversations.id, run.conversationId))
      .limit(1);
    const [conv] = lock ? await q.for('update') : await q;
    if (!conv) return { origin, followUpId: null, stageName: null, run, conv: null as never, channel: { provider: '', status: '' }, contactName: '', consent: 'unknown', agentName: '', step: null, snapshot: { conversation: null, consent: null, agentActive: false, agentLinked: false, agentState: null, humanWroteAfterAnchor: false, enabled: false, stepExists: false } };
    const [channel] = await tx.select({ provider: channelAccounts.provider, status: channelAccounts.status }).from(channelAccounts).where(eq(channelAccounts.id, conv.channelAccountId)).limit(1);
    const [contact] = await tx.select({ name: contacts.name, consent: contacts.consent }).from(contacts).where(eq(contacts.id, conv.contactId)).limit(1);
    const [agent] = await tx.select({ name: agents.name, active: agents.active, deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, run.agentId)).limit(1);
    const [state] = await tx.select({ status: aiConversationState.status }).from(aiConversationState).where(eq(aiConversationState.conversationId, conv.id)).limit(1);
    const linked = (await this.runtime.channelAgent(tx, conv.id)) === run.agentId;
    // Las cadenas anteriores a ADR-99 no dicen su secuencia: es la de «dejó de responder» del agente
    const [cfg] = await tx
      .select()
      .from(agentFollowUps)
      .where(chainRow?.followUpId ? eq(agentFollowUps.id, chainRow.followUpId) : and(eq(agentFollowUps.agentId, run.agentId), eq(agentFollowUps.scenario, SCENARIO)))
      .limit(1);
    let stageName: string | null = null;
    let stageLeft = false;
    if (cfg?.stageId) {
      const [stage] = await tx.select({ name: pipelineStages.name, deletedAt: pipelineStages.deletedAt }).from(pipelineStages).where(eq(pipelineStages.id, cfg.stageId)).limit(1);
      stageName = stage?.name ?? '';
      const [there] = await tx.select({ id: opportunities.id }).from(opportunities).where(and(eq(opportunities.contactId, conv.contactId), eq(opportunities.stageId, cfg.stageId), isNull(opportunities.deletedAt))).limit(1);
      stageLeft = !there || !stage || stage.deletedAt !== null;
    }
    const [step] = cfg ? await tx.select().from(agentFollowUpSteps).where(and(eq(agentFollowUpSteps.followUpId, cfg.id), eq(agentFollowUpSteps.position, run.stepPosition))).limit(1) : [];
    const human = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.direction, 'out'), eq(messages.senderType, 'human'), sql`${messages.status} <> 'internal'`, gt(messages.sentAt, run.anchorAt)))
      .limit(1);
    return {
      origin,
      followUpId: cfg?.id ?? null,
      stageName,
      run,
      conv,
      channel: channel ?? { provider: '', status: 'disabled' },
      contactName: contact?.name ?? '',
      consent: contact?.consent ?? 'unknown',
      agentName: agent?.name ?? '',
      step: step ?? null,
      snapshot: {
        conversation: { status: conv.status, deleted: conv.deletedAt !== null, ownerId: conv.ownerId, lastInboundAt: conv.lastInboundAt },
        consent: contact?.consent ?? null,
        agentActive: !!agent && agent.active && agent.deletedAt === null,
        agentLinked: linked,
        agentState: state?.status ?? null,
        humanWroteAfterAnchor: human.length > 0,
        enabled: cfg?.enabled ?? false,
        stepExists: !!step,
        stageLeft,
        includeAttended: cfg?.includeAttended ?? false,
      },
    };
  }
}
