import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  agentFollowUpChains,
  agentFollowUpRuns,
  agentFollowUps,
  agentFollowUpSteps,
  agentFollowUpStepTemplates,
  agents,
  aiConversationState,
  channelAccounts,
  contacts,
  conversations,
  Database,
  messages,
  messageTemplates,
  pipelineStages,
  type TenantTx,
} from '../../db';
import { ConflictError, ForbiddenError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { AgentRuntimeService, AiCreditsService } from '../ai';
import { writeAudit } from '../audit';
import { DomainEventBus, type DomainEvent, type FollowUpEvent } from '../events';
import { abilities, loadConversation, scopeOf, windowOf, type InboxAccess } from '../inbox';
import { NotificationsService } from '../notifications';
import { OrgDirectoryService, OrgMembersService } from '../organizations';
import { PushService } from '../push';
import { RealtimeService } from '../realtime';
import { hasWindow } from '../conversations';
import { isOpenAt, nextOpenAt, SlaService } from '../sla';
import { isAttended, SCENARIO, STAGE_REARM_MS, STAGE_SCENARIO } from './follow-up-rules';
import { activationBlock, BLOCK_MESSAGE, dueAfterResume, endOfChain, firstDueAt, isLive, REPLIED_CHIP_MS, replyApplies, silenceKindOf, type BlockReason, type ChainOrigin, type ChainStatus, type EndedReason, type SilenceKind } from './follow-up-state';

type Chain = typeof agentFollowUpChains.$inferSelect;
type StepStatus = 'pending' | 'sent' | 'skipped' | 'cancelled' | 'upcoming';

/** La cadena de seguimiento de una conversación, tal como la ve la pantalla (sin textos de mensajes). */
export interface ChainView {
  id: string;
  status: ChainStatus;
  origin: ChainOrigin;
  /** Último paso enviado (0 = todavía ninguno). */
  step: number;
  total: number;
  next_send_at: string | null;
  silence_kind: SilenceKind;
  ended_reason: EndedReason | null;
  activated_by: { id: string; name: string } | null;
  started_at: string;
  ended_at: string | null;
  replied_at: string | null;
  replied_step: number | null;
  recovered: boolean;
  paused_at: string | null;
  /** ADR-99: el nombre de la etapa si es una secuencia de etapa. */
  stage: string | null;
}

export interface StepView {
  position: number;
  mode: string;
  status: StepStatus;
  due_at: string | null;
  processed_at: string | null;
  reason: string | null;
}

export interface FollowUpPanel {
  chain: ChainView | null;
  steps: StepView[];
  agent: { id: string; name: string } | null;
  /** Desde cuándo el último mensaje (del equipo o del agente) no tiene respuesta. */
  silent_since: string | null;
  can: { activate: boolean; pause: boolean; resume: boolean; cancel: boolean };
  /** Por qué no se puede activar (null si se puede o si ya hay una cadena viva). */
  block: { code: BlockReason; message: string } | null;
  /** Lo que pasaría si se activa ahora: cada paso con su hora estimada (con el horario del departamento) y si caería fuera de la ventana de 24 h. */
  preview: Array<{ position: number; mode: string; delay_minutes: number; estimated_at: string; outside_window: boolean; /** ADR-94: la plantilla que saldría por esta conexión si cae fuera de las 24 h. */ template: string | null }>;
}

export interface StartChainInput {
  conversationId: string;
  contactId: string;
  agentId: string;
  followUpId: string;
  origin: ChainOrigin;
  activatedBy: string | null;
  totalSteps: number;
  silenceKind: SilenceKind;
  chainInboundAt: Date;
  nextSendAt: Date;
  startedAt: Date;
}

const MESSAGE_OPEN = sql`${messages.status} <> 'internal' AND ${messages.kind} <> 'note'`;

/** Un nombre que se pueda mostrar en una nota: nunca un correo. */
const shownName = (n: string | undefined): string => (n && !n.includes('@') ? n : 'Una persona del equipo');

/**
 * El estado del seguimiento como DATO (ADR-87): una fila por cadena (`agent_follow_up_chains`) que la lista, los filtros, las reglas y los reportes consultan. Aquí viven TODAS las transiciones —
 * activar a mano, pausar, reanudar, cancelar, resolver un paso, que el cliente responda— y siempre en la MISMA transacción que las causa, con auditoría. Orden de bloqueo: primero la fila de la
 * conversación, después la de la cadena (así el motor, la ingesta y las acciones de una persona nunca se bloquean entre sí).
 */
@Injectable()
export class FollowUpStateService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(DomainEventBus) private readonly bus: DomainEventBus,
    @Inject(AgentRuntimeService) private readonly runtime: AgentRuntimeService,
    @Inject(AiCreditsService) private readonly credits: AiCreditsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(PushService) private readonly push: PushService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.bus.subscribe((tx, event) => this.onEvent(tx, event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ------------------------------------------------------------------ lectura

  /** El panel del seguimiento de una conversación: la cadena vigente, sus pasos, qué se puede hacer y, si no se puede activar, por qué. 404 si la persona no ve la conversación. */
  async panel(access: InboxAccess, conversationId: string): Promise<FollowUpPanel> {
    const scope = scopeOf(access);
    const now = new Date();
    const dir = await this.directory.current();
    const available = await this.availableCredits();
    const panel = await this.db.withTenant(async (tx) => {
      const { c, channel, collab } = await loadConversation(tx, scope, conversationId);
      return this.buildPanel(tx, { scope, c, channel, collab, now, tz: dir.timeZone, available });
    });
    // Los nombres viven en identidad: se piden DESPUÉS de la transacción de la empresa
    const by = panel.chain?.activated_by;
    if (by) {
      const name = (await this.members.labels([by.id])).get(by.id)?.name;
      by.name = name && !name.includes('@') ? name : 'Alguien del equipo';
    }
    return panel;
  }

  private async availableCredits(): Promise<boolean> {
    try {
      const w = await this.credits.summary();
      // Sin monedero todavía (la empresa nunca usó la IA) el resumen son ceros, pero la bienvenida se le dará al primer uso: hay créditos si esa bienvenida existe
      if (w.balance === 0 && w.held === 0 && w.granted === 0 && w.used === 0) return (await this.directory.welcomeCredits()) > 0;
      return w.balance - w.held > 0;
    } catch {
      return true; // sin monedero todavía: el motor lo resolverá (no se bloquea el botón por no poder leerlo)
    }
  }

  private async buildPanel(
    tx: TenantTx,
    i: { scope: ReturnType<typeof scopeOf>; c: Awaited<ReturnType<typeof loadConversation>>['c']; channel: Awaited<ReturnType<typeof loadConversation>>['channel']; collab: Awaited<ReturnType<typeof loadConversation>>['collab']; now: Date; tz: string; available: boolean },
  ): Promise<FollowUpPanel> {
    const { scope, c, channel, collab, now } = i;
    const [chain] = await tx.select().from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, c.id), eq(agentFollowUpChains.isCurrent, true))).limit(1);
    const steps = chain ? await this.stepViews(tx, chain) : [];
    const agentId = await this.runtime.channelAgent(tx, c.id);
    const agentRow = agentId ? (await tx.select({ id: agents.id, name: agents.name, active: agents.active, deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, agentId)).limit(1))[0] : undefined;
    const cfg = agentId ? (await tx.select().from(agentFollowUps).where(and(eq(agentFollowUps.agentId, agentId), eq(agentFollowUps.scenario, SCENARIO))).limit(1))[0] : undefined;
    const cfgSteps = cfg ? await tx.select({ position: agentFollowUpSteps.position, delay: agentFollowUpSteps.delayMinutes, mode: agentFollowUpSteps.mode }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, cfg.id)).orderBy(asc(agentFollowUpSteps.position)) : [];
    // ADR-94: las plantillas de respaldo de los pasos para ESTA conexión; con alguna, la ventana cerrada ya no impide activar
    const fallbacks = cfg
      ? await tx
          .select({ position: agentFollowUpStepTemplates.stepPosition, name: messageTemplates.name })
          .from(agentFollowUpStepTemplates)
          .innerJoin(messageTemplates, and(eq(messageTemplates.id, agentFollowUpStepTemplates.templateId), eq(messageTemplates.organizationId, agentFollowUpStepTemplates.organizationId)))
          .where(and(eq(agentFollowUpStepTemplates.followUpId, cfg.id), eq(agentFollowUpStepTemplates.channelAccountId, c.channelAccountId), eq(messageTemplates.sendable, true), isNull(messageTemplates.deletedAt)))
      : [];
    const templateOf = new Map(fallbacks.map((f) => [f.position, f.name]));
    const [contact] = await tx.select({ consent: contacts.consent }).from(contacts).where(eq(contacts.id, c.contactId)).limit(1);
    const [last] = await tx.select({ direction: messages.direction, sentAt: messages.sentAt }).from(messages).where(and(eq(messages.conversationId, c.id), MESSAGE_OPEN)).orderBy(desc(messages.sentAt), desc(messages.id)).limit(1);
    const window = windowOf(c.lastInboundAt, now, channel.provider, channel.network);
    const live = chain ? isLive(chain.status as ChainStatus) : false;
    const mayAct = scope.canReply && (c.ownerId === scope.userId || scope.viewAll || collab === 'reply') && c.status !== 'closed';
    const reason = activationBlock({
      canReply: scope.canReply && (c.ownerId === scope.userId || scope.viewAll || collab === 'reply'),
      conversation: { status: c.status, deleted: c.deletedAt !== null },
      consent: contact?.consent ?? null,
      agent: agentRow ? { exists: agentRow.deletedAt === null, active: agentRow.active, steps: cfgSteps.length, enabled: cfg?.enabled === true } : null,
      liveChain: live,
      lastMessage: last ? (last.direction === 'in' ? 'in' : 'out') : null,
      channel: { provider: channel.provider, status: channel.state },
      windowOpen: window.open || templateOf.size > 0,
      hasCredits: i.available,
    });
    // Estimación de cada paso (horario del departamento aplicado) para la confirmación; solo tiene sentido si se puede activar
    const cal = (await this.sla.calendars(tx, i.tz)).forQueue(c.queueId);
    let cumulative = 0;
    const preview = cfgSteps.map((s) => {
      cumulative += s.delay;
      const raw = new Date(now.getTime() + cumulative * 60_000);
      const at = isOpenAt(cal, raw) ? raw : (nextOpenAt(cal, raw) ?? raw);
      const outside = hasWindow(channel.provider) && (!c.lastInboundAt || at.getTime() >= c.lastInboundAt.getTime() + 24 * 3_600_000);
      return { position: s.position, mode: s.mode, delay_minutes: s.delay, estimated_at: at.toISOString(), outside_window: outside, template: s.mode === 'none' ? null : (templateOf.get(s.position) ?? null) };
    });
    let stage: string | null = null;
    if (chain?.followUpId) {
      const [row] = await tx.select({ name: pipelineStages.name }).from(agentFollowUps).innerJoin(pipelineStages, and(eq(pipelineStages.id, agentFollowUps.stageId), eq(pipelineStages.organizationId, agentFollowUps.organizationId))).where(eq(agentFollowUps.id, chain.followUpId)).limit(1);
      stage = row?.name ?? null;
    }
    return {
      chain: chain ? { ...chainView(chain), stage } : null,
      steps,
      agent: agentRow && agentRow.deletedAt === null ? { id: agentRow.id, name: agentRow.name } : null,
      silent_since: last && last.direction === 'out' ? last.sentAt.toISOString() : null,
      can: { activate: !live && reason === null, pause: live && chain!.status === 'active' && mayAct, resume: live && chain!.status === 'paused' && mayAct, cancel: live && mayAct },
      block: live || reason === null ? null : { code: reason, message: BLOCK_MESSAGE[reason] },
      preview: live ? [] : preview,
    };
  }

  /** Los pasos de una cadena: los que ya tienen su fila y los que faltan (por venir). */
  private async stepViews(tx: TenantTx, chain: Chain): Promise<StepView[]> {
    const runs = await tx.select().from(agentFollowUpRuns).where(eq(agentFollowUpRuns.chainId, chain.id)).orderBy(asc(agentFollowUpRuns.stepPosition));
    const [cfg] = await tx.select({ id: agentFollowUps.id }).from(agentFollowUps).where(chain.followUpId ? eq(agentFollowUps.id, chain.followUpId) : and(eq(agentFollowUps.agentId, chain.agentId), eq(agentFollowUps.scenario, SCENARIO))).limit(1);
    const cfgSteps = cfg ? await tx.select({ position: agentFollowUpSteps.position, mode: agentFollowUpSteps.mode }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, cfg.id)).orderBy(asc(agentFollowUpSteps.position)) : [];
    const modeOf = new Map(cfgSteps.map((s) => [s.position, s.mode]));
    const out: StepView[] = runs.map((r) => ({ position: r.stepPosition, mode: modeOf.get(r.stepPosition) ?? 'ai', status: r.status as StepStatus, due_at: r.dueAt.toISOString(), processed_at: r.processedAt?.toISOString() ?? null, reason: r.reason }));
    const last = runs.length > 0 ? runs[runs.length - 1]!.stepPosition : 0;
    // Mientras la cadena sigue viva, los pasos que aún no tienen fila se muestran «por venir»
    if (isLive(chain.status as ChainStatus)) for (let p = last + 1; p <= chain.totalSteps; p += 1) out.push({ position: p, mode: modeOf.get(p) ?? 'ai', status: 'upcoming', due_at: null, processed_at: null, reason: null });
    return out;
  }

  // ------------------------------------------------------------------ acciones de una persona

  /** Activa el seguimiento de la IA en una conversación que la persona ya atiende. La conversación se bloquea: dos pestañas a la vez, o una respuesta del cliente justo en ese instante, no duplican nada. */
  async activate(access: InboxAccess, conversationId: string): Promise<FollowUpPanel> {
    const scope = scopeOf(access);
    const now = new Date();
    const dir = await this.directory.current();
    const available = await this.availableCredits();
    const actor = (await this.members.labels([scope.userId])).get(scope.userId)?.name;
    await this.db.withTenant(async (tx) => {
      const loaded = await loadConversation(tx, scope, conversationId, true);
      const panel = await this.buildPanel(tx, { scope, c: loaded.c, channel: loaded.channel, collab: loaded.collab, now, tz: dir.timeZone, available });
      if (panel.chain && isLive(panel.chain.status)) throw new ConflictError('FOLLOW_UP_ALREADY_ACTIVE', BLOCK_MESSAGE.already_active);
      if (panel.block) {
        if (panel.block.code === 'no_permission') throw new ForbiddenError();
        throw new ConflictError(`FOLLOW_UP_${panel.block.code.toUpperCase()}`, panel.block.message);
      }
      const agentId = panel.agent!.id;
      const [cfg] = await tx.select({ id: agentFollowUps.id }).from(agentFollowUps).where(and(eq(agentFollowUps.agentId, agentId), eq(agentFollowUps.scenario, SCENARIO))).limit(1);
      const steps = await tx.select({ position: agentFollowUpSteps.position, delay: agentFollowUpSteps.delayMinutes }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, cfg!.id)).orderBy(asc(agentFollowUpSteps.position));
      const first = steps[0]!;
      const due = firstDueAt(now, first.delay);
      const chainId = await this.startChain(tx, {
        conversationId,
        contactId: loaded.c.contactId,
        agentId,
        followUpId: cfg!.id,
        origin: 'manual',
        activatedBy: scope.userId,
        totalSteps: steps.length,
        silenceKind: await this.silenceOf(tx, conversationId),
        chainInboundAt: now,
        nextSendAt: due,
        startedAt: now,
      });
      await tx.insert(agentFollowUpRuns).values({ agentId, conversationId, scenario: SCENARIO, chainId, chainInboundAt: now, anchorAt: now, ownerId: loaded.c.ownerId, stepPosition: 1, dueAt: due }).onConflictDoNothing();
      await this.note(tx, loaded.c, `${shownName(actor)} activó el seguimiento con IA (${steps.length} ${steps.length === 1 ? 'paso' : 'pasos'}, agente ${panel.agent!.name}).`, now);
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_follow_up_chain', oldValue: null, newValue: { status: 'active', origin: 'manual', steps: steps.length, agent_id: agentId }, source: 'manual' });
      this.realtime.touchHere(conversationId, {});
    });
    return this.panel(access, conversationId);
  }

  async pause(access: InboxAccess, conversationId: string): Promise<FollowUpPanel> {
    return this.change(access, conversationId, 'pause');
  }

  async resume(access: InboxAccess, conversationId: string): Promise<FollowUpPanel> {
    return this.change(access, conversationId, 'resume');
  }

  async cancel(access: InboxAccess, conversationId: string): Promise<FollowUpPanel> {
    return this.change(access, conversationId, 'cancel');
  }

  private async change(access: InboxAccess, conversationId: string, action: 'pause' | 'resume' | 'cancel'): Promise<FollowUpPanel> {
    const scope = scopeOf(access);
    const now = new Date();
    const actor = (await this.members.labels([scope.userId])).get(scope.userId)?.name;
    await this.db.withTenant(async (tx) => {
      const { c, channel, collab } = await loadConversation(tx, scope, conversationId, true);
      const can = abilities(scope, c, channel.state, collab);
      if (!scope.canReply || !(c.ownerId === scope.userId || scope.viewAll || can.reply)) throw new ForbiddenError();
      const [chain] = await tx.select().from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, conversationId), eq(agentFollowUpChains.isCurrent, true))).limit(1).for('update');
      if (!chain || !isLive(chain.status as ChainStatus)) throw new ConflictError('FOLLOW_UP_NOT_ACTIVE', 'No hay un seguimiento activo en esta conversación.');
      if (action === 'pause') {
        if (chain.status !== 'active') throw new ConflictError('FOLLOW_UP_NOT_ACTIVE', 'El seguimiento ya está en pausa.');
        await tx.update(agentFollowUpChains).set({ status: 'paused', pausedAt: now, pausedBy: scope.userId, updatedAt: now }).where(eq(agentFollowUpChains.id, chain.id));
        await this.note(tx, c, `${shownName(actor)} pausó el seguimiento con IA.`, now);
      } else if (action === 'resume') {
        if (chain.status !== 'paused') throw new ConflictError('FOLLOW_UP_NOT_PAUSED', 'El seguimiento no está en pausa.');
        const [run] = await tx.select().from(agentFollowUpRuns).where(and(eq(agentFollowUpRuns.chainId, chain.id), eq(agentFollowUpRuns.status, 'pending'))).limit(1).for('update');
        const due = run ? dueAfterResume(run.dueAt, now) : null;
        if (run && due) await tx.update(agentFollowUpRuns).set({ dueAt: due, processingStartedAt: null, updatedAt: now }).where(eq(agentFollowUpRuns.id, run.id));
        await tx.update(agentFollowUpChains).set({ status: 'active', pausedAt: null, pausedBy: null, nextSendAt: due, updatedAt: now }).where(eq(agentFollowUpChains.id, chain.id));
        await this.note(tx, c, `${shownName(actor)} reanudó el seguimiento con IA.`, now);
      } else {
        await this.finishChain(tx, chain, { status: 'cancelled', reason: 'cancelled_by_user' }, now);
        await tx.update(agentFollowUpRuns).set({ status: 'cancelled', reason: 'cancelled_by_user', processedAt: now, processingStartedAt: null, updatedAt: now }).where(and(eq(agentFollowUpRuns.chainId, chain.id), eq(agentFollowUpRuns.status, 'pending')));
        await this.note(tx, c, `${shownName(actor)} canceló el seguimiento con IA.`, now);
      }
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_follow_up_chain', oldValue: { status: chain.status }, newValue: { status: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled' }, source: 'manual' });
      this.realtime.touchHere(conversationId, {});
    });
    return this.panel(access, conversationId);
  }

  // ------------------------------------------------------------------ transiciones internas (dentro de la transacción de quien las causa)

  /**
   * Arranca la secuencia del agente de la conexión tras el primer mensaje de un formulario (ADR-98), DENTRO de la transacción del envío. Mismas condiciones que activarla a mano; si alguna no se cumple no
   * pasa nada (el lead ya quedó guardado y con su mensaje) y devuelve false. Los créditos los comprueba el motor al enviar cada paso. Se cuenta desde el envío del formulario.
   */
  async startForForm(tx: TenantTx, conversationId: string, now: Date): Promise<boolean> {
    const [c] = await tx
      .select({ contactId: conversations.contactId, channelAccountId: conversations.channelAccountId, ownerId: conversations.ownerId, status: conversations.status, deletedAt: conversations.deletedAt, lastInboundAt: conversations.lastInboundAt, provider: channelAccounts.provider, state: channelAccounts.status, consent: contacts.consent })
      .from(conversations)
      .innerJoin(channelAccounts, eq(channelAccounts.id, conversations.channelAccountId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, conversationId))
      .limit(1)
      .for('update', { of: conversations });
    if (!c) return false;
    const agentId = await this.runtime.channelAgent(tx, conversationId);
    if (!agentId) return false;
    const [agent] = await tx.select({ name: agents.name, active: agents.active, deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, agentId)).limit(1);
    const [cfg] = await tx.select({ id: agentFollowUps.id, enabled: agentFollowUps.enabled }).from(agentFollowUps).where(and(eq(agentFollowUps.agentId, agentId), eq(agentFollowUps.scenario, SCENARIO))).limit(1);
    if (!agent || !cfg) return false;
    const steps = await tx.select({ delay: agentFollowUpSteps.delayMinutes }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, cfg.id)).orderBy(asc(agentFollowUpSteps.position));
    const [chain] = await tx.select({ status: agentFollowUpChains.status }).from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, conversationId), eq(agentFollowUpChains.isCurrent, true))).limit(1);
    const open = windowOf(c.lastInboundAt, now, c.provider).open;
    const [fallback] = open ? [] : await tx.select({ id: agentFollowUpStepTemplates.templateId }).from(agentFollowUpStepTemplates).where(and(eq(agentFollowUpStepTemplates.followUpId, cfg.id), eq(agentFollowUpStepTemplates.channelAccountId, c.channelAccountId))).limit(1);
    const block = activationBlock({
      canReply: true,
      conversation: { status: c.status, deleted: c.deletedAt !== null },
      consent: c.consent,
      agent: { exists: agent.deletedAt === null, active: agent.active, steps: steps.length, enabled: cfg.enabled },
      liveChain: chain ? isLive(chain.status as ChainStatus) : false,
      lastMessage: 'out',
      channel: { provider: c.provider, status: c.state },
      windowOpen: open || fallback !== undefined,
      hasCredits: true,
    });
    if (block) return false;
    const due = firstDueAt(now, steps[0]!.delay);
    const chainId = await this.startChain(tx, { conversationId, contactId: c.contactId, agentId, followUpId: cfg.id, origin: 'form', activatedBy: null, totalSteps: steps.length, silenceKind: await this.silenceOf(tx, conversationId), chainInboundAt: now, nextSendAt: due, startedAt: now });
    await tx.insert(agentFollowUpRuns).values({ agentId, conversationId, scenario: SCENARIO, chainId, chainInboundAt: now, anchorAt: now, ownerId: c.ownerId, stepPosition: 1, dueAt: due }).onConflictDoNothing();
    await this.note(tx, { id: conversationId, channelAccountId: c.channelAccountId }, `El envío del formulario activó el seguimiento con IA (${steps.length} ${steps.length === 1 ? 'paso' : 'pasos'}, agente ${agent.name}).`, now);
    await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'ai_follow_up_chain', oldValue: null, newValue: { status: 'active', origin: 'form', steps: steps.length, agent_id: agentId }, source: 'automation' });
    return true;
  }

  /**
   * ADR-99: la oportunidad de un contacto entró en una etapa. Si el agente de alguna de sus conversaciones abiertas (la más reciente primero) tiene una secuencia para esa etapa, se programa el paso 1,
   * contado desde ahora. Reemplaza la cadena que hubiera. No se arma si la persona pidió no ser contactada, si el chat ya lo atiende alguien (salvo que la regla lo permita) o si esa misma secuencia ya
   * envió algo en las últimas 24 h. Ventana de 24 h, créditos y horario los decide el motor en cada paso. DENTRO de la transacción que mueve la oportunidad.
   */
  async startForStage(tx: TenantTx, contactId: string, stageId: string, now: Date): Promise<boolean> {
    const rules = await tx.select().from(agentFollowUps).where(and(eq(agentFollowUps.stageId, stageId), eq(agentFollowUps.enabled, true)));
    if (rules.length === 0) return false;
    const [contact] = await tx.select({ consent: contacts.consent }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    if (!contact || contact.consent === 'revoked') return false;
    const open = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.contactId, contactId), isNull(conversations.deletedAt), sql`${conversations.status} <> 'closed'`))
      .orderBy(sql`${conversations.lastMessageAt} DESC NULLS LAST`)
      .limit(5);
    for (const { id } of open) {
      const agentId = await this.runtime.channelAgent(tx, id);
      const rule = rules.find((r) => r.agentId === agentId);
      if (!agentId || !rule) continue;
      const [c] = await tx
        .select({ status: conversations.status, channelAccountId: conversations.channelAccountId, ownerId: conversations.ownerId })
        .from(conversations)
        .where(eq(conversations.id, id))
        .limit(1)
        .for('update');
      if (!c || c.status === 'closed') continue;
      const [channel] = await tx.select({ status: channelAccounts.status }).from(channelAccounts).where(eq(channelAccounts.id, c.channelAccountId)).limit(1);
      const [agent] = await tx.select({ name: agents.name, active: agents.active, deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, agentId)).limit(1);
      if (channel?.status !== 'active' || !agent || !agent.active || agent.deletedAt !== null) continue;
      const [state] = await tx.select({ status: aiConversationState.status }).from(aiConversationState).where(eq(aiConversationState.conversationId, id)).limit(1);
      if (!rule.includeAttended && isAttended(c.status, state?.status ?? null)) continue;
      const steps = await tx.select({ delay: agentFollowUpSteps.delayMinutes }).from(agentFollowUpSteps).where(eq(agentFollowUpSteps.followUpId, rule.id)).orderBy(asc(agentFollowUpSteps.position));
      if (steps.length === 0) continue;
      const [recent] = await tx
        .select({ id: agentFollowUpChains.id })
        .from(agentFollowUpChains)
        .where(and(eq(agentFollowUpChains.conversationId, id), eq(agentFollowUpChains.followUpId, rule.id), sql`(${agentFollowUpChains.status} IN ('active', 'paused') OR (${agentFollowUpChains.lastStepSent} > 0 AND ${agentFollowUpChains.startedAt} > ${new Date(now.getTime() - STAGE_REARM_MS).toISOString()}::timestamptz))`))
        .limit(1);
      if (recent) return false;
      const due = firstDueAt(now, steps[0]!.delay);
      await tx.update(agentFollowUpRuns).set({ status: 'cancelled', reason: 'superseded', processedAt: now, processingStartedAt: null, updatedAt: now }).where(and(eq(agentFollowUpRuns.conversationId, id), eq(agentFollowUpRuns.status, 'pending')));
      const chainId = await this.startChain(tx, { conversationId: id, contactId, agentId, followUpId: rule.id, origin: 'stage', activatedBy: null, totalSteps: steps.length, silenceKind: await this.silenceOf(tx, id), chainInboundAt: now, nextSendAt: due, startedAt: now });
      await tx.insert(agentFollowUpRuns).values({ agentId, conversationId: id, scenario: STAGE_SCENARIO, chainId, chainInboundAt: now, anchorAt: now, ownerId: c.ownerId, stepPosition: 1, dueAt: due });
      const [stage] = await tx.select({ name: pipelineStages.name }).from(pipelineStages).where(eq(pipelineStages.id, stageId)).limit(1);
      await this.note(tx, { id, channelAccountId: c.channelAccountId }, `La oportunidad entró en «${stage?.name ?? 'una etapa'}»: se programó el seguimiento de esa etapa (${steps.length} ${steps.length === 1 ? 'paso' : 'pasos'}, agente ${agent.name}).`, now);
      await writeAudit(tx, { entityType: 'conversation', entityId: id, field: 'ai_follow_up_chain', oldValue: null, newValue: { status: 'active', origin: 'stage', stage_id: stageId, steps: steps.length, agent_id: agentId }, source: 'automation' });
      this.realtime.touchHere(id, {});
      return true;
    }
    return false;
  }

  /** Crea la cadena vigente de la conversación. Si había una anterior, deja de ser la vigente (y si seguía viva, se cancela como `superseded`). */
  async startChain(tx: TenantTx, i: StartChainInput): Promise<string> {
    const now = i.startedAt;
    const old = await tx.select().from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, i.conversationId), eq(agentFollowUpChains.isCurrent, true))).for('update');
    for (const o of old) {
      if (isLive(o.status as ChainStatus)) await this.finishChain(tx, o, { status: 'cancelled', reason: 'superseded' }, now);
      await tx.update(agentFollowUpChains).set({ isCurrent: false, updatedAt: now }).where(eq(agentFollowUpChains.id, o.id));
    }
    const [row] = await tx
      .insert(agentFollowUpChains)
      .values({
        conversationId: i.conversationId,
        contactId: i.contactId,
        agentId: i.agentId,
        followUpId: i.followUpId,
        origin: i.origin,
        activatedBy: i.activatedBy,
        status: 'active',
        totalSteps: i.totalSteps,
        silenceKind: i.silenceKind,
        chainInboundAt: i.chainInboundAt,
        nextSendAt: i.nextSendAt,
        startedAt: i.startedAt,
      })
      .returning({ id: agentFollowUpChains.id });
    await this.announce(tx, { type: 'follow_up_activated', contactId: i.contactId, key: `${row!.id}:activated`, chainId: row!.id, conversationId: i.conversationId, step: 0, totalSteps: i.totalSteps, origin: i.origin });
    return row!.id;
  }

  /**
   * Anuncia un hecho del seguimiento a las automatizaciones (ADR-87, Fase 4), dentro de la transacción que lo causa y en su propio `SAVEPOINT`: si una regla no se puede encolar, el seguimiento sigue su
   * curso (se registra, sin datos del cliente). La clave identifica el hecho —cadena y suceso—, así una regla corre una sola vez por cada uno. Los emite el motor de seguimientos o una persona: nunca una
   * ejecución de reglas, así que empiezan en profundidad 0.
   */
  private async announce(tx: TenantTx, event: FollowUpEvent): Promise<void> {
    await tx.execute(sql`SAVEPOINT follow_up_announce`);
    try {
      await this.bus.emit(tx, event);
      await tx.execute(sql`RELEASE SAVEPOINT follow_up_announce`);
    } catch (e) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT follow_up_announce`);
      this.log.error({ err: e instanceof Error ? e.message : 'desconocido', chain_id: event.chainId, event: event.type }, 'no se pudo anunciar un hecho del seguimiento a las automatizaciones');
    }
  }

  /** Cuántos mensajes del cliente tiene la conversación (los recuperados cuentan; las notas y los estados no son mensajes del cliente). */
  async silenceOf(tx: TenantTx, conversationId: string): Promise<SilenceKind> {
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.direction, 'in'), MESSAGE_OPEN));
    return silenceKindOf(n?.n ?? 0);
  }

  /** Cierra la cadena con su estado y motivo (no toca los pasos: quien llama decide qué pasa con el pendiente). */
  async finishChain(tx: TenantTx, chain: Pick<Chain, 'id' | 'lastStepSent'>, end: { status: 'finished_no_reply' | 'replied' | 'cancelled'; reason: EndedReason }, now: Date, repliedAt?: Date): Promise<void> {
    await tx
      .update(agentFollowUpChains)
      .set({
        status: end.status,
        endedReason: end.reason,
        endedAt: now,
        nextSendAt: null,
        pausedAt: null,
        pausedBy: null,
        ...(end.status === 'replied' ? { repliedAt: repliedAt ?? now, repliedStep: chain.lastStepSent } : {}),
        updatedAt: now,
      })
      .where(eq(agentFollowUpChains.id, chain.id));
  }

  /**
   * Un paso se resolvió: se anota en la cadena. `nextDue` es la hora del paso siguiente si se armó uno; sin él, la cadena termina (fin natural, o el motivo que cortó la secuencia).
   */
  async stepResolved(tx: TenantTx, chainId: string, r: { position: number; stepStatus: 'sent' | 'skipped' | 'cancelled'; reason: string | null; endsChain: boolean; nextDue: Date | null; sequenceDone: boolean }, now: Date): Promise<void> {
    const [chain] = await tx.select().from(agentFollowUpChains).where(eq(agentFollowUpChains.id, chainId)).limit(1).for('update');
    if (!chain || !isLive(chain.status as ChainStatus)) return;
    const sent = r.stepStatus === 'sent' ? r.position : chain.lastStepSent;
    const end = r.nextDue ? null : endOfChain({ stepStatus: r.stepStatus, reason: r.reason, endsChain: r.endsChain, sequenceDone: r.sequenceDone });
    const fact = (type: FollowUpEvent['type'], step: number, suffix: string): FollowUpEvent => ({ type, contactId: chain.contactId, key: `${chainId}:${suffix}`, chainId, conversationId: chain.conversationId, step, totalSteps: chain.totalSteps, origin: chain.origin as FollowUpEvent['origin'] });
    if (end) {
      await tx.update(agentFollowUpChains).set({ lastStepSent: sent, updatedAt: now }).where(eq(agentFollowUpChains.id, chainId));
      await this.finishChain(tx, { id: chainId, lastStepSent: sent }, end, now);
      if (r.stepStatus === 'sent') await this.announce(tx, fact('follow_up_step_sent', r.position, `step:${r.position}`));
      if (end.status === 'finished_no_reply') await this.announce(tx, fact('follow_up_finished_no_reply', sent, 'finished'));
      return;
    }
    await tx.update(agentFollowUpChains).set({ lastStepSent: sent, nextSendAt: r.nextDue, updatedAt: now }).where(eq(agentFollowUpChains.id, chainId));
    if (r.stepStatus === 'sent') await this.announce(tx, fact('follow_up_step_sent', r.position, `step:${r.position}`));
  }

  // ------------------------------------------------------------------ el cliente responde

  async onEvent(tx: TenantTx, event: DomainEvent): Promise<void> {
    if (event.type === 'opportunity_created' || event.type === 'stage_changed') {
      await tx.execute(sql`SAVEPOINT follow_up_stage`);
      try {
        await this.startForStage(tx, event.contactId, event.type === 'stage_changed' ? event.toStageId : event.stageId, new Date());
        await tx.execute(sql`RELEASE SAVEPOINT follow_up_stage`);
      } catch (e) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT follow_up_stage`);
        this.log.error({ err: e instanceof Error ? e.message : 'desconocido' }, 'no se pudo programar el seguimiento de la etapa (la oportunidad se movió igual)');
      }
      return;
    }
    if (event.type !== 'message_received' || !event.messageId) return;
    await tx.execute(sql`SAVEPOINT follow_up_reply`);
    try {
      await this.clientReplied(tx, event, event.messageId, new Date());
      await tx.execute(sql`RELEASE SAVEPOINT follow_up_reply`);
    } catch (e) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT follow_up_reply`);
      this.log.error({ err: e instanceof Error ? e.message : 'desconocido', conversation_id: event.conversationId }, 'no se pudo anotar la respuesta a un seguimiento (el mensaje del cliente se guardó igual)');
    }
  }

  /**
   * El cliente escribió. Si la conversación tiene una cadena viva —o terminada sin respuesta hace menos de 7 días— pasa a «respondió» al instante: el paso pendiente se cancela, queda una nota interna
   * y se avisa UNA vez al responsable (y a quien la activó si es otra persona). Un mensaje recuperado de días atrás (v19 B3) cuenta como respuesta solo si es posterior al inicio de la cadena, pero no avisa.
   */
  private async clientReplied(tx: TenantTx, event: Extract<DomainEvent, { type: 'message_received' }>, messageId: string, now: Date): Promise<void> {
    // Primero la fila de la conversación (si no, la ingesta y el motor se bloquearían en orden contrario)
    const [conv] = await tx.select({ id: conversations.id, ownerId: conversations.ownerId, channelAccountId: conversations.channelAccountId }).from(conversations).where(eq(conversations.id, event.conversationId)).limit(1).for('update');
    if (!conv) return;
    const [chain] = await tx.select().from(agentFollowUpChains).where(and(eq(agentFollowUpChains.conversationId, conv.id), eq(agentFollowUpChains.isCurrent, true))).limit(1).for('update');
    if (!chain) return;
    const [m] = await tx.select({ sentAt: messages.sentAt, direction: messages.direction }).from(messages).where(eq(messages.id, messageId)).limit(1);
    if (!m || m.direction !== 'in' || m.sentAt.getTime() <= chain.chainInboundAt.getTime()) return; // un mensaje anterior a la cadena no es respuesta a ella
    const applies = replyApplies({ status: chain.status as ChainStatus, endedAt: chain.endedAt }, m.sentAt);
    if (!applies) return;
    if (applies === 'replied') {
      // Si no ha salido ningún paso aún: el cliente respondió al mensaje del equipo, no al seguimiento. La cadena se cierra en silencio (sin marcar «respondió», sin nota, sin aviso, sin disparar reglas y sin inflar la analítica).
      if (chain.lastStepSent === 0) {
        await this.finishChain(tx, chain, { status: 'cancelled', reason: 'client_replied_early' }, now);
        await tx.update(agentFollowUpRuns).set({ status: 'cancelled', reason: 'client_replied_early', processedAt: now, processingStartedAt: null, updatedAt: now }).where(and(eq(agentFollowUpRuns.chainId, chain.id), eq(agentFollowUpRuns.status, 'pending')));
        await writeAudit(tx, { entityType: 'conversation', entityId: conv.id, field: 'ai_follow_up_chain', oldValue: { status: chain.status }, newValue: { status: 'cancelled', reason: 'client_replied_early' }, source: 'automation' });
        return;
      }
      await this.finishChain(tx, chain, { status: 'replied', reason: 'client_replied' }, now, m.sentAt);
      await tx.update(agentFollowUpRuns).set({ status: 'cancelled', reason: 'client_replied', processedAt: now, processingStartedAt: null, updatedAt: now }).where(and(eq(agentFollowUpRuns.chainId, chain.id), eq(agentFollowUpRuns.status, 'pending')));
    } else {
      // Terminó sin respuesta y ahora respondió: «recuperado»
      await tx.update(agentFollowUpChains).set({ status: 'replied', repliedAt: m.sentAt, repliedStep: chain.lastStepSent, recovered: true, endedReason: 'client_replied', updatedAt: now }).where(eq(agentFollowUpChains.id, chain.id));
    }
    await writeAudit(tx, { entityType: 'conversation', entityId: conv.id, field: 'ai_follow_up_chain', oldValue: { status: chain.status }, newValue: { status: 'replied', step: chain.lastStepSent, recovered: applies === 'recovered' }, source: 'automation' });
    if (event.historical) return; // lo recuperado de días atrás se anota, pero no avisa a nadie ni dispara reglas
    await this.announce(tx, { type: 'follow_up_replied', contactId: chain.contactId, key: `${chain.id}:replied`, chainId: chain.id, conversationId: conv.id, step: chain.lastStepSent, totalSteps: chain.totalSteps, origin: chain.origin as FollowUpEvent['origin'] });
    await this.note(tx, { id: conv.id, channelAccountId: conv.channelAccountId }, `El cliente respondió al seguimiento (después del paso ${chain.lastStepSent}).`, now);
    const recipients = [...new Set([conv.ownerId, chain.activatedBy].filter((x): x is string => !!x))];
    if (recipients.length === 0) return;
    const notices = await this.notifications.recordFollowUpReply(tx, { conversationId: conv.id, messageId, recipients });
    if (notices.length === 0) return;
    const org = TenantContext.current().organizationId;
    // En lugar del aviso de «mensaje nuevo» de esta misma respuesta (un solo aviso por suceso): se le quita a estas personas
    this.realtime.suppressInboundPush(messageId, notices.map((n) => n.userId));
    this.db.afterCommit(() => {
      this.realtime.notify(org, notices.map((n) => ({ ...n, conversationId: conv.id })));
      void this.push.notifyFollowUpReply(notices, { conversationId: conv.id, messageId, step: chain.lastStepSent }); // el gancho ya corre dentro del contexto de la empresa: volver a abrirlo lo rechaza
    });
  }

  private async note(tx: TenantTx, c: { id: string; channelAccountId: string }, text: string, now: Date): Promise<void> {
    await tx.insert(messages).values({ conversationId: c.id, channelAccountId: c.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: text.slice(0, 2000), status: 'internal', sentAt: now });
  }

  /** Cadenas vivas de las conversaciones dadas (para llenar la lista del Inbox). */
  async currentFor(tx: TenantTx, conversationIds: readonly string[]): Promise<Map<string, Chain>> {
    if (conversationIds.length === 0) return new Map();
    const rows = await tx.select().from(agentFollowUpChains).where(and(inArray(agentFollowUpChains.conversationId, [...conversationIds]), eq(agentFollowUpChains.isCurrent, true)));
    return new Map(rows.map((r) => [r.conversationId, r]));
  }
}

export function chainView(c: Chain, by?: { id: string; name: string }): ChainView {
  return {
    id: c.id,
    status: c.status as ChainStatus,
    origin: c.origin as ChainOrigin,
    step: c.lastStepSent,
    total: c.totalSteps,
    next_send_at: c.nextSendAt?.toISOString() ?? null,
    silence_kind: c.silenceKind as SilenceKind,
    ended_reason: (c.endedReason as EndedReason | null) ?? null,
    activated_by: c.activatedBy ? { id: c.activatedBy, name: shownName(by?.name) === 'Una persona del equipo' ? 'Alguien del equipo' : (by?.name ?? 'Alguien del equipo') } : null,
    started_at: c.startedAt.toISOString(),
    ended_at: c.endedAt?.toISOString() ?? null,
    replied_at: c.repliedAt?.toISOString() ?? null,
    replied_step: c.repliedStep ?? null,
    recovered: c.recovered,
    paused_at: c.pausedAt?.toISOString() ?? null,
    stage: null,
  };
}

/** Cuánto tiempo se muestra «Respondió al paso N» en la lista (se exporta para la lista y los filtros). */
export { REPLIED_CHIP_MS, isNull };
