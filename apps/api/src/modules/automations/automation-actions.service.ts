import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { isAgentSeat } from '../agent-seats';
import { automations, automationSettings, contactPhones, contacts, conversations, tags, tasks, type TenantTx } from '../../db';
import { AppError } from '../../errors';
import { writeAudit } from '../audit';
import { AgentRuntimeService } from '../ai';
import { LeadMarkService, RegistrationMarkService } from '../attribution';
import { AppointmentAssignmentService, type AssignRefusal } from '../appointments';
import { ContactsService } from '../contacts';
import { CustomValuesService } from '../custom-fields';
import { currentAutomationOrigin } from '../events';
import { LibraryService } from '../library';
import { MessageVariablesService } from '../message-variables';
import { DEFAULT_LOST_REASON, OpportunitiesService } from '../opportunities';
import type { OrgDirectory } from '../organizations';
import { OutreachService } from '../outreach';
import { AssignmentService } from '../queues';
import { resolveQuickReply } from '../quick-replies';
import { SendAlertsService } from '../send-alerts';
import { SendLimitsService } from '../send-limits';
import { ContactTaggingService, isRuleTag } from '../tags';
import { TaskNoticesService } from '../task-notices';
import { hostAllowed, parseDestination } from './address-guard';
import { AutomationEnqueueService } from './automation-enqueue.service';
import { httpVariablesUsed, renderHttpBody, type ActionDef } from './automation-model';
import { OUTBOUND_HTTP, OUTBOUND_MAX_BODY_BYTES, OutboundError, type OutboundHttp } from './outbound-http';

/** Lo que una acción necesita saber de la ejecución. */
export interface ActionContext {
  readonly contactId: string;
  readonly now: Date;
  readonly dir: OrgDirectory;
  /** Posición de la acción en la ejecución (para la llave de idempotencia de una llamada HTTP). */
  readonly step: number;
  /** La cita del hecho que disparó la regla (V28); null si la regla no nació de una cita. */
  readonly appointmentId: string | null;
}

export interface StepOutcome {
  readonly outcome: 'done' | 'skipped' | 'failed';
  /** Una frase corta, sin datos personales (se guarda en el historial de la ejecución). */
  readonly detail: string;
}

/** Lo que la regla pidió no se puede hacer AHORA y no es un error (ya estaba hecho, no hay a quién, la ventana se cerró…). */
export class ActionSkipped extends Error {}
/** Lo que la regla pidió ya no es posible (algo que nombra dejó de existir): se registra el paso como fallido y la regla sigue con los demás. */
export class ActionFailed extends Error {}

const done = (detail: string): StepOutcome => ({ outcome: 'done', detail });

const missingDetail = (missing: readonly string[]): string => `Falta el dato ${missing.map((m) => `{{${m}}}`).join(', ')} del contacto`.slice(0, 300);

/** Por qué no se asignó el asesor de una cita (compartido con la prueba en seco). `failed`: algo que la regla nombra ya no sirve; lo demás es que ahora no se puede. */
export const APPOINTMENT_REFUSAL: Record<AssignRefusal, { failed: boolean; text: string }> = {
  no_appointment: { failed: false, text: 'El contacto no tiene una cita agendada' },
  closed: { failed: false, text: 'La cita ya está cerrada' },
  not_assignable: { failed: true, text: 'Esa persona ya no puede recibir trabajo en la empresa' },
  no_conversation_owner: { failed: false, text: 'La conversación de la cita no tiene responsable' },
  same: { failed: false, text: 'La cita ya era de esa persona' },
  busy: { failed: false, text: 'Esa persona ya tiene otra cita a esa hora' },
  off_hours: { failed: false, text: 'Esa persona no atiende a la hora de la cita' },
  queue_missing: { failed: true, text: 'El departamento ya no existe' },
  queue_off: { failed: false, text: 'El departamento tiene el reparto apagado' },
  queue_closed: { failed: false, text: 'El departamento no atiende a la hora de la cita' },
  none_available: { failed: false, text: 'Nadie del departamento puede atender a la hora de la cita' },
};

/** Por qué no se le puede escribir al contacto ahora (compartido con la prueba en seco). */
export const NO_TARGET = {
  revoked: 'El contacto revocó su consentimiento',
  no_conversation: 'No hay una conversación abierta con el contacto',
  window_closed: 'Pasaron más de 24 h desde su último mensaje: solo se puede enviar una plantilla',
  channel_unavailable: 'La conexión no está activa',
} as const;

/** Un UUID estable a partir de un texto (ejecución + paso): la misma clave de almacenamiento en cada reintento. */
function deterministicId(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Las acciones que una automatización puede hacer (M9.3, ADR-54; F20). Cada una corre DENTRO de la transacción de la ejecución (en su `SAVEPOINT`) y reutiliza el servicio dueño de esa parte del
 * negocio —ninguna escribe tablas ajenas—, así que respeta sus reglas y su auditoría (origen `automation`). Todo lo que el editor guardó se vuelve a comprobar aquí: la regla puede haber
 * sobrevivido a que la etapa, la cola o la persona que nombra cambiaran o desaparecieran.
 */
@Injectable()
export class AutomationActionsService {
  constructor(
    @Inject(ContactsService) private readonly contactsSvc: ContactsService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
    @Inject(AssignmentService) private readonly assignment: AssignmentService,
    @Inject(ContactTaggingService) private readonly tagging: ContactTaggingService,
    @Inject(LeadMarkService) private readonly leads: LeadMarkService,
    @Inject(RegistrationMarkService) private readonly registrations: RegistrationMarkService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(OutreachService) private readonly outreach: OutreachService,
    @Inject(TaskNoticesService) private readonly taskNotices: TaskNoticesService,
    @Inject(AutomationEnqueueService) private readonly enqueue: AutomationEnqueueService,
    @Inject(AgentRuntimeService) private readonly agents: AgentRuntimeService,
    @Inject(LibraryService) private readonly library: LibraryService,
    @Inject(OUTBOUND_HTTP) private readonly outbound: OutboundHttp,
    @Inject(AppointmentAssignmentService) private readonly appointmentOwner: AppointmentAssignmentService,
    @Inject(MessageVariablesService) private readonly variables: MessageVariablesService,
    @Inject(SendAlertsService) private readonly alerts: SendAlertsService,
    @Inject(SendLimitsService) private readonly sendLimits: SendLimitsService,
  ) {}

  async execute(tx: TenantTx, a: ActionDef, ctx: ActionContext): Promise<StepOutcome> {
    try {
      switch (a.type) {
        case 'assign_user':
          return await this.assignUser(tx, a.user_id, ctx);
        case 'assign_queue':
          return await this.assignQueue(tx, a.queue_id, ctx);
        case 'move_stage':
          return await this.moveStage(tx, a.stage_id, a.lost_reason, a.create_if_missing === true, ctx);
        case 'upsert_opportunity':
          return await this.upsertOpportunity(tx, a.stage_id, ctx);
        case 'set_field':
          return await this.setField(tx, a.field, a.value, ctx);
        case 'add_tag':
        case 'remove_tag':
          return await this.tag(tx, a.type, a.tag_id, ctx);
        case 'create_task':
          return await this.createTask(tx, a, ctx);
        case 'send_text':
          return a.attachment ? await this.sendAttachment(tx, a.attachment.asset_id, a.text ?? '', ctx) : await this.sendText(tx, a.text ?? '', ctx);
        case 'send_template':
          return await this.sendTemplate(tx, a, ctx);
        case 'run_rule':
          return await this.runRule(tx, a.automation_id, ctx);
        case 'start_agent':
          return await this.startAgent(tx, ctx);
        case 'http_request':
          return await this.httpRequest(tx, a, ctx);
        case 'assign_appointment_owner':
          return await this.assignAppointmentOwner(tx, a, ctx);
        case 'wait':
          throw new ActionFailed('La espera la maneja el motor, no una acción'); // no debería llegar: el motor corta aquí la ejecución
      }
    } catch (e) {
      // Un error de negocio previsto (validación, conflicto, no encontrado) no es una falla del sistema: el paso falla con su mensaje y la regla sigue
      if (e instanceof AppError) throw new ActionFailed(e.message);
      throw e;
    }
  }

  private async assignUser(tx: TenantTx, userId: string, ctx: ActionContext): Promise<StepOutcome> {
    if (!ctx.dir.assignable.has(userId)) throw new ActionFailed('Esa persona ya no puede recibir trabajo en la empresa');
    const before = await this.contactsSvc.ownerOf(tx, ctx.contactId);
    const changed = await this.contactsSvc.reassignOwner(tx, ctx.contactId, userId, 'automation');
    const moved = await this.opportunities.reassignOpenOwner(tx, ctx.contactId, before, userId, 'automation');
    if (!changed && moved === 0) throw new ActionSkipped('El contacto ya era de esa persona');
    return done(moved > 0 ? `Responsable cambiado (y ${moved} ${moved === 1 ? 'oportunidad' : 'oportunidades'})` : 'Responsable cambiado');
  }

  /** El asesor de la cita (V28 §3.8): no es el responsable del contacto ni el de la conversación, que solo se tocan si no tienen a nadie y la regla lo pide. */
  private async assignAppointmentOwner(tx: TenantTx, a: Extract<ActionDef, { type: 'assign_appointment_owner' }>, ctx: ActionContext): Promise<StepOutcome> {
    const target = a.mode === 'user' ? ({ mode: 'user', userId: a.user_id! } as const) : a.mode === 'queue' ? ({ mode: 'queue', queueId: a.queue_id! } as const) : ({ mode: 'conversation_owner' } as const);
    const r = await this.appointmentOwner.assign(tx, { contactId: ctx.contactId, appointmentId: ctx.appointmentId, target, alsoOwner: a.also_owner, ctx: { now: ctx.now, timeZone: ctx.dir.timeZone, assignable: ctx.dir.assignable } });
    if (!r.ok) {
      const why = APPOINTMENT_REFUSAL[r.reason];
      if (why.failed) throw new ActionFailed(why.text);
      throw new ActionSkipped(why.text);
    }
    const also = [r.conversationAssigned ? 'la conversación' : null, r.contactAssigned ? 'el contacto' : null].filter((x) => x !== null);
    return done(also.length > 0 ? `Asesor asignado a la cita (y a ${also.join(' y ')})` : 'Asesor asignado a la cita');
  }

  private async assignQueue(tx: TenantTx, queueId: string, ctx: ActionContext): Promise<StepOutcome> {
    const [conv] = await tx
      .select({ id: conversations.id, queueId: conversations.queueId })
      .from(conversations)
      .where(and(eq(conversations.contactId, ctx.contactId), eq(conversations.status, 'unassigned')))
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))
      .limit(1)
      .for('update');
    if (!conv) throw new ActionSkipped('No hay una conversación sin asignar');
    if (conv.queueId !== queueId) await tx.update(conversations).set({ queueId, updatedAt: ctx.now }).where(eq(conversations.id, conv.id));
    const r = await this.assignment.assignConversation(tx, conv.id, { now: ctx.now, timeZone: ctx.dir.timeZone, assignable: ctx.dir.assignable });
    return done(r.assigned ? 'Conversación asignada con el reparto del departamento' : 'Quedó en el departamento, sin asesor disponible por ahora');
  }

  private async moveStage(tx: TenantTx, stageId: string, lostReason: string | undefined, createIfMissing: boolean, ctx: ActionContext): Promise<StepOutcome> {
    const r = await this.opportunities.moveByRule(tx, ctx.contactId, stageId, { lostReason, createIfMissing });
    if (r === 'created') return done('No tenía oportunidad abierta: se creó en la etapa');
    if (r === 'invalid_stage') throw new ActionFailed('La etapa ya no existe, está oculta o es la etapa ganada');
    if (r === 'no_opportunity') throw new ActionSkipped('El contacto no tiene una oportunidad abierta en ese pipeline');
    if (r === 'same') throw new ActionSkipped('La oportunidad ya estaba en esa etapa');
    return done(r === 'lost' ? `Oportunidad cerrada como perdida («${lostReason ?? DEFAULT_LOST_REASON}»)` : 'Oportunidad movida de etapa');
  }

  /** La crea o la mueve por el mismo camino que «mover de etapa», sin retroceder. */
  private async upsertOpportunity(tx: TenantTx, stageId: string, ctx: ActionContext): Promise<StepOutcome> {
    const r = await this.opportunities.moveByRule(tx, ctx.contactId, stageId, { createIfMissing: true, forwardOnly: true });
    if (r === 'invalid_stage' || r === 'no_opportunity') throw new ActionFailed('La etapa ya no existe, está oculta o no es una etapa abierta');
    if (r === 'same') throw new ActionSkipped('La oportunidad ya estaba en esa etapa');
    if (r === 'ahead') throw new ActionSkipped('La oportunidad ya está en una etapa más avanzada: no se retrocede');
    return done(r === 'created' ? 'Oportunidad creada en la etapa' : 'Oportunidad actualizada a la etapa');
  }

  private async setField(tx: TenantTx, field: string, value: string, ctx: ActionContext): Promise<StepOutcome> {
    const changes = await this.custom.apply(tx, 'contact', ctx.contactId, { [field]: value }, { creating: false });
    if (changes.length === 0) throw new ActionSkipped('El campo ya tenía ese valor');
    for (const c of changes) await writeAudit(tx, { entityType: 'contact', entityId: ctx.contactId, field: `custom.${c.key}`, oldValue: c.oldValue, newValue: c.newValue, source: 'automation' });
    return done(`Campo «${field}» actualizado`);
  }

  private async tag(tx: TenantTx, kind: 'add_tag' | 'remove_tag', tagId: string, ctx: ActionContext): Promise<StepOutcome> {
    const [t] = await tx.select().from(tags).where(and(eq(tags.id, tagId), isNull(tags.deletedAt))).limit(1);
    if (!t || !isRuleTag(t)) throw new ActionFailed('La etiqueta ya no existe o es del sistema');
    if (t.isSystem) {
      // «Lead» y «Registro completado»: la etiqueta y su evento hacia Meta van juntos, igual que cuando la pone una persona
      const on = kind === 'add_tag';
      const registration = t.systemKey === 'registration';
      const r = await (registration ? this.registrations : this.leads).markIn(tx, ctx.contactId, on, 'automation', ctx.now);
      if (!r.changed) throw new ActionSkipped(on ? 'El contacto ya tenía la etiqueta' : 'El contacto no tenía la etiqueta');
      if (!on) return done(`Etiqueta «${t.name}» quitada`);
      return done(r.event === 'queued' ? `Etiqueta «${t.name}» puesta y evento en camino a Meta` : r.event === 'skipped' ? `Etiqueta «${t.name}» puesta; el evento a Meta se omitió porque el contacto ${registration ? 'no llenó un formulario' : 'no llegó por un anuncio'}` : `Etiqueta «${t.name}» puesta; el evento a Meta ya había salido antes`);
    }
    const r = await this.tagging.applyExternal(tx, ctx.contactId, kind === 'add_tag' ? { add: [tagId], remove: [] } : { add: [], remove: [tagId] }, 'local');
    const changed = kind === 'add_tag' ? r.added : r.removed;
    if (changed.length === 0) throw new ActionSkipped(kind === 'add_tag' ? 'El contacto ya tenía la etiqueta' : 'El contacto no tenía la etiqueta');
    await writeAudit(tx, { entityType: 'contact', entityId: ctx.contactId, field: 'tags', oldValue: null, newValue: kind === 'add_tag' ? { added: changed } : { removed: changed }, source: 'automation' });
    return done(kind === 'add_tag' ? `Etiqueta «${t.name}» puesta` : `Etiqueta «${t.name}» quitada`);
  }

  private async createTask(tx: TenantTx, a: Extract<ActionDef, { type: 'create_task' }>, ctx: ActionContext): Promise<StepOutcome> {
    const [c] = await tx.select({ name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, ctx.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) throw new ActionFailed('El contacto ya no existe');
    const assignee = a.assignee === 'owner' ? c.ownerId : a.assignee;
    if (!assignee) throw new ActionSkipped('El contacto no tiene responsable a quien asignarle la tarea');
    if (await isAgentSeat(tx, assignee)) throw new ActionSkipped('El contacto lo atiende un agente de IA: no hay una persona a quien asignarle la tarea');
    if (!ctx.dir.assignable.has(assignee)) throw new ActionFailed('Esa persona ya no puede recibir trabajo en la empresa');
    // En una tarea (interna) lo que falte queda a la vista como `{{…}}`: no se omite la tarea por eso
    const title = resolveQuickReply(a.title, await this.varsFor(tx, ctx, [a.title])).text.trim().slice(0, 200) || 'Tarea automática';
    const dueAt = a.due_in_hours === undefined ? null : new Date(ctx.now.getTime() + a.due_in_hours * 3_600_000);
    const [t] = await tx.insert(tasks).values({ title, dueAt, assigneeId: assignee, contactId: ctx.contactId, createdBy: assignee }).returning({ id: tasks.id });
    await writeAudit(tx, { entityType: 'task', entityId: t!.id, newValue: { title, due_at: dueAt?.toISOString() ?? null, assignee_id: assignee, contact_id: ctx.contactId }, source: 'automation' });
    await this.taskNotices.assignedBySystem(tx, { taskId: t!.id, assigneeId: assignee });
    return done('Tarea creada');
  }

  private async sendText(tx: TenantTx, text: string, ctx: ActionContext): Promise<StepOutcome> {
    const [c] = await tx.select({ name: contacts.name }).from(contacts).where(and(eq(contacts.id, ctx.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) throw new ActionFailed('El contacto ya no existe');
    await this.assertUnderLimit(tx, ctx);
    const out = resolveQuickReply(text, await this.varsFor(tx, ctx, [text]));
    if (out.missing.length > 0) return this.omitted(tx, ctx, missingDetail(out.missing));
    const r = await this.outreach.sendText(tx, { contactId: ctx.contactId, text: out.text.trim(), now: ctx.now });
    if (r.sent) return done('Mensaje en cola');
    const why = { revoked: 'El contacto revocó su consentimiento', no_conversation: 'No hay una conversación abierta con el contacto', window_closed: 'Pasaron más de 24 h desde su último mensaje: solo se puede enviar una plantilla', channel_unavailable: 'La conexión no está activa' }[r.reason];
    if (r.reason === 'window_closed' || r.reason === 'no_conversation') return this.omitted(tx, ctx, why);
    throw new ActionSkipped(why);
  }

  /** ADR-100: con el tope del contacto alcanzado el paso se omite (es a propósito: no deja tarea). Se mira antes de bloquear la conversación. */
  private async assertUnderLimit(tx: TenantTx, ctx: ActionContext): Promise<void> {
    if (await this.sendLimits.check(tx, ctx.contactId, ctx.now)) throw new ActionSkipped('El contacto llegó al tope de mensajes automáticos sin respuesta');
  }

  /** Los datos del contacto para las variables de estos textos. */
  private varsFor(tx: TenantTx, ctx: ActionContext, texts: readonly string[]) {
    return this.variables.contextFor(tx, { contactId: ctx.contactId, advisorId: null, texts, dir: ctx.dir, now: ctx.now });
  }

  /**
   * Un envío que no salió y pide una persona: se le deja una tarea. Se DEVUELVE «omitida» (no se lanza): lanzar deshace el SAVEPOINT de la acción y con él la tarea.
   */
  private async omitted(tx: TenantTx, ctx: ActionContext, detail: string): Promise<StepOutcome> {
    await this.alerts.skipped(tx, { contactId: ctx.contactId, ownerId: null, what: 'El mensaje de una automatización', reason: `${detail}.`, source: 'automation', dir: ctx.dir, now: ctx.now });
    return { outcome: 'skipped', detail };
  }

  /**
   * «Escribir mensaje» con un archivo de la biblioteca (V21 · 21.3, ADR-75 #6). Mismas reglas que el texto (conversación abierta, ventana de 24 h, consentimiento) más las del archivo: si se archivó o ya
   * no se puede usar, el paso FALLA a la vista (no se manda a medias). El objeto se COPIA a un adjunto propio con una clave que sale de la ejecución y el paso: reintentar no duplica.
   */
  private async sendAttachment(tx: TenantTx, assetId: string, text: string, ctx: ActionContext): Promise<StepOutcome> {
    const [c] = await tx.select({ name: contacts.name }).from(contacts).where(and(eq(contacts.id, ctx.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) throw new ActionFailed('El contacto ya no existe');
    await this.assertUnderLimit(tx, ctx);
    const asset = await this.library.forAutomation(tx, assetId);
    if (!asset.ok) throw new ActionFailed(asset.reason === 'unscanned' ? 'El archivo de la biblioteca no pasó por el antivirus y la empresa lo exige' : 'El archivo de la biblioteca ya no está disponible (se archivó o se quitó)');
    const caption = resolveQuickReply(text, await this.varsFor(tx, ctx, [text]));
    if (caption.missing.length > 0) return this.omitted(tx, ctx, missingDetail(caption.missing));
    const t = await this.outreach.textTarget(tx, { contactId: ctx.contactId, now: ctx.now }, true);
    if (!t.ok) {
      if (t.reason === 'window_closed' || t.reason === 'no_conversation') return this.omitted(tx, ctx, NO_TARGET[t.reason]);
      throw new ActionSkipped(NO_TARGET[t.reason]);
    }
    if (t.provider === 'ghl') throw new ActionSkipped('Por GoHighLevel solo se pueden enviar mensajes de texto');
    const origin = currentAutomationOrigin();
    const attachmentId = origin ? deterministicId(`${origin.runId}:${ctx.step}`) : uuidv7();
    const bytes = await this.library.readObject(asset.row);
    const r = await this.outreach.sendAttachment(tx, t, { attachmentId, file: { bytes, contentType: asset.row.mimeType, filename: asset.row.name }, sourceAssetId: asset.row.id, caption: caption.text.trim() });
    return done(r.messages === 2 ? 'Archivo y mensaje en cola' : 'Archivo en cola');
  }

  private async sendTemplate(tx: TenantTx, a: Extract<ActionDef, { type: 'send_template' }>, ctx: ActionContext): Promise<StepOutcome> {
    const [c] = await tx.select({ name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, ctx.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) throw new ActionFailed('El contacto ya no existe');
    await this.assertUnderLimit(tx, ctx);
    const [p] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, ctx.contactId), isNull(contactPhones.deletedAt))).orderBy(desc(contactPhones.isPrimary), contactPhones.createdAt).limit(1);
    if (!p) return this.omitted(tx, ctx, 'El contacto no tiene teléfono');
    const vars = await this.varsFor(tx, ctx, Object.values(a.params));
    const params: Record<string, string> = {};
    const missing = new Set<string>();
    for (const [k, v] of Object.entries(a.params)) {
      const out = resolveQuickReply(v, vars);
      for (const m of out.missing) missing.add(m);
      params[k] = out.text.replace(/\s+/g, ' ').trim().slice(0, 200); // Meta rechaza saltos de línea
    }
    if (missing.size > 0) return this.omitted(tx, ctx, missingDetail([...missing]));
    const r = await this.outreach.sendTemplate(tx, { contactId: ctx.contactId, phone: p.e164, channelId: a.channel_id, templateId: a.template_id, params, queueId: null, ownerId: c.ownerId, now: ctx.now });
    if (r.sent) return done('Plantilla en cola');
    const why = { revoked: 'El contacto revocó su consentimiento', channel_unavailable: 'La conexión no está activa', template_unavailable: 'La plantilla ya no está disponible o sus valores no son válidos' }[r.reason];
    if (r.reason === 'template_unavailable') return this.omitted(tx, ctx, why);
    throw new ActionSkipped(why);
  }

  /** Pide ejecutar otra automatización sobre este contacto: pasa por las mismas defensas que un hecho (profundidad, ciclo, tope por hora) y por sus condiciones, y corre en su propia ejecución. */
  private async runRule(tx: TenantTx, ruleId: string, ctx: ActionContext): Promise<StepOutcome> {
    const [target] = await tx.select().from(automations).where(and(eq(automations.id, ruleId), isNull(automations.deletedAt))).limit(1);
    if (!target) throw new ActionFailed('La automatización que debía ejecutar ya no existe');
    if (target.status !== 'active') throw new ActionSkipped(`«${target.name}» no está activa`);
    const origin = currentAutomationOrigin();
    const r = await this.enqueue.callRule(tx, target, ctx.contactId, origin, `call:${origin?.runId ?? 'sin-origen'}:${target.id}`, ctx.appointmentId);
    if (r === 'queued') return done(`Se ejecutará «${target.name}»`);
    if (r === 'no_match') throw new ActionSkipped(`El contacto no cumple las condiciones de «${target.name}»`);
    if (r === 'duplicate') throw new ActionSkipped(`Ya se había pedido ejecutar «${target.name}» desde esta ejecución`);
    // Se DEVUELVE (no se lanza): lanzarlo deshace el SAVEPOINT y con él la ejecución «omitida» que dejó el encolador, que es justo lo que se quiere poder ver en el historial
    return { outcome: 'skipped', detail: `«${target.name}» se omitió (ciclo, demasiadas reglas encadenadas o tope por hora): mira su historial` };
  }

  /** Activa al agente de IA de la conexión en la conversación abierta del contacto: desde ahora contesta lo que escriba el cliente (lo anterior no se contesta). */
  private async startAgent(tx: TenantTx, ctx: ActionContext): Promise<StepOutcome> {
    const t = await this.agents.startTarget(tx, ctx.contactId);
    if (!t.ok) throw new ActionSkipped({ no_conversation: 'No hay una conversación abierta con el contacto', no_agent: 'La conexión de la conversación no tiene un agente de IA activo', already_active: 'El agente de IA ya está activo en la conversación' }[t.reason]);
    await this.agents.resume(tx, t.conversationId, 'automation');
    return done('Agente de IA activado en la conversación');
  }

  /**
   * Llama a otro sistema (M9.5b, ADR-54): solo a un dominio de la lista de permitidos de la empresa, por https, sin seguir redirecciones, a una dirección pública validada, con 10 s de límite.
   * El cuerpo lleva solo las variables del contacto que el administrador puso, escapadas como JSON. Un fallo DEVUELVE «failed» (no lanza): lanzarlo deshace el SAVEPOINT y con él la
   * auditoría de lo que ya salió. En la auditoría y el historial queda el dominio, el método y el código de respuesta —nunca la dirección completa, el cuerpo ni la respuesta—.
   */
  private async httpRequest(tx: TenantTx, a: Extract<ActionDef, { type: 'http_request' }>, ctx: ActionContext): Promise<StepOutcome> {
    const dest = parseDestination(a.url);
    if (!dest.ok) throw new ActionFailed(dest.message);
    const [settings] = await tx.select({ hosts: automationSettings.httpAllowedHosts }).from(automationSettings).limit(1);
    if (!hostAllowed(dest.host, settings?.hosts ?? [])) throw new ActionFailed(`El dominio ${dest.host} no está en la lista de permitidos de la empresa`);
    const [c] = await tx.select({ id: contacts.id, name: contacts.name, email: contacts.email }).from(contacts).where(and(eq(contacts.id, ctx.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) throw new ActionFailed('El contacto ya no existe');
    const [p] = await tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, ctx.contactId), isNull(contactPhones.deletedAt))).orderBy(desc(contactPhones.isPrimary), contactPhones.createdAt).limit(1);
    const template = a.method === 'POST' && a.body !== undefined && a.body.trim() !== '' ? a.body : null;
    const body = template === null ? null : renderHttpBody(template, { nombre: c.name, primer_nombre: c.name.trim().split(/\s+/)[0] ?? '', correo: c.email ?? '', telefono: p?.e164 ?? '', id: c.id });
    if (body !== null && Buffer.byteLength(body, 'utf8') > OUTBOUND_MAX_BODY_BYTES) throw new ActionFailed(`El cuerpo pasa de ${OUTBOUND_MAX_BODY_BYTES / 1024} KB una vez armado`);
    const origin = currentAutomationOrigin();
    let status: number;
    try {
      status = (await this.outbound.send({ url: dest.url, method: a.method, body, idempotencyKey: `${origin?.runId ?? 'sin-origen'}:${ctx.step}` })).status;
    } catch (e) {
      if (e instanceof OutboundError) throw new ActionFailed(`Llamada a ${dest.host}: ${e.message}`);
      throw e;
    }
    await writeAudit(tx, { entityType: 'contact', entityId: ctx.contactId, field: 'http_request', oldValue: null, newValue: { host: dest.host, method: a.method, status, variables: template === null ? [] : httpVariablesUsed(template) }, source: 'automation' });
    if (status >= 200 && status < 300) return done(`Llamada a ${dest.host}: respondió ${status}`);
    if (status >= 300 && status < 400) return { outcome: 'failed', detail: `${dest.host} respondió ${status}: las redirecciones no se siguen` };
    return { outcome: 'failed', detail: `${dest.host} respondió ${status}` };
  }
}
