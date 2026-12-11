import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentFollowUpChains, appointments, automationRuns, automations, contacts, contactTags, conversations, messages, tags, type TenantTx } from '../../db';
import { CustomValuesService } from '../custom-fields';
import { DomainEventBus, isAppointmentEventType, isFollowUpEventType, type AppointmentEvent, type AppointmentFacts, type AutomationOrigin, type DomainEvent } from '../events';
import { contextOf, isFollowUpField, matchesTrigger, meetsConditions, MAX_DEPTH, MAX_RUNS_PER_CONTACT_HOUR, type ConditionDef, type ContactFacts, type FollowUpChainStatus, type FollowUpFacts, type FollowUpSilence } from './automation-model';

const DAY_MS = 86_400_000;
/** ¿Alguna condición necesita saber del seguimiento de la IA o de si el cliente alguna vez escribió? (solo entonces se consulta: no se encarece cada mensaje). */
export const needsFollowUpFacts = (conditions: readonly ConditionDef[]): boolean => conditions.some((c) => isFollowUpField(c.field));

/**
 * Convierte los hechos del negocio en ejecuciones en cola (M9.3, ADR-54; F20). Se registra una vez en el bus de hechos y corre DENTRO de la transacción de quien causó el hecho: la ejecución
 * nace o no nace junto con él, y las condiciones se evalúan con el estado exacto de ese instante. Aquí NO se hace nada de negocio (eso lo hace el motor, después): solo se decide qué reglas
 * reaccionan, con tres defensas contra cascadas:
 *  - **profundidad**: lo que una regla provoca puede disparar otra regla, hasta {@link MAX_DEPTH} niveles;
 *  - **ciclo**: una regla que ya participó en la cadena no vuelve a dispararse por lo que ella misma provocó (queda registrado como omitido);
 *  - **tope por hora**: una regla ejecuta a lo sumo {@link MAX_RUNS_PER_CONTACT_HOUR} veces por contacto por hora.
 * Una regla ejecuta una sola vez por hecho (índice único por regla y hecho).
 */
@Injectable()
export class AutomationEnqueueService implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(DomainEventBus) private readonly bus: DomainEventBus,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.bus.subscribe((tx, event, origin) => this.onEvent(tx, event, origin));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async onEvent(tx: TenantTx, event: DomainEvent, origin: AutomationOrigin | null): Promise<void> {
    // Un mensaje recuperado de días atrás (v19 B3, «ponerse al día») es un dato, no un hecho nuevo: no dispara reglas
    if (event.type === 'message_received' && event.historical) return;
    const rules = await tx
      .select()
      .from(automations)
      .where(and(eq(automations.triggerType, event.type), eq(automations.status, 'active'), isNull(automations.deletedAt)));
    const matching = rules.filter((r) => matchesTrigger(r.triggerType as DomainEvent['type'], r.triggerFilter, event));
    if (matching.length === 0) return;
    let facts: ContactFacts | null | undefined;
    // En un hecho de una cita, las condiciones ven la cita tal como quedó en ese instante
    const appointment: AppointmentFacts | null = isAppointmentEventType(event.type) ? (event as AppointmentEvent) : null;
    // Lo del seguimiento de la IA solo se lee si alguna regla que reacciona a este hecho lo pide; en un hecho del seguimiento, la cadena es la del propio hecho
    const wantsFollowUp = matching.some((r) => needsFollowUpFacts(r.conditions as ConditionDef[]));
    const chainId = isFollowUpEventType(event.type) ? (event as Extract<DomainEvent, { chainId: string }>).chainId : null;
    const factsOnce = async (): Promise<ContactFacts | null> => {
      if (facts === undefined) {
        const contact = await this.factsOf(tx, event.contactId);
        facts = contact ? { ...contact, appointment, ...(wantsFollowUp ? await this.followUpFactsOf(tx, event.contactId, chainId) : {}) } : null;
      }
      return facts;
    };
    for (const r of matching) await this.consider(tx, r, { contactId: event.contactId, eventType: event.type, eventKey: event.key, context: contextOf(event) }, origin, factsOnce);
  }

  /**
   * Otra regla pide ejecutar a esta (acción «ejecutar otra automatización», M9.5): pasa por LAS MISMAS defensas que un hecho (profundidad, ciclo, tope por hora) y por sus condiciones, y deja
   * una ejecución en cola (no corre dentro de la de quien la llama). Devuelve qué pasó para que quien llama lo anote en su paso.
   */
  async callRule(tx: TenantTx, rule: typeof automations.$inferSelect, contactId: string, origin: AutomationOrigin | null, key: string, appointmentId: string | null = null): Promise<'queued' | 'skipped' | 'no_match' | 'duplicate'> {
    const context = { caller_run_id: origin?.runId ?? null, ...(appointmentId ? { appointment_id: appointmentId } : {}) };
    return this.consider(tx, rule, { contactId, eventType: 'rule_call', eventKey: key, context }, origin, async () => {
      const facts = await this.factsOf(tx, contactId);
      if (!facts) return null;
      const followUp = needsFollowUpFacts(rule.conditions as ConditionDef[]) ? await this.followUpFactsOf(tx, contactId, null) : {};
      return { ...facts, ...followUp, appointment: appointmentId ? await this.appointmentFacts(tx, appointmentId) : null };
    });
  }

  /** Lo que se sabe de una cita para evaluar condiciones (al llamar una regla a otra se lee como está ahora). */
  async appointmentFacts(tx: TenantTx, appointmentId: string): Promise<AppointmentFacts | null> {
    const [a] = await tx.select({ typeId: appointments.typeId, agendaId: appointments.agendaId, ownerId: appointments.ownerId, createdVia: appointments.createdVia, status: appointments.status }).from(appointments).where(eq(appointments.id, appointmentId)).limit(1);
    return a ? { ...a, createdVia: a.createdVia as AppointmentFacts['createdVia'], status: a.status as AppointmentFacts['status'] } : null;
  }

  private async consider(
    tx: TenantTx,
    r: typeof automations.$inferSelect,
    ev: { contactId: string; eventType: string; eventKey: string; context: Record<string, unknown> },
    origin: AutomationOrigin | null,
    getFacts: () => Promise<ContactFacts | null>,
  ): Promise<'queued' | 'skipped' | 'no_match' | 'duplicate'> {
    const depth = origin ? origin.depth + 1 : 0;
    const base = { automationId: r.id, contactId: ev.contactId, eventType: ev.eventType, eventKey: ev.eventKey, context: ev.context, depth, chain: [...(origin?.chain ?? []), r.id], causeRunId: origin?.runId ?? null };
    if (depth > MAX_DEPTH) return this.record(tx, { ...base, status: 'skipped', reason: `Se superó el máximo de ${MAX_DEPTH} reglas encadenadas` });
    if (origin?.chain.includes(r.id)) return this.record(tx, { ...base, status: 'skipped', reason: 'Ciclo: esta regla ya participó en la cadena que la volvió a disparar' });
    const conditions = r.conditions as ConditionDef[];
    if (conditions.length > 0) {
      const facts = await getFacts();
      if (!facts || !meetsConditions(conditions, facts)) return 'no_match'; // no aplica: no deja rastro
    }
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(automationRuns)
      .where(and(eq(automationRuns.automationId, r.id), eq(automationRuns.contactId, ev.contactId), inArray(automationRuns.status, ['queued', 'done', 'failed']), sql`${automationRuns.createdAt} > now() - interval '1 hour'`));
    if (n >= MAX_RUNS_PER_CONTACT_HOUR) return this.record(tx, { ...base, status: 'skipped', reason: `Tope de ${MAX_RUNS_PER_CONTACT_HOUR} ejecuciones por hora para este contacto` });
    return this.record(tx, { ...base, status: 'queued', reason: null });
  }

  private async record(tx: TenantTx, v: { automationId: string; contactId: string; eventType: string; eventKey: string; context: Record<string, unknown>; depth: number; chain: string[]; causeRunId: string | null; status: 'queued' | 'skipped'; reason: string | null }): Promise<'queued' | 'skipped' | 'duplicate'> {
    const rows = await tx
      .insert(automationRuns)
      .values({ ...v, finishedAt: v.status === 'skipped' ? new Date() : null })
      .onConflictDoNothing()
      .returning({ id: automationRuns.id });
    return rows.length === 0 ? 'duplicate' : v.status;
  }

  /**
   * Lo que las condiciones del seguimiento necesitan (ADR-87): la cadena indicada o, sin ella, la más reciente del contacto (la viva primero), y si el contacto alguna vez escribió. Solo se llama cuando una
   * condición lo pide.
   */
  async followUpFactsOf(tx: TenantTx, contactId: string, chainId: string | null): Promise<{ followUp: FollowUpFacts | null; neverReplied: boolean }> {
    const where = chainId ? eq(agentFollowUpChains.id, chainId) : and(eq(agentFollowUpChains.contactId, contactId), eq(agentFollowUpChains.isCurrent, true));
    const [chain] = await tx
      .select({ status: agentFollowUpChains.status, lastStepSent: agentFollowUpChains.lastStepSent, silenceKind: agentFollowUpChains.silenceKind, startedAt: agentFollowUpChains.startedAt, lastInboundAt: conversations.lastInboundAt })
      .from(agentFollowUpChains)
      .innerJoin(conversations, and(eq(conversations.organizationId, agentFollowUpChains.organizationId), eq(conversations.id, agentFollowUpChains.conversationId)))
      .where(where)
      .orderBy(sql`(${agentFollowUpChains.status} IN ('active', 'paused')) DESC`, desc(agentFollowUpChains.startedAt))
      .limit(1);
    const [anyInbound] = await tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(conversations, and(eq(conversations.organizationId, messages.organizationId), eq(conversations.id, messages.conversationId)))
      .where(and(eq(conversations.contactId, contactId), eq(messages.direction, 'in'), sql`${messages.status} <> 'internal' AND ${messages.kind} <> 'note'`))
      .limit(1);
    const since = chain ? (chain.lastInboundAt ?? chain.startedAt) : null;
    return {
      neverReplied: !anyInbound,
      followUp: chain && since ? { status: chain.status as FollowUpChainStatus, step: chain.lastStepSent, silence: chain.silenceKind as FollowUpSilence, idleDays: Math.max(0, Math.floor((Date.now() - since.getTime()) / DAY_MS)) } : null,
    };
  }

  /** Lo que se sabe del contacto para evaluar condiciones; null si ya no existe. */
  async factsOf(tx: TenantTx, contactId: string): Promise<ContactFacts | null> {
    const [c] = await tx.select({ source: contacts.source, ownerId: contacts.ownerId, consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) return null;
    const customs = (await this.custom.valuesFor(tx, 'contact', [contactId])).get(contactId) ?? {};
    const tagRows = await tx
      .select({ id: contactTags.tagId })
      .from(contactTags)
      .innerJoin(tags, and(eq(tags.organizationId, contactTags.organizationId), eq(tags.id, contactTags.tagId)))
      .where(and(eq(contactTags.contactId, contactId), isNull(tags.deletedAt)));
    return { customs, tagIds: new Set(tagRows.map((t) => t.id)), source: c.source, ownerId: c.ownerId, consent: c.consent };
  }
}
