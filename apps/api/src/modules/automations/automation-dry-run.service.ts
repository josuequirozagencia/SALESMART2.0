import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gte, isNull, ne, or } from 'drizzle-orm';
import { appointments, automationSettings, automations, contactPhones, contacts, conversations, Database, opportunities, pipelineStages, tags, type TenantTx } from '../../db';
import { NotFoundError } from '../../errors';
import { AgentRuntimeService } from '../ai';
import { AppointmentAssignmentService } from '../appointments';
import { isAppointmentEventType } from '../events';
import { hostAllowed, parseDestination } from './address-guard';
import { OrgDirectoryService, OrgMembersService, type OrgDirectory } from '../organizations';
import { LibraryService } from '../library';
import { MessageVariablesService } from '../message-variables';
import { resolveQuickReply } from '../quick-replies';
import { SendLimitsService } from '../send-limits';
import { OutreachService } from '../outreach';
import { APPOINTMENT_REFUSAL, NO_TARGET } from './automation-actions.service';
import { AutomationEnqueueService, needsFollowUpFacts } from './automation-enqueue.service';
import { ACTION_LABEL, actionSchema, meetsConditions, waitText, type ActionDef, type ConditionDef, type ContactFacts } from './automation-model';
import { DEFAULT_LOST_REASON } from '../opportunities';
import { isRuleTag } from '../tags';

/** Qué haría una acción con este contacto, ahora: `do` la haría, `skip` la omitiría (ya estaba hecho, no hay a quién…), `fail` no podría (algo que nombra ya no existe). */
export interface DryStep {
  position: number;
  action: string;
  label: string;
  would: 'do' | 'skip' | 'fail';
  detail: string;
  /** Va después de una espera: se estima con lo de AHORA, no con lo que habrá pasado cuando termine de esperar. */
  after_wait: boolean;
}
export interface DryRunView {
  contact: { id: string; name: string };
  /** Cada condición de la regla, en su orden, y si el contacto la cumple. */
  conditions: Array<{ index: number; met: boolean }>;
  /** Si el contacto cumple TODAS las condiciones. Si no, la regla no se ejecutaría y no se listan las acciones. */
  meets: boolean;
  actions: DryStep[];
}

/**
 * Prueba en seco de una automatización (M9.4, ADR-54; F20): dice qué haría la regla con un contacto elegido SIN escribir nada. Solo consulta —nunca envía, asigna ni cambia datos—, con las mismas
 * comprobaciones que el motor hace al ejecutar (condiciones, personas que pueden recibir trabajo, etapas, etiquetas, consentimiento, ventana de 24 h, plantilla enviable). Es una estimación del
 * momento: lo que pase entre la prueba y el hecho real puede cambiar el resultado.
 */
const missingText = (missing: readonly string[]): string => `Falta el dato ${missing.map((m) => `{{${m}}}`).join(', ')} del contacto`;

@Injectable()
export class AutomationDryRunService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AutomationEnqueueService) private readonly enqueue: AutomationEnqueueService,
    @Inject(OutreachService) private readonly outreach: OutreachService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(AgentRuntimeService) private readonly agents: AgentRuntimeService,
    @Inject(LibraryService) private readonly library: LibraryService,
    @Inject(AppointmentAssignmentService) private readonly appointmentOwner: AppointmentAssignmentService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(MessageVariablesService) private readonly variables: MessageVariablesService,
    @Inject(SendLimitsService) private readonly sendLimits: SendLimitsService,
  ) {}

  async test(automationId: string, contactId: string): Promise<DryRunView> {
    const people = new Set((await this.members.assignable()).map((p) => p.id)); // identidad: se lee ANTES de la transacción de negocio
    const dir = await this.directory.current();
    return this.db.withTenant(async (tx) => {
      const [rule] = await tx.select().from(automations).where(and(eq(automations.id, automationId), isNull(automations.deletedAt))).limit(1);
      if (!rule) throw new NotFoundError();
      const [c] = await tx.select({ id: contacts.id, name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
      if (!c) throw new NotFoundError();
      const now = new Date();
      const base = await this.enqueue.factsOf(tx, contactId);
      // Una regla de citas se prueba con una cita del contacto: la próxima agendada o, si no hay, la más reciente
      const appointmentId = isAppointmentEventType(rule.triggerType) ? await this.sampleAppointment(tx, contactId, now) : null;
      const conditions = rule.conditions as ConditionDef[];
      // Lo del seguimiento de la IA solo se lee si alguna condición lo pide: se prueba con el seguimiento más reciente del contacto
      const followUp = base && needsFollowUpFacts(conditions) ? await this.enqueue.followUpFactsOf(tx, contactId, null) : {};
      const facts = base ? { ...base, ...followUp, appointment: appointmentId ? await this.enqueue.appointmentFacts(tx, appointmentId) : null } : null;
      const met = conditions.map((cond, index) => ({ index, met: facts ? meetsConditions([cond], facts) : false }));
      const meets = met.every((m) => m.met);
      const out: DryRunView = { contact: { id: c.id, name: c.name }, conditions: met, meets, actions: [] };
      if (!meets) return out;
      let position = 0;
      let afterWait = false;
      for (const raw of rule.actions) {
        position += 1;
        const parsed = actionSchema.safeParse(raw);
        const type = (raw as { type?: unknown }).type;
        if (!parsed.success) {
          out.actions.push({ position, action: typeof type === 'string' ? type : 'unknown', label: 'Acción no válida', would: 'fail', detail: 'La acción guardada no es válida', after_wait: afterWait });
          continue;
        }
        const r = await this.preview(tx, parsed.data, { contactId, name: c.name, ownerId: c.ownerId, customs: facts?.customs ?? {}, tagIds: facts?.tagIds ?? new Set<string>(), people, now, facts, selfId: rule.id, appointmentId, dir });
        out.actions.push({ position, action: parsed.data.type, label: ACTION_LABEL[parsed.data.type], ...r, after_wait: afterWait });
        if (parsed.data.type === 'wait') afterWait = true;
      }
      return out;
    });
  }

  private async sampleAppointment(tx: TenantTx, contactId: string, now: Date): Promise<string | null> {
    const [next] = await tx.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.contactId, contactId), eq(appointments.status, 'scheduled'), gte(appointments.startsAt, now))).orderBy(asc(appointments.startsAt)).limit(1);
    if (next) return next.id;
    const [last] = await tx.select({ id: appointments.id }).from(appointments).where(eq(appointments.contactId, contactId)).orderBy(desc(appointments.startsAt)).limit(1);
    return last?.id ?? null;
  }

  /** El texto con los datos del contacto, como lo haría el motor. */
  private async resolved(tx: TenantTx, k: { contactId: string; now: Date; dir: OrgDirectory }, text: string) {
    return resolveQuickReply(text, await this.variables.contextFor(tx, { contactId: k.contactId, advisorId: null, texts: [text], dir: k.dir, now: k.now }));
  }

  private async preview(
    tx: TenantTx,
    a: ActionDef,
    k: { contactId: string; name: string; ownerId: string | null; customs: Readonly<Record<string, unknown>>; tagIds: ReadonlySet<string>; people: ReadonlySet<string>; now: Date; facts: ContactFacts | null; selfId: string; appointmentId: string | null; dir: OrgDirectory },
  ): Promise<Pick<DryStep, 'would' | 'detail'>> {
    const doIt = (detail: string): Pick<DryStep, 'would' | 'detail'> => ({ would: 'do', detail });
    const skip = (detail: string): Pick<DryStep, 'would' | 'detail'> => ({ would: 'skip', detail });
    const fail = (detail: string): Pick<DryStep, 'would' | 'detail'> => ({ would: 'fail', detail });
    switch (a.type) {
      case 'http_request': {
        const d = parseDestination(a.url);
        if (!d.ok) return fail(d.message);
        const [s] = await tx.select({ hosts: automationSettings.httpAllowedHosts }).from(automationSettings).limit(1);
        if (!hostAllowed(d.host, s?.hosts ?? [])) return fail(`El dominio ${d.host} no está en la lista de permitidos de la empresa`);
        return doIt(`Llamaría a ${d.host} (${a.method}${a.method === 'POST' && a.body?.trim() ? ', con datos del contacto' : ''})`);
      }
      case 'assign_appointment_owner': {
        const target = a.mode === 'user' ? ({ mode: 'user', userId: a.user_id! } as const) : a.mode === 'queue' ? ({ mode: 'queue', queueId: a.queue_id! } as const) : ({ mode: 'conversation_owner' } as const);
        const r = await this.appointmentOwner.preview(tx, { contactId: k.contactId, appointmentId: k.appointmentId, target, ctx: { now: k.now, timeZone: k.dir.timeZone, assignable: k.people } });
        if (!r.ok) return APPOINTMENT_REFUSAL[r.reason].failed ? fail(APPOINTMENT_REFUSAL[r.reason].text) : skip(APPOINTMENT_REFUSAL[r.reason].text);
        const who = a.mode === 'user' ? 'a la persona elegida' : a.mode === 'queue' ? 'con el reparto del departamento' : 'al responsable de la conversación';
        return doIt(`Asignaría el asesor de la cita ${who}${a.also_owner ? ' (y la conversación y el contacto, si no tienen responsable)' : ''}`);
      }
      case 'wait':
        return doIt(`Esperaría ${waitText(a)}${a.cancel_if_client_replies ? '; si el cliente escribe mientras tanto, se detendría' : ''} y seguiría con las acciones siguientes`);
      case 'run_rule': {
        const [target] = await tx.select().from(automations).where(and(eq(automations.id, a.automation_id), isNull(automations.deletedAt))).limit(1);
        if (!target) return fail('La automatización que debía ejecutar ya no existe');
        if (target.id === k.selfId) return skip('Una automatización no puede ejecutarse a sí misma');
        if (target.status !== 'active') return skip(`«${target.name}» no está activa`);
        const conds = target.conditions as ConditionDef[];
        if (conds.length > 0 && (!k.facts || !meetsConditions(conds, k.facts))) return skip(`El contacto no cumple las condiciones de «${target.name}»`);
        return doIt(`Ejecutaría «${target.name}» (corre en su propia ejecución)`);
      }
      case 'start_agent': {
        const t = await this.agents.startTarget(tx, k.contactId);
        if (t.ok) return doIt('Activaría al agente de IA: contestaría lo que el cliente escriba desde ahora');
        return skip({ no_conversation: 'No hay una conversación abierta con el contacto', no_agent: 'La conexión de la conversación no tiene un agente de IA activo', already_active: 'El agente de IA ya está activo en la conversación' }[t.reason]);
      }
      case 'assign_user': {
        if (!k.people.has(a.user_id)) return fail('Esa persona ya no puede recibir trabajo en la empresa');
        const others = await tx
          .select({ id: opportunities.id })
          .from(opportunities)
          .where(and(eq(opportunities.contactId, k.contactId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt), or(isNull(opportunities.ownerId), ne(opportunities.ownerId, a.user_id)), k.ownerId === null ? isNull(opportunities.ownerId) : or(isNull(opportunities.ownerId), eq(opportunities.ownerId, k.ownerId))))
          .limit(1);
        return k.ownerId === a.user_id && others.length === 0 ? skip('El contacto ya es de esa persona') : doIt('Cambiaría el responsable del contacto y de sus oportunidades abiertas');
      }
      case 'assign_queue': {
        const [conv] = await tx.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.contactId, k.contactId), eq(conversations.status, 'unassigned'))).orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt)).limit(1);
        return conv ? doIt('Repartiría la conversación sin asignar con las reglas del departamento') : skip('No hay una conversación sin asignar');
      }
      case 'move_stage': {
        const [target] = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.id, a.stage_id), isNull(pipelineStages.deletedAt))).limit(1);
        if (!target || target.isHidden || target.kind === 'won') return fail('La etapa ya no existe, está oculta o es la etapa ganada');
        const [opp] = await tx
          .select({ stageId: opportunities.stageId })
          .from(opportunities)
          .where(and(eq(opportunities.contactId, k.contactId), eq(opportunities.pipelineId, target.pipelineId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt)))
          .orderBy(desc(opportunities.createdAt))
          .limit(1);
        if (!opp) return a.create_if_missing && target.kind === 'open' ? doIt(`Crearía la oportunidad en «${target.name}»`) : skip('El contacto no tiene una oportunidad abierta en ese pipeline');
        if (opp.stageId === target.id) return skip('La oportunidad ya está en esa etapa');
        return doIt(target.kind === 'lost' ? `Cerraría la oportunidad como perdida («${a.lost_reason ?? DEFAULT_LOST_REASON}») en «${target.name}»` : `Movería la oportunidad a «${target.name}»`);
      }
      case 'upsert_opportunity': {
        const [target] = await tx.select().from(pipelineStages).where(and(eq(pipelineStages.id, a.stage_id), isNull(pipelineStages.deletedAt))).limit(1);
        if (!target || target.isHidden || target.kind !== 'open') return fail('La etapa ya no existe, está oculta o no es una etapa abierta');
        const [opp] = await tx
          .select({ stageId: opportunities.stageId, stageName: pipelineStages.name, position: pipelineStages.position })
          .from(opportunities)
          .innerJoin(pipelineStages, and(eq(pipelineStages.organizationId, opportunities.organizationId), eq(pipelineStages.id, opportunities.stageId)))
          .where(and(eq(opportunities.contactId, k.contactId), eq(opportunities.pipelineId, target.pipelineId), eq(opportunities.status, 'open'), isNull(opportunities.deletedAt)))
          .limit(1);
        if (!opp) return doIt(`Crearía la oportunidad en «${target.name}»`);
        if (opp.stageId === target.id) return skip(`La oportunidad ya está en «${target.name}»`);
        if (opp.position > target.position) return skip(`No retrocedería: la oportunidad ya está en «${opp.stageName}»`);
        return doIt(`Actualizaría la oportunidad: de «${opp.stageName}» a «${target.name}»`);
      }
      case 'set_field': {
        const cur = k.customs[a.field];
        const same = cur !== undefined && cur !== null && String(cur).trim().toLowerCase() === a.value.trim().toLowerCase();
        return same ? skip('El campo ya tiene ese valor') : doIt(`Cambiaría el campo «${a.field}»`);
      }
      case 'add_tag':
      case 'remove_tag': {
        const [t] = await tx.select().from(tags).where(and(eq(tags.id, a.tag_id), isNull(tags.deletedAt))).limit(1);
        if (!t || !isRuleTag(t)) return fail('La etiqueta ya no existe o es del sistema');
        const has = k.tagIds.has(a.tag_id);
        if (a.type === 'add_tag') return has ? skip('El contacto ya tiene la etiqueta') : doIt(`Pondría la etiqueta «${t.name}»`);
        return has ? doIt(`Quitaría la etiqueta «${t.name}»`) : skip('El contacto no tiene la etiqueta');
      }
      case 'create_task': {
        const assignee = a.assignee === 'owner' ? k.ownerId : a.assignee;
        if (!assignee) return skip('El contacto no tiene responsable a quien asignarle la tarea');
        if (!k.people.has(assignee)) return fail('Esa persona ya no puede recibir trabajo en la empresa');
        return doIt(`Crearía la tarea «${(await this.resolved(tx, k, a.title)).text.trim().slice(0, 80)}»`);
      }
      case 'send_text': {
        if (await this.sendLimits.check(tx, k.contactId, k.now, { lock: false })) return skip('El contacto llegó al tope de mensajes automáticos sin respuesta');
        const t = await this.outreach.textTarget(tx, { contactId: k.contactId, now: k.now }, false);
        if (!t.ok) return skip(NO_TARGET[t.reason]);
        if (a.attachment) {
          const asset = await this.library.forAutomation(tx, a.attachment.asset_id);
          if (!asset.ok) return fail(asset.reason === 'unscanned' ? 'El archivo de la biblioteca no pasó por el antivirus y la empresa lo exige' : 'El archivo de la biblioteca ya no está disponible (se archivó o se quitó)');
          if (t.provider === 'ghl') return skip('Por GoHighLevel solo se pueden enviar mensajes de texto');
          const out = await this.resolved(tx, k, a.text ?? '');
          if (out.missing.length > 0) return skip(missingText(out.missing));
          const caption = out.text.trim().slice(0, 120);
          return doIt(`Enviaría el archivo «${asset.row.name}»${caption ? ` con el texto: «${caption}»` : ''}`);
        }
        const out = await this.resolved(tx, k, a.text ?? '');
        if (out.missing.length > 0) return skip(missingText(out.missing));
        return doIt(`Enviaría: «${out.text.trim().slice(0, 120)}»`);
      }
      case 'send_template': {
        if (await this.sendLimits.check(tx, k.contactId, k.now, { lock: false })) return skip('El contacto llegó al tope de mensajes automáticos sin respuesta');
        const [p] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, k.contactId), isNull(contactPhones.deletedAt))).limit(1);
        if (!p) return skip('El contacto no tiene teléfono');
        const params: Record<string, string> = {};
        const missing = new Set<string>();
        for (const [key, v] of Object.entries(a.params)) {
          const out = await this.resolved(tx, k, v);
          for (const m of out.missing) missing.add(m);
          params[key] = out.text.replace(/\s+/g, ' ').trim().slice(0, 200);
        }
        if (missing.size > 0) return skip(missingText([...missing]));
        const plan = await this.outreach.checkTemplate(tx, { contactId: k.contactId, channelId: a.channel_id, templateId: a.template_id, params });
        if (plan.ok) return doIt(`Enviaría la plantilla «${plan.row.name}»`);
        return skip({ revoked: 'El contacto revocó su consentimiento', channel_unavailable: 'La conexión no está activa', template_unavailable: 'La plantilla ya no está disponible o sus valores no son válidos' }[plan.reason]);
      }
    }
  }
}
