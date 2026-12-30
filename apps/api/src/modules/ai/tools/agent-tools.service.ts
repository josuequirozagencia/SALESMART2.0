import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, gte, inArray, isNull, sql } from 'drizzle-orm';
import { humanOwner } from '../../agent-seats';
import { aiToolCalls, appointmentTypes, contacts, conversations, Database, messages, tasks, type TenantTx } from '../../../db';
import { ValidationError } from '../../../errors';
import type { AppLogger } from '../../../logger';
import { APP_LOGGER } from '../../../tokens';
import { AiBookingService, formatWhen, type AiAgendaSetting, type AiRefused } from '../../appointments';
import { writeAudit } from '../../audit';
import { canAiReplaceName, ContactsService, MAX_AI_NAME_CHANGES, validateContactName } from '../../contacts';
import { CustomValuesService } from '../../custom-fields';
import { OpportunitiesService } from '../../opportunities';
import { MAX_INTEREST, QualificationService, type AiBlocked } from '../../qualification';
import { AiLimitsService } from '../../platform';
import { TaskNoticesService } from '../../task-notices';
import { AgentsService } from '../agents/agents.service';
import type { ToolCall } from '../ai.ports';
import { ProductShareService, type PhotoPreview, type PhotoTurn } from './product-share.service';
import { DAY_WORDS, dayMatches, nextDays, parseCompanyTime, resolveDay, sayDay, sayWhen, slotsByDay, wallClock, type DayWord } from './agenda-time';
import type { MeetingItem } from './meeting-link';
import { MAX_AI_TASKS_PER_DAY, MAX_APPOINTMENT_NOTES, MAX_CANCEL_REASON, MAX_TASK_DAYS, MAX_TASK_NOTES, MAX_TASK_TITLE, parseArgs, TOOL_BOOK, TOOL_CANCEL, TOOL_CHECK_AVAILABILITY, TOOL_CREATE_TASK, TOOL_MOVE_STAGE, TOOL_NAMES, TOOL_QUALIFY, TOOL_RESCHEDULE, TOOL_SHARE_PHOTOS, TOOL_TRANSFER, TOOL_UPDATE_FIELDS, TOOL_UPDATE_NAME, type AgendaConfig, type ContactAppointmentItem, type StageTargetItem, type ToolConfig, type ToolName } from './tool-defs';

export interface ToolContext {
  readonly agentId: string;
  readonly agentName: string;
  /** Sin conversación (simulador de prueba) no se escribe nada: `dryRun`. */
  readonly conversationId: string | null;
  readonly contactId: string | null;
  /** Valida y dice qué haría, pero NO escribe ni registra nada (el simulador de prueba). */
  readonly dryRun: boolean;
  readonly now: Date;
  /** V26 · 26.3: las fotos que este turno puede enviar; sin esto, la herramienta de fotos se rechaza. */
  readonly photos?: PhotoTurn | null;
  /** V26 · 26.4: en el simulador, el catálogo del departamento elegido; aquí se anota lo que se habría enviado. */
  readonly preview?: PhotoPreview | null;
  /** V28 PR 6: la hora del mensaje del cliente que se atiende: junto con la conversación y la hora elegida, forma la llave que impide agendar dos veces si el turno se reintenta. */
  readonly turnAt?: Date | null;
  /** V28 PR 6: el departamento (en el simulador, el elegido; en vivo, el de la conversación) para el horario de atención. */
  readonly queueId?: string | null;
  /** El cliente está pidiendo mover o cancelar una cita que ya tiene: mientras no se cambie, no se le agenda otra (quedarían las dos). */
  readonly wantsChange?: boolean;
}

export type ToolOutcome = 'done' | 'unchanged' | 'rejected' | 'error' | 'simulated';

export interface ToolResult {
  readonly tool: string;
  readonly outcome: ToolOutcome;
  /** Lo que se le devuelve al modelo (y se muestra en «qué hizo el agente»). Sin datos de otras personas. */
  readonly detail: string;
  /** Lo que el servidor validó y usó (nunca el texto crudo del modelo). */
  readonly args: Record<string, unknown>;
  /** La herramienta pide pasar la conversación a una persona (lo hace quien llama, después de enviar las respuestas). */
  readonly transfer: boolean;
  /** Una frase para la nota interna de la conversación («guardó en la ficha: ciudad = Guayaquil»); null si no hubo cambios. */
  readonly summary: string | null;
}

/** Quita los caracteres de control (salto de línea incluido) y deja el texto en una línea acotada. */
const clean = (v: unknown, max: number): string =>
  typeof v === 'string'
    ? [...v]
        .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
const short = (v: unknown): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
};
const wanted = (schedule: boolean, price: boolean): string => (schedule && price ? 'quiere horarios y precios' : schedule ? 'quiere horarios' : 'quiere precios');
const QUALIFY_BLOCKED_TEXT: Readonly<Record<AiBlocked, string>> = {
  unavailable: 'el contacto no está disponible',
  opted_out: 'el contacto pidió no recibir mensajes: no se modifica su ficha',
  removed_recently: 'una persona del equipo quitó la calificación hace poco: no la vuelvas a poner',
};
const result = (tool: string, outcome: ToolOutcome, detail: string, extra: Partial<Pick<ToolResult, 'args' | 'transfer' | 'summary'>> = {}): ToolResult => ({ tool, outcome, detail, args: extra.args ?? {}, transfer: extra.transfer ?? false, summary: extra.summary ?? null });

/**
 * Ejecuta las herramientas que pide el modelo (M8.5b, ADR-53; F17). **Todo se valida aquí con lo que el AGENTE tiene permitido**, no con lo que el modelo diga: un campo que no está en su lista, una
 * herramienta apagada, un argumento mal formado o un contacto que pidió no recibir mensajes se rechazan con el motivo, que vuelve al modelo. Lo que sí se hace queda en la auditoría con origen `ai`
 * (valor anterior y nuevo) y en `ai_tool_calls` (solo inserción). Reglas de F17: la IA **no pisa un campo que editó una persona** ni vacía campos; las tareas van al responsable de la conversación,
 * con tope diario y sin duplicados. Cada llamada es su propia transacción: una que falla no deshace las otras.
 */
@Injectable()
export class AgentToolsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(TaskNoticesService) private readonly taskNotices: TaskNoticesService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(ProductShareService) private readonly share: ProductShareService,
    @Inject(AiLimitsService) private readonly limits: AiLimitsService,
    @Inject(AiBookingService) private readonly booking: AiBookingService,
    @Inject(ContactsService) private readonly contactsSvc: ContactsService,
    @Inject(OpportunitiesService) private readonly opportunitiesSvc: OpportunitiesService,
    @Inject(QualificationService) private readonly qualification: QualificationService,
  ) {}

  /** Qué puede hacer el agente: sus campos permitidos que siguen existiendo y activos, y sus interruptores. */
  async configFor(agentId: string): Promise<ToolConfig> {
    const s = await this.agents.runtimeSettings(agentId);
    const fields = s.captureFields.length > 0 ? await this.db.withTenant((tx) => this.custom.contactFields(tx, s.captureFields)) : [];
    const agenda = await this.agendaConfig(s);
    return { fields, tasksEnabled: s.tasksEnabled, transferEnabled: s.transferEnabled, nameEnabled: s.updateNameEnabled, ...(s.qualifyEnabled ? { qualify: { notes: s.qualifyNotes } } : {}), ...(agenda ? { agenda } : {}), ...(s.pipelineEnabled ? { pipeline: { rules: s.pipelineRules, create: s.pipelineCreate } } : {}) };
  }

  /** La etapa de ESTE cliente y a dónde puede avanzarlo el agente ahora (ADR-96). Se arma por conversación; sin contacto (simulador) se ofrecen todas las etapas permitidas. */
  async stageFor(cfg: ToolConfig, contactId: string | null): Promise<ToolConfig> {
    if (!cfg.pipeline) return cfg;
    const { rules, create } = cfg.pipeline;
    const plan = await this.db.withTenant((tx) => this.opportunitiesSvc.aiStagePlan(tx, contactId, rules.map((r) => r.stage_id), create));
    const targets: StageTargetItem[] = plan.targets.map((t, i) => ({ code: `E${i + 1}`, id: t.stageId, name: t.stageName, pipelineName: t.pipelineName, when: rules.find((r) => r.stage_id === t.stageId)?.when ?? '' }));
    return { ...cfg, stage: { current: plan.current, targets } };
  }

  /**
   * Se le ofrece al modelo la herramienta del nombre solo si ESTE contacto se puede renombrar: lo puso un perfil, la IA o es un nombre automático, y no pidió dejar de recibir mensajes. Sin contacto (el simulador sin
   * elegir uno) se deja ofrecida y se prueba en seco. El servidor lo vuelve a comprobar al ejecutar: lo que el modelo diga no cuenta.
   */
  async nameFor(cfg: ToolConfig, contactId: string | null): Promise<ToolConfig> {
    if (cfg.nameEnabled !== true || contactId === null) return cfg;
    const [c] = await this.db.withTenant((tx) => tx.select({ name: contacts.name, nameSource: contacts.nameSource, consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1));
    return { ...cfg, nameReplaceable: c !== undefined && c.consent !== 'revoked' && canAiReplaceName(c.nameSource, c.name) };
  }

  /** ADR-102: no se ofrece la herramienta de calificar si a ESTE contacto ahora no se le puede marcar. Sin contacto (simulador) se ofrece y se prueba en seco. */
  async qualifyFor(cfg: ToolConfig, contactId: string | null): Promise<ToolConfig> {
    if (!cfg.qualify || contactId === null) return cfg;
    const blocked = await this.db.withTenant((tx) => this.qualification.aiBlockedIn(tx, contactId));
    return { ...cfg, qualifyBlocked: blocked !== null };
  }

  /** Los tipos de cita que el agente puede agendar HOY: los que tiene vinculados, siguen vigentes y permiten que la IA agende. Sin ninguno, no hay herramientas de agenda. */
  private async agendaConfig(s: { agendaEnabled: boolean; agendaMode: 'owner' | 'shared'; agendaId: string | null; appointmentTypeIds: string[] }): Promise<AgendaConfig | null> {
    if (!s.agendaEnabled || s.appointmentTypeIds.length === 0) return null;
    const limit = (await this.limits.resolve()).agendaActionsPerConversation; // plataforma: ANTES de la transacción de negocio
    const timeZone = await this.booking.timeZone();
    const rows = await this.db.withTenant((tx) =>
      tx
        .select({ id: appointmentTypes.id, name: appointmentTypes.name, duration: appointmentTypes.durationMinutes, min: appointmentTypes.durationMinMinutes, max: appointmentTypes.durationMaxMinutes, modality: appointmentTypes.modality })
        .from(appointmentTypes)
        .where(and(inArray(appointmentTypes.id, s.appointmentTypeIds), isNull(appointmentTypes.archivedAt), eq(appointmentTypes.aiCanBook, true)))
        .orderBy(asc(appointmentTypes.name), asc(appointmentTypes.id)),
    );
    if (rows.length === 0) return null;
    const now = new Date();
    return { timeZone, nowText: sayWhen(now, timeZone), calendarText: nextDays(now, timeZone), types: rows.map((t, i) => ({ code: `T${i + 1}`, id: t.id, name: t.name, durationMinutes: t.duration, minMinutes: t.min, maxMinutes: t.max, modality: t.modality })), mode: s.agendaMode, agendaId: s.agendaId, actionLimit: limit };
  }

  /**
   * Las citas que el cliente de esta conversación ya tiene y el agente puede cambiar (PR 7). Se arma por conversación y se le da al modelo con códigos A1, A2… (nunca ids). Sin agenda en el agente, o en una
   * prueba sin conversación, no hay ninguna y no se ofrece ninguna herramienta de cambio.
   */
  async appointmentsFor(cfg: ToolConfig, conversationId: string | null): Promise<ToolConfig> {
    if (!cfg.agenda || conversationId === null) return cfg;
    const { timeZone, items } = await this.booking.upcoming({ conversationId, allowedTypeIds: cfg.agenda.types.map((t) => t.id) });
    if (items.length === 0) return cfg;
    const appointments: ContactAppointmentItem[] = items.map((a, i) => ({ code: `A${i + 1}`, id: a.id, typeName: a.typeName, when: sayWhen(a.startsAt, timeZone), canReschedule: a.canReschedule, canCancel: a.canCancel, reasonRequired: a.reasonRequired }));
    return { ...cfg, appointments };
  }

  /** Las videollamadas que el cliente de esta conversación tiene por delante, con su enlace. Con o sin agenda en el agente. */
  async meetingsFor(conversationId: string): Promise<MeetingItem[]> {
    const { timeZone, items } = await this.booking.meetings({ conversationId });
    return items.map((m) => ({ typeName: m.typeName, when: sayWhen(m.startsAt, timeZone), whenText: formatWhen(m.startsAt, timeZone), url: m.url, state: m.state }));
  }

  async execute(cfg: ToolConfig, ctx: ToolContext, call: ToolCall): Promise<ToolResult> {
    if (!(TOOL_NAMES as readonly string[]).includes(call.name)) return result(call.name.slice(0, 40), 'rejected', 'esa herramienta no existe');
    const tool = call.name as ToolName;
    const args = parseArgs(call);
    if (args === null) return this.finish(ctx, tool, result(tool, 'rejected', 'los argumentos no son válidos'));
    try {
      switch (tool) {
        case TOOL_MOVE_STAGE:
          return await this.moveStage(cfg, ctx, args);
        case TOOL_QUALIFY:
          return await this.qualify(cfg, ctx, args);
        case TOOL_UPDATE_FIELDS:
          return await this.updateFields(cfg, ctx, args);
        case TOOL_UPDATE_NAME:
          return await this.updateName(cfg, ctx, args);
        case TOOL_CREATE_TASK:
          return await this.createTask(cfg, ctx, args);
        case TOOL_TRANSFER:
          return await this.transfer(cfg, ctx, args);
        case TOOL_SHARE_PHOTOS:
          return await this.sharePhotos(cfg, ctx, args);
        case TOOL_CHECK_AVAILABILITY:
          return await this.checkAvailability(cfg, ctx, args);
        case TOOL_BOOK:
          return await this.bookAppointment(cfg, ctx, args);
        case TOOL_RESCHEDULE:
          return await this.rescheduleAppointment(cfg, ctx, args);
        case TOOL_CANCEL:
          return await this.cancelAppointment(cfg, ctx, args);
      }
    } catch (e) {
      this.log.error({ err: e, tool, conversation_id: ctx.conversationId }, 'falló una herramienta del agente de IA'); // sin el contenido de la conversación
      return this.finish(ctx, tool, result(tool, 'error', 'no se pudo completar'));
    }
  }

  // ------------------------------------------------------------------ calificación del prospecto (ADR-102)

  private async qualify(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    if (!cfg.qualify) return this.finish(ctx, TOOL_QUALIFY, result(TOOL_QUALIFY, 'rejected', 'este agente no puede calificar prospectos'));
    const interest = clean(args['interest'], MAX_INTEREST);
    const wantsSchedule = args['wants_schedule'] === true;
    const wantsPrice = args['wants_price'] === true;
    if (interest === '') return this.finish(ctx, TOOL_QUALIFY, result(TOOL_QUALIFY, 'rejected', 'falta el área o producto que le interesa'));
    if (!wantsSchedule && !wantsPrice) return this.finish(ctx, TOOL_QUALIFY, result(TOOL_QUALIFY, 'rejected', 'todavía no califica: no pidió horarios ni precios'));
    const saved = { interest, wants_schedule: wantsSchedule, wants_price: wantsPrice };
    if (ctx.dryRun || ctx.contactId === null || ctx.conversationId === null) {
      return result(TOOL_QUALIFY, 'simulated', `marcaría como prospecto calificado: «${interest}» (${wanted(wantsSchedule, wantsPrice)})`, { args: saved });
    }
    const { contactId, conversationId } = ctx;
    return this.db.withTenant(async (tx) => {
      const blocked = await this.qualification.aiBlockedIn(tx, contactId, ctx.now);
      let r: ToolResult;
      if (blocked) r = result(TOOL_QUALIFY, 'rejected', QUALIFY_BLOCKED_TEXT[blocked], { args: saved });
      else {
        const [last] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.direction, 'in'))).orderBy(desc(messages.sentAt), desc(messages.id)).limit(1);
        const out = await this.qualification.markByAiIn(tx, { contactId, agentId: ctx.agentId, conversationId, messageId: last?.id ?? null, interest, wantsSchedule, wantsPrice, now: ctx.now });
        const what = `«${out.interest}» (${wanted(out.wantsSchedule, out.wantsPrice)})`;
        const summary = out.status === 'created' ? `marcó como prospecto calificado: ${what}` : out.status === 'updated' ? `completó la calificación: ${what}` : null;
        r = result(TOOL_QUALIFY, out.status === 'unchanged' ? 'unchanged' : 'done', out.status === 'unchanged' ? 'ya estaba marcado' : `calificado: ${what}`, { args: saved, summary });
      }
      await this.record(tx, ctx, conversationId, contactId, r, null);
      return r;
    });
  }

  // ------------------------------------------------------------------ etapa de venta (ADR-96)

  private async moveStage(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const target = cfg.stage?.targets.find((t) => t.code === args['stage']);
    if (!cfg.pipeline || !target) return this.finish(ctx, TOOL_MOVE_STAGE, result(TOOL_MOVE_STAGE, 'rejected', 'no puedes mover al cliente a esa etapa: usa uno de los códigos de la lista'));
    const saved = { stage: target.name };
    if (ctx.dryRun || ctx.contactId === null || ctx.conversationId === null) return result(TOOL_MOVE_STAGE, 'simulated', `movería la oportunidad a «${target.name}»`, { args: saved });
    const { contactId, conversationId } = ctx;
    const create = cfg.pipeline.create;
    return this.db.withTenant(async (tx) => {
      const [c] = await tx.select({ consent: contacts.consent, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
      let r: ToolResult;
      let opportunityId: string | null = null;
      if (!c) r = result(TOOL_MOVE_STAGE, 'rejected', 'el contacto no está disponible', { args: saved });
      else if (c.consent === 'revoked') r = result(TOOL_MOVE_STAGE, 'rejected', 'el contacto pidió no recibir mensajes: no se modifica su ficha', { args: saved });
      else {
        const [conv] = await tx.select({ ownerId: conversations.ownerId }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
        const out = await this.opportunitiesSvc.moveByAi(tx, { contactId, stageId: target.id, create, ownerId: conv?.ownerId ?? c.ownerId ?? null });
        if (out.status === 'not_allowed') r = result(TOOL_MOVE_STAGE, 'rejected', 'ya no se puede mover a esa etapa (el equipo pudo haberlo movido): sigue la conversación', { args: saved });
        else {
          opportunityId = out.opportunityId;
          const summary = out.status === 'created' ? `creó una oportunidad en «${out.to}»` : `movió la oportunidad de «${out.from}» a «${out.to}»`;
          r = result(TOOL_MOVE_STAGE, 'done', out.status === 'created' ? `oportunidad creada en «${out.to}»` : `movido a «${out.to}»`, { args: saved, summary });
        }
      }
      await this.record(tx, ctx, conversationId, contactId, r, opportunityId);
      return r;
    });
  }

  // ------------------------------------------------------------------ campos del contacto

  private async updateFields(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const entries = Object.entries(args);
    if (cfg.fields.length === 0) return this.finish(ctx, TOOL_UPDATE_FIELDS, result(TOOL_UPDATE_FIELDS, 'rejected', 'este agente no puede guardar datos en la ficha'));
    if (entries.length === 0 || entries.length > 10) return this.finish(ctx, TOOL_UPDATE_FIELDS, result(TOOL_UPDATE_FIELDS, 'rejected', 'indica entre 1 y 10 campos con su valor'));
    const allowed = new Set(cfg.fields.map((f) => f.key));
    const permitted: Record<string, unknown> = {};
    const rejected: Array<{ key: string; reason: string }> = [];
    for (const [k, v] of entries) {
      if (allowed.has(k)) permitted[k] = v;
      else rejected.push({ key: k.slice(0, 40), reason: 'no tienes permiso para ese campo' });
    }
    const why = (): string => rejected.map((r) => `${r.key} (${r.reason})`).join('; ');

    if (ctx.dryRun || ctx.contactId === null || ctx.conversationId === null) {
      const errors = await this.db.withTenant(async (tx) => (await this.custom.validator(tx, 'contact'))(permitted));
      const bad = new Map(errors.map((e) => [String(e.path).replace(/^custom_fields\./, ''), e.message]));
      for (const [k, m] of bad) rejected.push({ key: k, reason: m });
      const ok = Object.entries(permitted).filter(([k]) => !bad.has(k));
      const detail = [ok.length > 0 ? `guardaría ${ok.map(([k, v]) => `${k} = ${short(v)}`).join(', ')}` : '', rejected.length > 0 ? `rechazaría ${why()}` : ''].filter(Boolean).join(' · ');
      return result(TOOL_UPDATE_FIELDS, ok.length > 0 ? 'simulated' : 'rejected', detail, { args: Object.fromEntries(ok) });
    }

    const { contactId, conversationId } = ctx;
    return this.db.withTenant(async (tx) => {
      const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
      let r: ToolResult;
      if (!c) r = result(TOOL_UPDATE_FIELDS, 'rejected', 'el contacto no está disponible');
      else if (c.consent === 'revoked') r = result(TOOL_UPDATE_FIELDS, 'rejected', 'el contacto pidió no recibir mensajes: no se modifica su ficha');
      else {
        const out = await this.custom.applyForAi(tx, contactId, permitted);
        rejected.push(...out.rejected);
        for (const ch of out.changes) await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: `custom.${ch.key}`, oldValue: ch.oldValue, newValue: ch.newValue, source: 'ai' });
        const saved = Object.fromEntries(out.changes.map((ch) => [ch.key, ch.newValue]));
        const detail = [out.changes.length > 0 ? `guardado: ${out.changes.map((ch) => `${ch.key} = ${short(ch.newValue)}`).join(', ')}` : '', out.unchanged.length > 0 ? `ya estaba igual: ${out.unchanged.join(', ')}` : '', rejected.length > 0 ? `no se guardó: ${why()}` : ''].filter(Boolean).join(' · ');
        const outcome: ToolOutcome = out.changes.length > 0 ? 'done' : rejected.length > 0 ? 'rejected' : 'unchanged';
        r = result(TOOL_UPDATE_FIELDS, outcome, detail, { args: saved, summary: out.changes.length > 0 ? `guardó en la ficha: ${out.changes.map((ch) => `${ch.key} = ${short(ch.newValue)}`).join(', ')}` : null });
      }
      await this.record(tx, ctx, conversationId, contactId, r, null);
      return r;
    });
  }

  // ------------------------------------------------------------------ nombre del contacto (Tres mejoras · Parte 1)

  /** Valida el nombre, aplica las reglas de quién puede cambiarlo y deja registro. Dos cambios por conversación como máximo (el primero y una corrección). */
  private async updateName(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    if (cfg.nameEnabled !== true) return this.finish(ctx, TOOL_UPDATE_NAME, result(TOOL_UPDATE_NAME, 'rejected', 'este agente no puede cambiar el nombre del contacto'));
    const checked = validateContactName(args['name']);
    if (!checked.ok) return this.finish(ctx, TOOL_UPDATE_NAME, result(TOOL_UPDATE_NAME, 'rejected', checked.reason));
    const name = checked.name;
    if (ctx.dryRun || ctx.contactId === null || ctx.conversationId === null) {
      // Simulador: dice qué haría, sin escribir. Con un contacto elegido comprueba también si se podría renombrar.
      if (ctx.contactId !== null && cfg.nameReplaceable === false) return result(TOOL_UPDATE_NAME, 'rejected', 'no se cambiaría: el nombre de este contacto lo escribió una persona o el contacto pidió no recibir mensajes', { args: { name } });
      return result(TOOL_UPDATE_NAME, 'simulated', `cambiaría el nombre del contacto a «${name}»`, { args: { name } });
    }
    const { contactId, conversationId } = ctx;
    return this.db.withTenant(async (tx) => {
      const [made] = await tx.select({ n: sql<number>`count(*)::int` }).from(aiToolCalls).where(and(eq(aiToolCalls.conversationId, conversationId), eq(aiToolCalls.tool, TOOL_UPDATE_NAME), eq(aiToolCalls.outcome, 'done')));
      let r: ToolResult;
      if ((made?.n ?? 0) >= MAX_AI_NAME_CHANGES) r = result(TOOL_UPDATE_NAME, 'rejected', `ya cambiaste el nombre ${MAX_AI_NAME_CHANGES} veces en esta conversación: no lo cambies más`, { args: { name } });
      else {
        const out = await this.contactsSvc.setNameByAi(tx, contactId, name);
        if (out.status === 'changed') {
          r = result(TOOL_UPDATE_NAME, 'done', `nombre guardado: ${name}`, { args: { name }, summary: `actualizó el nombre del contacto de «${short(out.before)}» a «${name}»` });
        } else if (out.status === 'unchanged') r = result(TOOL_UPDATE_NAME, 'unchanged', 'el contacto ya se llama así', { args: { name } });
        else if (out.status === 'revoked') r = result(TOOL_UPDATE_NAME, 'rejected', 'el contacto pidió no recibir mensajes: no se modifica su ficha', { args: { name } });
        else if (out.status === 'not_replaceable') r = result(TOOL_UPDATE_NAME, 'rejected', 'el nombre de este contacto lo escribió una persona: no se cambia', { args: { name } });
        else r = result(TOOL_UPDATE_NAME, 'rejected', 'el contacto no está disponible', { args: { name } });
      }
      await this.record(tx, ctx, conversationId, contactId, r, null);
      return r;
    });
  }

  // ------------------------------------------------------------------ tareas

  private async createTask(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    if (!cfg.tasksEnabled) return this.finish(ctx, TOOL_CREATE_TASK, result(TOOL_CREATE_TASK, 'rejected', 'este agente no puede crear tareas'));
    const title = clean(args['title'], MAX_TASK_TITLE);
    const notes = clean(args['notes'], MAX_TASK_NOTES);
    const days = args['due_in_days'];
    if (title === '') return this.finish(ctx, TOOL_CREATE_TASK, result(TOOL_CREATE_TASK, 'rejected', 'falta el título de la tarea'));
    if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_TASK_DAYS)) return this.finish(ctx, TOOL_CREATE_TASK, result(TOOL_CREATE_TASK, 'rejected', `los días deben ser un entero entre 0 y ${MAX_TASK_DAYS}`));
    const dueAt = typeof days === 'number' ? new Date(ctx.now.getTime() + days * 86_400_000) : null;
    const saved = { title, ...(notes ? { notes } : {}), ...(typeof days === 'number' ? { due_in_days: days } : {}) };
    if (ctx.dryRun || ctx.contactId === null || ctx.conversationId === null) return result(TOOL_CREATE_TASK, 'simulated', `crearía la tarea «${title}»${typeof days === 'number' ? ` para dentro de ${days} día(s)` : ''}`, { args: saved });

    const { contactId, conversationId } = ctx;
    return this.db.withTenant(async (tx) => {
      const since = new Date(ctx.now.getTime() - 86_400_000);
      const [made] = await tx.select({ n: sql<number>`count(*)::int` }).from(aiToolCalls).where(and(eq(aiToolCalls.conversationId, conversationId), eq(aiToolCalls.tool, TOOL_CREATE_TASK), eq(aiToolCalls.outcome, 'done'), gt(aiToolCalls.createdAt, since)));
      let r: ToolResult;
      let taskId: string | null = null;
      if ((made?.n ?? 0) >= MAX_AI_TASKS_PER_DAY) r = result(TOOL_CREATE_TASK, 'rejected', `ya se crearon ${MAX_AI_TASKS_PER_DAY} tareas en esta conversación hoy`, { args: saved });
      else {
        const [conv] = await tx.select({ ownerId: conversations.ownerId }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
        const [ct] = await tx.select({ ownerId: contacts.ownerId, consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
        const assignee = (await humanOwner(tx, conv?.ownerId ?? null)) ?? (await humanOwner(tx, ct?.ownerId ?? null)); // ADR-101: las tareas son de personas
        if (!ct) r = result(TOOL_CREATE_TASK, 'rejected', 'el contacto no está disponible', { args: saved });
        else if (assignee === null) r = result(TOOL_CREATE_TASK, 'rejected', 'todavía no hay una persona responsable de esta conversación: se le avisará al equipo', { args: saved });
        else {
          const [dup] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.contactId, contactId), eq(tasks.status, 'open'), isNull(tasks.deletedAt), gt(tasks.createdAt, since), sql`lower(${tasks.title}) = lower(${title})`)).limit(1);
          if (dup) r = result(TOOL_CREATE_TASK, 'unchanged', 'ya existe una tarea igual', { args: saved });
          else {
            const description = `${notes ? `${notes}\n\n` : ''}Creada por el agente de IA ${ctx.agentName}.`;
            const [row] = await tx.insert(tasks).values({ title, description, dueAt, assigneeId: assignee, contactId, createdBy: assignee }).returning({ id: tasks.id });
            taskId = row!.id;
            await this.taskNotices.assignedBySystem(tx, { taskId, assigneeId: assignee });
            await writeAudit(tx, { entityType: 'task', entityId: taskId, newValue: { title, due_at: dueAt?.toISOString() ?? null, assignee_id: assignee, contact_id: contactId, has_description: true }, source: 'ai' });
            r = result(TOOL_CREATE_TASK, 'done', 'tarea creada para el responsable de la conversación', { args: saved, summary: `creó la tarea «${title}»` });
          }
        }
      }
      await this.record(tx, ctx, conversationId, contactId, r, taskId);
      return r;
    });
  }

  // ------------------------------------------------------------------ pasar a una persona

  private async transfer(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    if (!cfg.transferEnabled) return this.finish(ctx, TOOL_TRANSFER, result(TOOL_TRANSFER, 'rejected', 'este agente no puede pasar la conversación a una persona'));
    const reason = clean(args['reason'], 200);
    const r = ctx.dryRun || ctx.conversationId === null ? result(TOOL_TRANSFER, 'simulated', 'pasaría la conversación a una persona', { args: { reason }, transfer: true }) : result(TOOL_TRANSFER, 'done', 'la conversación pasará a una persona del equipo', { args: { reason }, transfer: true });
    return this.finish(ctx, TOOL_TRANSFER, r);
  }

  // ------------------------------------------------------------------ fotos de productos

  /** Lo aceptado se registra al cerrar el turno (cuando se sabe si salió); un rechazo, ahora mismo. */
  private async sharePhotos(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    if (ctx.dryRun && cfg.photos && ctx.preview) return this.share.simulate(ctx.preview, args);
    if (!cfg.photos || !ctx.photos || ctx.dryRun) return this.finish(ctx, TOOL_SHARE_PHOTOS, result(TOOL_SHARE_PHOTOS, 'rejected', 'en esta conversación no se pueden enviar fotos'));
    const r = await this.share.request(ctx.photos, args, ctx.now);
    return r.outcome === 'done' ? r : this.finish(ctx, TOOL_SHARE_PHOTOS, r);
  }

  // ------------------------------------------------------------------ agenda (V28 PR 6, ADR-79)

  private agendaOf(cfg: ToolConfig): { agenda: AgendaConfig; setting: AiAgendaSetting } | null {
    return cfg.agenda ? { agenda: cfg.agenda, setting: { mode: cfg.agenda.mode, agendaId: cfg.agenda.agendaId } } : null;
  }

  /** Solo lee: nunca escribe ni cuenta como acción de agenda. */
  private async checkAvailability(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const a = this.agendaOf(cfg);
    if (!a) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'este agente no puede agendar citas'));
    const type = a.agenda.types.find((t) => t.code === args['appointment_type']);
    if (!type) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', `elige uno de estos tipos de cita: ${a.agenda.types.map((t) => t.code).join(', ')}`));
    const word = args['day'];
    if (word !== undefined && !(DAY_WORDS as readonly unknown[]).includes(word)) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', `day debe ser una de estas palabras: ${DAY_WORDS.join(', ')}`));
    const time = args['time'] === undefined ? null : /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(args['time']).trim());
    if (args['time'] !== undefined && !time) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'la hora debe tener el formato HH:MM de 24 horas'));
    const days = args['days'] === undefined ? (word !== undefined || time ? 1 : 3) : args['days'];
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 7) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'los días deben ser un entero entre 1 y 7'));
    const rawFrom = args['from_date'];
    if (rawFrom !== undefined && (typeof rawFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'la fecha debe tener el formato AAAA-MM-DD'));
    // La palabra del cliente manda sobre la fecha que calculó el modelo, que se equivoca de día; si la fecha cae en ese día de la semana, vale (puede ser el de otra semana)
    const zone = a.agenda.timeZone;
    const fromDay = word !== undefined && !(typeof rawFrom === 'string' && dayMatches(word as DayWord, rawFrom, ctx.now, zone)) ? resolveDay(word as DayWord, ctx.now, zone) : rawFrom;
    const duration = args['duration_minutes'] === undefined ? null : args['duration_minutes'];
    if (duration !== null && (typeof duration !== 'number' || !Number.isInteger(duration))) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'la duración debe ser un número entero de minutos'));
    // Si está moviendo una cita, las horas son las de ESA cita. El modelo la nombra; si no, y el cliente pidió un cambio y solo tiene una, es esa
    const code = args['appointment'];
    const movable = (cfg.appointments ?? []).filter((x) => x.canReschedule);
    const named = code === undefined ? null : movable.find((x) => x.code === code);
    if (named === undefined) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'no encontré esa cita entre las del cliente: usa uno de los códigos de la lista'));
    const moving = named ?? (movable.length === 1 && ctx.wantsChange === true && ctx.conversationId !== null && !(await this.changedRecently(ctx.conversationId, ctx.now)) ? movable[0]! : null);
    const saved = { appointment_type: moving?.typeName ?? type.name, ...(moving ? { moving: true } : {}), days, ...(typeof fromDay === 'string' ? { from_date: fromDay } : {}), ...(word !== undefined ? { day: word } : {}), ...(time ? { time: time[0] } : {}), ...(duration !== null ? { duration_minutes: duration } : {}) };
    const look = (from: string | null, n: number) => this.booking.slots({ conversationId: ctx.conversationId, queueId: ctx.queueId ?? null, typeId: type.id, allowedTypeIds: a.agenda.types.map((t) => t.id), agenda: a.setting, fromDay: from, days: n, durationMinutes: duration, movingId: moving?.id ?? null });
    let r;
    try {
      r = await look(typeof fromDay === 'string' ? fromDay : null, days);
    } catch (e) {
      if (e instanceof ValidationError) return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, 'rejected', 'esa fecha no existe', { args: saved }));
      throw e;
    }
    if (r.status === 'refused') return this.finish(ctx, TOOL_CHECK_AVAILABILITY, this.refusal(TOOL_CHECK_AVAILABILITY, r, saved));
    const outcome: ToolOutcome = ctx.dryRun ? 'simulated' : 'done';
    // Si el modelo miró otras fechas y el cliente nombró un día, ese día se añade: contestar «no hay» de un día que no se consultó era el fallo
    const clientDay = a.agenda.clientDay ?? null;
    const first = typeof fromDay === 'string' ? fromDay : wallClock(ctx.now, zone).day;
    const last = wallClock(new Date(Date.parse(`${first}T12:00:00Z`) + (days - 1) * 86_400_000), 'UTC').day;
    const missing = clientDay && word === undefined && !(typeof rawFrom === 'string' && dayMatches(clientDay.word, rawFrom, ctx.now, zone)) && (clientDay.date < first || clientDay.date > last) ? clientDay : null;
    const own = missing ? await look(missing.date, 1) : null;
    const ownText = missing && own && own.status === 'ok' ? [`El cliente dijo «${missing.word}», que es el ${sayDay(missing.date)}. ${own.slots.length === 0 ? 'Ese día no hay horas libres.' : `Horas libres de ESE día:\n${slotsByDay(own.slots.map((x) => x.startsAt), r.timeZone).join('\n')}`}`] : [];
    // La hora pedida se contesta aquí: el modelo se pierde buscándola en una lista larga
    const askedDay = missing?.date ?? (typeof fromDay === 'string' ? fromDay : clientDay?.date ?? (days === 1 ? first : null));
    const hhmm = time ? `${time[1]!.padStart(2, '0')}:${time[2]}` : null;
    const ofDay = (own?.status === 'ok' ? own.slots : r.slots).map((x) => x.startsAt).filter((x) => wallClock(x, r.timeZone).day === askedDay);
    const timeText = hhmm && askedDay ? [this.askedTime(ofDay, askedDay, hhmm, r.timeZone)] : [];
    const list =
      r.slots.length === 0
        ? `No hay horas libres para «${r.typeName}» en esos días (zona horaria ${r.timeZone}). Prueba con otros días o pasa la conversación a una persona.`
        : [
            `Horas libres para ${moving ? `mover la cita ${moving.code} («${r.typeName}»)` : `«${r.typeName}»`} (${r.durationMinutes} min; hora de la empresa, ${r.timeZone}):`,
            ...slotsByDay(r.slots.map((s) => s.startsAt), r.timeZone),
            r.more ? 'Hay más horas después de la última: consulta desde ese día para verlas.' : 'Es la lista completa de esos días.',
            'Al contestar, di el día y la fecha tal como aparecen en esta lista.',
          ].join('\n');
    const detail = [...timeText, ...ownText, list].join('\n');
    return this.finish(ctx, TOOL_CHECK_AVAILABILITY, result(TOOL_CHECK_AVAILABILITY, outcome, detail, { args: saved }));
  }

  /** «Sí está libre» o «no está libre, las más cercanas son…» para la hora exacta que pidió el cliente. */
  private askedTime(slots: readonly Date[], day: string, hhmm: string, timeZone: string): string {
    const asked = parseCompanyTime(`${day}T${hhmm}`, timeZone);
    if (!asked) return '';
    if (slots.some((x) => x.getTime() === asked.getTime())) return `El ${sayDay(day)} a las ${hhmm} SÍ está libre (${day}T${hhmm}).`;
    if (slots.length === 0) return `El ${sayDay(day)} a las ${hhmm} NO está libre: ese día no hay horas libres.`;
    const near = [...slots].sort((x, y) => Math.abs(x.getTime() - asked.getTime()) - Math.abs(y.getTime() - asked.getTime())).slice(0, 3).sort((x, y) => x.getTime() - y.getTime());
    return `El ${sayDay(day)} a las ${hhmm} NO está libre. Las más cercanas de ese día: ${near.map((x) => wallClock(x, timeZone).time).join(', ')}.`;
  }

  /** El cliente dijo «el jueves» y el modelo eligió una fecha que no es jueves: no se agenda; se le dice cuál es. Null si no hay nada que corregir. */
  private wrongDay(agenda: AgendaConfig, startsAt: Date, now: Date): string | null {
    const c = agenda.clientDay;
    if (!c || dayMatches(c.word, wallClock(startsAt, agenda.timeZone).day, now, agenda.timeZone)) return null;
    return `el cliente dijo «${c.word}», que es el ${sayDay(c.date)}, y pediste el ${sayWhen(startsAt, agenda.timeZone)}. Vuelve a intentarlo con la fecha correcta`;
  }

  /** El rechazo de la agenda, dicho al modelo; con las horas cercanas cuando la pedida no sirve. Si no hay con qué ofrecer horas, la conversación pasa a una persona. */
  private refusal(tool: ToolName, r: AiRefused, args: Record<string, unknown>, agenda?: { asked: Date; timeZone: string }): ToolResult {
    // Con el día y la hora que se entendieron, el modelo ve si se equivocó de día y puede corregirse en el mismo turno
    const asked = agenda && (r.reason === 'slot_unavailable' || r.reason === 'invalid') ? `\nPediste ${sayWhen(agenda.asked, agenda.timeZone)}; ahora es ${sayWhen(new Date(), agenda.timeZone)}. Si te equivocaste de día, corrígelo y vuelve a intentarlo.` : '';
    const near = agenda && r.alternatives.length > 0 ? `\nHoras libres cercanas:\n${slotsByDay(r.alternatives, agenda.timeZone).join('\n')}` : '';
    return result(tool, 'rejected', `${r.message}${asked}${near}`, { args, transfer: r.transfer });
  }

  private async bookAppointment(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const a = this.agendaOf(cfg);
    if (!a) return this.finish(ctx, TOOL_BOOK, result(TOOL_BOOK, 'rejected', 'este agente no puede agendar citas'));
    const type = a.agenda.types.find((t) => t.code === args['appointment_type']);
    if (!type) return this.finish(ctx, TOOL_BOOK, result(TOOL_BOOK, 'rejected', `elige uno de estos tipos de cita: ${a.agenda.types.map((t) => t.code).join(', ')}`));
    const raw = args['starts_at'];
    const startsAt = parseCompanyTime(raw, a.agenda.timeZone);
    if (!startsAt) return this.finish(ctx, TOOL_BOOK, result(TOOL_BOOK, 'rejected', 'la hora de inicio no es válida: usa AAAA-MM-DDTHH:MM con una de las que devolvió check_availability'));
    const duration = args['duration_minutes'] === undefined ? null : args['duration_minutes'];
    if (duration !== null && (typeof duration !== 'number' || !Number.isInteger(duration))) return this.finish(ctx, TOOL_BOOK, result(TOOL_BOOK, 'rejected', 'la duración debe ser un número entero de minutos'));
    const notes = clean(args['notes'], MAX_APPOINTMENT_NOTES);
    const saved = { appointment_type: type.name, starts_at: startsAt.toISOString(), ...(duration !== null ? { duration_minutes: duration } : {}) };
    const allowedTypeIds = a.agenda.types.map((t) => t.id);
    const wrong = this.wrongDay(a.agenda, startsAt, ctx.now);
    if (wrong) return this.finish(ctx, TOOL_BOOK, result(TOOL_BOOK, 'rejected', wrong, { args: saved }));

    // Prueba (simulador): no se agenda nada; se comprueba contra las horas libres de verdad si esa hora serviría
    if (ctx.dryRun || ctx.conversationId === null || ctx.contactId === null) {
      const r = await this.booking.slots({ conversationId: null, queueId: ctx.queueId ?? null, typeId: type.id, allowedTypeIds, agenda: a.setting, from: startsAt, until: new Date(startsAt.getTime() + 60_000), days: 1, durationMinutes: duration, limit: 5 });
      if (r.status === 'refused') return this.refusal(TOOL_BOOK, r, saved);
      const free = r.slots.some((s) => s.startsAt.getTime() === startsAt.getTime());
      return free ? result(TOOL_BOOK, 'simulated', `agendaría «${type.name}» el ${formatWhen(startsAt, r.timeZone)} (zona horaria ${r.timeZone})`, { args: saved }) : result(TOOL_BOOK, 'rejected', 'esa hora no está libre o no cumple las reglas del tipo de cita: consulta de nuevo con check_availability', { args: saved });
    }

    const { conversationId, contactId } = ctx;
    // Tope de acciones de agenda por conversación (plataforma): lo que ya se hizo en esta conversación
    const capped = await this.overLimit(ctx, TOOL_BOOK, conversationId, a.agenda.actionLimit, saved);
    if (capped) return capped;

    // La llave sale del turno, el tipo y la hora: reintentar el mismo turno con la misma elección no duplica (se resume para caber en el límite de la columna)
    const key = `ai:${createHash('sha256').update(`${conversationId}:${(ctx.turnAt ?? ctx.now).getTime()}:${type.id}:${startsAt.getTime()}`).digest('hex').slice(0, 48)}`;
    const r = await this.booking.book({ conversationId, agentId: ctx.agentId, key, typeId: type.id, allowedTypeIds, agenda: a.setting, startsAt, durationMinutes: duration, notes: notes || null, changing: ctx.wantsChange === true && !(await this.changedRecently(conversationId, ctx.now)) });
    if (r.status === 'refused') {
      // Ya tiene una cita: si se puede mover por aquí, se le dice al modelo con qué código
      const movable = r.reason === 'has_appointment' || r.reason === 'max_active' ? (cfg.appointments ?? []).filter((x) => x.canReschedule) : [];
      const hint = movable.length > 0 ? `. Si el cliente quiere otra hora, mueve la que ya tiene con ${TOOL_RESCHEDULE} (${movable.map((x) => `${x.code} · ${x.typeName} · ${x.when}`).join('; ')})` : '';
      return this.finish(ctx, TOOL_BOOK, this.refusal(TOOL_BOOK, { ...r, message: `${r.message}${hint}` }, saved, { asked: startsAt, timeZone: a.agenda.timeZone }));
    }
    const when = formatWhen(r.startsAt, r.timeZone);
    const lines = [`Cita agendada: «${r.typeName}» el ${when} (zona horaria ${r.timeZone}).`];
    if (!r.withAdvisor) lines.push('Todavía no tiene asesor: el equipo la verá y se la asignará.');
    if (r.video) {
      if (r.video.state === 'ready' && r.video.url) lines.push(`Enlace de la videollamada: ${r.video.url}`);
      else if (r.video.state === 'failed') lines.push('No se pudo crear la videollamada: una persona le enviará el enlace. No prometas un enlace.');
      else lines.push('El enlace de la videollamada todavía no está listo: el sistema se lo enviará al cliente apenas llegue. No inventes un enlace.');
    }
    const out = result(TOOL_BOOK, r.created ? 'done' : 'unchanged', lines.join('\n'), { args: { ...saved, appointment_id: r.appointmentId }, summary: r.created ? `agendó la cita «${r.typeName}» para el ${when}` : null });
    await this.db.withTenant((tx) => this.record(tx, ctx, conversationId, contactId, out, r.appointmentId));
    return out;
  }

  /** Si la conversación ya llegó al tope de acciones de agenda (agendar, reprogramar o cancelar), el rechazo que se le dice al modelo; si no, null. */
  private async overLimit(ctx: ToolContext, tool: ToolName, conversationId: string, limit: number, args: Record<string, unknown>): Promise<ToolResult | null> {
    const [done] = await this.db.withTenant((tx) => tx.select({ n: sql<number>`count(*)::int` }).from(aiToolCalls).where(and(eq(aiToolCalls.conversationId, conversationId), inArray(aiToolCalls.tool, [TOOL_BOOK, TOOL_RESCHEDULE, TOOL_CANCEL]), eq(aiToolCalls.outcome, 'done'))));
    if ((done?.n ?? 0) < limit) return null;
    return this.finish(ctx, tool, result(tool, 'rejected', `ya hiciste ${limit} ${limit === 1 ? 'acción de agenda' : 'acciones de agenda'} en esta conversación: pásala a una persona`, { args, transfer: true }));
  }

  /** ¿En esta conversación ya se movió o canceló una cita en las últimas 24 horas? Entonces el pedido de cambio está atendido y una cita nueva es otra cosa. */
  private async changedRecently(conversationId: string, now: Date): Promise<boolean> {
    const rows = await this.db.withTenant((tx) => tx.select({ id: aiToolCalls.id }).from(aiToolCalls).where(and(eq(aiToolCalls.conversationId, conversationId), inArray(aiToolCalls.tool, [TOOL_RESCHEDULE, TOOL_CANCEL]), eq(aiToolCalls.outcome, 'done'), gte(aiToolCalls.createdAt, new Date(now.getTime() - 86_400_000)))).limit(1));
    return rows.length > 0;
  }

  /** La cita que el modelo nombró por su código, entre las del cliente que se le dieron. */
  private pickAppointment(cfg: ToolConfig, code: unknown, need: 'canReschedule' | 'canCancel'): ContactAppointmentItem | null {
    return (cfg.appointments ?? []).find((a) => a.code === code && a[need]) ?? null;
  }

  private async rescheduleAppointment(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const a = this.agendaOf(cfg);
    if (!a) return this.finish(ctx, TOOL_RESCHEDULE, result(TOOL_RESCHEDULE, 'rejected', 'este agente no puede agendar citas'));
    const item = this.pickAppointment(cfg, args['appointment'], 'canReschedule');
    if (!item) return this.finish(ctx, TOOL_RESCHEDULE, result(TOOL_RESCHEDULE, 'rejected', 'no encontré esa cita entre las del cliente: usa uno de los códigos de la lista'));
    const raw = args['starts_at'];
    const startsAt = parseCompanyTime(raw, a.agenda.timeZone);
    if (!startsAt) return this.finish(ctx, TOOL_RESCHEDULE, result(TOOL_RESCHEDULE, 'rejected', 'la hora nueva no es válida: usa AAAA-MM-DDTHH:MM con una de las que devolvió check_availability'));
    const saved = { appointment: item.typeName, starts_at: startsAt.toISOString() };
    const wrong = this.wrongDay(a.agenda, startsAt, ctx.now);
    if (wrong) return this.finish(ctx, TOOL_RESCHEDULE, result(TOOL_RESCHEDULE, 'rejected', wrong, { args: saved }));
    if (ctx.dryRun || ctx.conversationId === null || ctx.contactId === null) return result(TOOL_RESCHEDULE, 'simulated', `reprogramaría «${item.typeName}» para el ${sayWhen(startsAt, a.agenda.timeZone)}`, { args: saved });
    const { conversationId, contactId } = ctx;
    const capped = await this.overLimit(ctx, TOOL_RESCHEDULE, conversationId, a.agenda.actionLimit, saved);
    if (capped) return capped;
    const r = await this.booking.reschedule({ conversationId, appointmentId: item.id, allowedTypeIds: a.agenda.types.map((t) => t.id), startsAt });
    if (r.status === 'refused') return this.finish(ctx, TOOL_RESCHEDULE, this.refusal(TOOL_RESCHEDULE, r, saved, { asked: startsAt, timeZone: a.agenda.timeZone }));
    const before = formatWhen(r.previousStartsAt, r.timeZone);
    const when = formatWhen(r.startsAt, r.timeZone);
    const lines = [`Cita reprogramada: «${r.typeName}» pasó de ${before} a ${when} (zona horaria ${r.timeZone}).`];
    if (r.video) lines.push(r.videoUrl ? `Es una videollamada y el enlace sigue siendo el mismo; envíaselo al cliente: ${r.videoUrl}` : 'Es una videollamada: el enlace no cambia, sigue siendo el mismo. No inventes otro.');
    lines.push('El asesor sigue siendo el mismo y los recordatorios se rehicieron con la hora nueva.');
    const out = result(TOOL_RESCHEDULE, 'done', lines.join('\n'), { args: { ...saved, appointment_id: r.appointmentId }, summary: `reprogramó la cita «${r.typeName}» del ${before} al ${when}` });
    await this.db.withTenant((tx) => this.record(tx, ctx, conversationId, contactId, out, r.appointmentId));
    return out;
  }

  private async cancelAppointment(cfg: ToolConfig, ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
    const a = this.agendaOf(cfg);
    if (!a) return this.finish(ctx, TOOL_CANCEL, result(TOOL_CANCEL, 'rejected', 'este agente no puede agendar citas'));
    const item = this.pickAppointment(cfg, args['appointment'], 'canCancel');
    if (!item) return this.finish(ctx, TOOL_CANCEL, result(TOOL_CANCEL, 'rejected', 'no encontré esa cita entre las del cliente: usa uno de los códigos de la lista'));
    const reason = clean(args['reason'], MAX_CANCEL_REASON);
    const saved = { appointment: item.typeName, ...(reason !== '' ? { reason_given: true } : {}) };
    if (ctx.dryRun || ctx.conversationId === null || ctx.contactId === null) return result(TOOL_CANCEL, 'simulated', `cancelaría «${item.typeName}»${item.reasonRequired && reason === '' ? ' (pediría antes el motivo)' : ''}`, { args: saved });
    const { conversationId, contactId } = ctx;
    const capped = await this.overLimit(ctx, TOOL_CANCEL, conversationId, a.agenda.actionLimit, saved);
    if (capped) return capped;
    const r = await this.booking.cancel({ conversationId, appointmentId: item.id, allowedTypeIds: a.agenda.types.map((t) => t.id), reason });
    if (r.status === 'refused') return this.finish(ctx, TOOL_CANCEL, this.refusal(TOOL_CANCEL, r, saved));
    const when = formatWhen(r.startsAt, r.timeZone);
    const out = result(TOOL_CANCEL, 'done', `Cita cancelada: «${r.typeName}» del ${when} (zona horaria ${r.timeZone}). Los recordatorios pendientes se cancelaron. Si el cliente quiere otra, puedes consultar horas libres y agendarla.`, { args: { ...saved, appointment_id: r.appointmentId }, summary: `canceló la cita «${r.typeName}» del ${when}` });
    await this.db.withTenant((tx) => this.record(tx, ctx, conversationId, contactId, out, r.appointmentId));
    return out;
  }

  // ------------------------------------------------------------------ registro

  /** Anota la llamada en `ai_tool_calls` (si no es una prueba) y la devuelve. */
  private async finish(ctx: ToolContext, tool: ToolName, r: ToolResult): Promise<ToolResult> {
    if (ctx.dryRun || ctx.conversationId === null || ctx.contactId === null) return r;
    const { conversationId, contactId } = ctx;
    await this.db.withTenant((tx) => this.record(tx, ctx, conversationId, contactId, r, null));
    return r;
  }

  private async record(tx: TenantTx, ctx: ToolContext, conversationId: string, contactId: string, r: ToolResult, entityId: string | null): Promise<void> {
    if (r.outcome === 'simulated') return;
    await tx.insert(aiToolCalls).values({ conversationId, agentId: ctx.agentId, contactId, tool: r.tool, args: r.args, outcome: r.outcome, detail: r.detail.slice(0, 500), entityId, createdAt: ctx.now });
  }
}
