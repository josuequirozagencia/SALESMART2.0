import { z } from 'zod';
import { isAppointmentEventType, type AppointmentFacts, type DomainEvent, type DomainEventType } from '../events';
import { parseDestination } from './address-guard';

/**
 * Modelo PURO de las automatizaciones (M9.3, ADR-54; F20): la forma válida de una regla (disparador, condiciones y acciones), si un hecho la dispara y si un contacto cumple sus condiciones.
 * Sin base de datos ni red: el servidor lo usa para validar lo que el editor guarda y para decidir al ejecutar (la interfaz es solo ayuda).
 */
export const MAX_ACTIONS = 10;
export const MAX_CONDITIONS = 10;
export const MAX_AUTOMATIONS = 50;
/** Hasta cuántas reglas pueden encadenarse (una provoca un hecho que dispara otra…). Pasado esto no se encola nada más. */
export const MAX_DEPTH = 5;
/** Ejecuciones de una misma regla sobre un mismo contacto en una hora: frena a una regla que se dispara en cascada sin repetirse en la cadena (p. ej. cada mensaje de una conversación larga). */
export const MAX_RUNS_PER_CONTACT_HOUR = 30;

const uuid = z.uuid();
const varKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

// ---------------------------------------------------------------------------------------------- disparador

const FILTERS = {
  contact_created: z.strictObject({ source: z.string().trim().min(1).max(40).optional() }),
  message_received: z.strictObject({ channel_id: uuid.optional() }),
  opportunity_created: z.strictObject({ pipeline_id: uuid.optional() }),
  stage_changed: z.strictObject({ pipeline_id: uuid.optional(), to_stage_id: uuid.optional(), to_status: z.enum(['open', 'won', 'lost']).optional() }),
  field_changed: z
    .strictObject({ field: varKey.optional(), value: z.string().trim().max(200).optional() })
    .refine((f) => f.field !== undefined || f.value === undefined, { path: ['value'], message: 'Para esperar un valor, elige antes el campo' }),
  form_submitted: z.strictObject({ form_id: uuid.optional() }),
  sale_created: z.strictObject({}),
  // Prospecto calificado (ADR-102): se puede acotar a quién lo marcó
  contact_qualified: z.strictObject({ by: z.enum(['ai', 'manual']).optional() }),
  // Los de citas no filtran: el tipo, la agenda, el asesor, quién la creó y el estado son condiciones (V28 3.8)
  appointment_scheduled: z.strictObject({}),
  appointment_rescheduled: z.strictObject({}),
  appointment_cancelled: z.strictObject({}),
  appointment_completed: z.strictObject({}),
  // Seguimiento de la IA (ADR-87, Fase 4): solo «se envió un paso» se puede acotar al paso N; lo demás se acota con condiciones
  follow_up_activated: z.strictObject({}),
  follow_up_step_sent: z.strictObject({ step: z.number().int().min(1).max(5).optional() }),
  follow_up_finished_no_reply: z.strictObject({}),
  follow_up_replied: z.strictObject({}),
} as const satisfies Record<DomainEventType, z.ZodType>;

export const TRIGGER_LABEL: Record<DomainEventType, string> = {
  contact_created: 'Se crea un contacto',
  message_received: 'Llega un mensaje del cliente',
  opportunity_created: 'Se crea una oportunidad',
  stage_changed: 'Una oportunidad cambia de etapa',
  field_changed: 'Cambia un campo del contacto',
  sale_created: 'Se registra una venta',
  form_submitted: 'Se envía un formulario',
  contact_qualified: 'Un contacto queda como prospecto calificado',
  appointment_scheduled: 'Se agenda una cita',
  appointment_rescheduled: 'Se reprograma una cita',
  appointment_cancelled: 'Se cancela una cita',
  appointment_completed: 'Se completa una cita',
  follow_up_activated: 'Empieza un seguimiento de la IA',
  follow_up_step_sent: 'El seguimiento de la IA envía un paso',
  follow_up_finished_no_reply: 'El seguimiento de la IA termina sin respuesta',
  follow_up_replied: 'El cliente responde a un seguimiento de la IA',
};

export const triggerSchema = z
  .strictObject({ type: z.enum(Object.keys(FILTERS) as [DomainEventType, ...DomainEventType[]]), filter: z.record(z.string(), z.unknown()).default({}) })
  .superRefine((t, ctx) => {
    const r = FILTERS[t.type].safeParse(t.filter);
    if (!r.success) for (const i of r.error.issues) ctx.addIssue({ code: 'custom', path: ['filter', ...i.path], message: i.message });
  });
export type TriggerDef = z.infer<typeof triggerSchema>;

/** ¿Este hecho dispara una regla con este disparador y filtro? */
export function matchesTrigger(type: DomainEventType, filter: Readonly<Record<string, unknown>>, e: DomainEvent): boolean {
  if (e.type !== type) return false;
  switch (e.type) {
    case 'contact_created':
      return filter['source'] === undefined || filter['source'] === e.source;
    case 'message_received':
      return filter['channel_id'] === undefined || filter['channel_id'] === e.channelId;
    case 'opportunity_created':
      return filter['pipeline_id'] === undefined || filter['pipeline_id'] === e.pipelineId;
    case 'stage_changed':
      return (filter['pipeline_id'] === undefined || filter['pipeline_id'] === e.pipelineId) && (filter['to_stage_id'] === undefined || filter['to_stage_id'] === e.toStageId) && (filter['to_status'] === undefined || filter['to_status'] === e.status);
    case 'field_changed':
      return (filter['field'] === undefined || filter['field'] === e.field) && (filter['value'] === undefined || String(filter['value']).trim().toLowerCase() === (e.newValue ?? '').trim().toLowerCase());
    case 'follow_up_step_sent':
      return filter['step'] === undefined || filter['step'] === e.step;
    case 'form_submitted':
      return filter['form_id'] === undefined || filter['form_id'] === e.formId;
    case 'contact_qualified':
      return filter['by'] === undefined || filter['by'] === e.by;
    case 'sale_created':
    case 'appointment_scheduled':
    case 'appointment_rescheduled':
    case 'appointment_cancelled':
    case 'appointment_completed':
    case 'follow_up_activated':
    case 'follow_up_finished_no_reply':
    case 'follow_up_replied':
      return true;
  }
}

/** Lo mínimo del hecho que se guarda en la ejecución (los ids que las acciones o las condiciones puedan necesitar); nunca texto de mensajes. */
export function contextOf(e: DomainEvent): Record<string, unknown> {
  switch (e.type) {
    case 'contact_created':
      return { source: e.source };
    case 'message_received':
      return { channel_id: e.channelId, conversation_id: e.conversationId, kind: e.kind };
    case 'opportunity_created':
      return { opportunity_id: e.opportunityId, pipeline_id: e.pipelineId, stage_id: e.stageId };
    case 'stage_changed':
      return { opportunity_id: e.opportunityId, pipeline_id: e.pipelineId, from_stage_id: e.fromStageId, to_stage_id: e.toStageId, status: e.status };
    case 'field_changed':
      return { field: e.field, old_value: e.oldValue, new_value: e.newValue };
    case 'sale_created':
      return { sale_id: e.saleId, total: e.total };
    case 'form_submitted':
      return { form_id: e.formId, submission_id: e.submissionId, disqualified: e.disqualified };
    case 'contact_qualified':
      return { by: e.by, ...(e.conversationId ? { conversation_id: e.conversationId } : {}) };
    case 'appointment_scheduled':
    case 'appointment_rescheduled':
    case 'appointment_cancelled':
    case 'appointment_completed':
      return { appointment_id: e.appointmentId };
    case 'follow_up_activated':
    case 'follow_up_step_sent':
    case 'follow_up_finished_no_reply':
    case 'follow_up_replied':
      return { chain_id: e.chainId, conversation_id: e.conversationId, step: e.step, total_steps: e.totalSteps, origin: e.origin };
  }
}

// ---------------------------------------------------------------------------------------------- condiciones

const CUSTOM_OPS = ['eq', 'neq', 'contains', 'gt', 'lt', 'is_empty', 'not_empty'] as const;
/** Condiciones sobre el seguimiento de la IA (ADR-87, Fase 4): valen con cualquier disparador (se leen de la cadena del hecho o, si no hay, del seguimiento más reciente del contacto). */
export const FOLLOW_UP_FIELDS = ['follow_up_status', 'follow_up_step', 'follow_up_silence', 'follow_up_idle_days', 'client_never_replied'] as const;
export type FollowUpField = (typeof FOLLOW_UP_FIELDS)[number];
export const isFollowUpField = (f: string): f is FollowUpField => (FOLLOW_UP_FIELDS as readonly string[]).includes(f);
/** `none` = el contacto no tiene seguimiento. */
export const FOLLOW_UP_STATUS_VALUES = ['none', 'active', 'paused', 'finished_no_reply', 'replied', 'cancelled'] as const;
/** Estados de una cadena y tipos de silencio (los mismos del módulo de seguimientos; se repiten aquí para no importar sus archivos internos). */
export type FollowUpChainStatus = Exclude<(typeof FOLLOW_UP_STATUS_VALUES)[number], 'none'>;
export type FollowUpSilence = 'never_replied' | 'stopped_replying';
const FOLLOW_UP_SILENCE_VALUES = ['never_replied', 'stopped_replying'];
/** Condiciones sobre la cita del hecho (V28 3.8): solo con un disparador de citas. */
export const APPOINTMENT_FIELDS = ['appointment_type', 'appointment_agenda', 'appointment_owner', 'appointment_created_by', 'appointment_status'] as const;
export type AppointmentField = (typeof APPOINTMENT_FIELDS)[number];
export const isAppointmentField = (f: string): f is AppointmentField => (APPOINTMENT_FIELDS as readonly string[]).includes(f);
const CREATED_VIA = ['manual', 'ai', 'automation', 'form'];
const APPOINTMENT_STATUS = ['scheduled', 'completed', 'cancelled'];
export const conditionSchema = z
  .strictObject({
    /** `custom:<variable>`, `tag`, `source`, `owner`, `consent` o una de las de la cita ({@link APPOINTMENT_FIELDS}). */
    field: z.string().regex(/^(?:custom:[a-z][a-z0-9_]{0,39}|tag|source|owner|consent|appointment_(?:type|agenda|owner|created_by|status)|follow_up_(?:status|step|silence|idle_days)|client_never_replied)$/),
    op: z.enum(['eq', 'neq', 'contains', 'gt', 'lt', 'gte', 'lte', 'is_empty', 'not_empty', 'has', 'not_has', 'is_set', 'is_unset']),
    value: z.string().trim().max(200).optional(),
  })
  .superRefine((c, ctx) => {
    const bad = (message: string): void => ctx.addIssue({ code: 'custom', path: ['op'], message });
    const needsValue = !['is_empty', 'not_empty', 'is_set', 'is_unset'].includes(c.op);
    if (needsValue && (c.value === undefined || c.value === '')) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Falta el valor de la condición' });
    if (c.field.startsWith('custom:') && !(CUSTOM_OPS as readonly string[]).includes(c.op)) bad('Esa comparación no aplica a un campo personalizado');
    if (c.field === 'tag') {
      if (c.op !== 'has' && c.op !== 'not_has') bad('Con etiquetas solo se puede elegir «tiene» o «no tiene»');
      else if (c.value && !uuid.safeParse(c.value).success) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Elige una etiqueta' });
    }
    if (c.field === 'source' && c.op !== 'eq' && c.op !== 'neq') bad('El origen solo se compara con «es» o «no es»');
    if (c.field === 'owner' && !['is_set', 'is_unset', 'eq', 'neq'].includes(c.op)) bad('El responsable solo se compara con «tiene», «no tiene», «es» o «no es»');
    if (c.field === 'owner' && (c.op === 'eq' || c.op === 'neq') && c.value && !uuid.safeParse(c.value).success) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Elige una persona' });
    if (c.field === 'consent' && (c.op !== 'eq' || !['unknown', 'granted', 'revoked'].includes(c.value ?? ''))) bad('El consentimiento se compara con «es» y uno de: sin definir, concedido o revocado');
    const badValue = (message: string): void => ctx.addIssue({ code: 'custom', path: ['value'], message });
    const compares = c.op === 'eq' || c.op === 'neq';
    if (c.field === 'appointment_type') {
      if (!compares) bad('El tipo de cita solo se compara con «es» o «no es»');
      else if (c.value && !uuid.safeParse(c.value).success) badValue('Elige un tipo de cita');
    }
    if (c.field === 'appointment_agenda' || c.field === 'appointment_owner') {
      if (!compares && c.op !== 'is_set' && c.op !== 'is_unset') bad(c.field === 'appointment_agenda' ? 'La agenda solo se compara con «es», «no es», «compartida» o «personal»' : 'El asesor de la cita solo se compara con «tiene», «no tiene», «es» o «no es»');
      else if (compares && c.value && !uuid.safeParse(c.value).success) badValue(c.field === 'appointment_agenda' ? 'Elige una agenda' : 'Elige una persona');
    }
    if (c.field === 'appointment_created_by') {
      if (!compares) bad('Quién creó la cita solo se compara con «es» o «no es»');
      else if (!CREATED_VIA.includes(c.value ?? '')) badValue('Elige persona, IA, automatización o formulario');
    }
    if (c.field === 'appointment_status') {
      if (!compares) bad('El estado de la cita solo se compara con «es» o «no es»');
      else if (!APPOINTMENT_STATUS.includes(c.value ?? '')) badValue('Elige agendada, completada o cancelada');
    }
    if (c.field === 'follow_up_status') {
      if (!compares) bad('El estado del seguimiento solo se compara con «es» o «no es»');
      else if (!(FOLLOW_UP_STATUS_VALUES as readonly string[]).includes(c.value ?? '')) badValue('Elige un estado del seguimiento');
    }
    if (c.field === 'follow_up_silence') {
      if (!compares) bad('El silencio del cliente solo se compara con «es» o «no es»');
      else if (!FOLLOW_UP_SILENCE_VALUES.includes(c.value ?? '')) badValue('Elige «nunca había respondido» o «dejó de responder»');
    }
    if (c.field === 'follow_up_step' || c.field === 'follow_up_idle_days') {
      if (!['eq', 'gte', 'lte'].includes(c.op) && !(c.field === 'follow_up_idle_days' && (c.op === 'gt' || c.op === 'lt'))) bad(c.field === 'follow_up_step' ? 'Los pasos enviados se comparan con «es», «al menos» o «como máximo»' : 'Los días sin respuesta se comparan con «es», «más de», «menos de», «al menos» o «como máximo»');
      else if (c.value !== undefined && !/^\d{1,3}$/.test(c.value)) badValue('Escribe un número entero, sin signo');
      else if (c.field === 'follow_up_step' && c.value !== undefined && Number(c.value) > 5) badValue('El seguimiento tiene hasta 5 pasos');
    }
    if (c.field === 'client_never_replied' && (c.op !== 'eq' || !['yes', 'no'].includes(c.value ?? ''))) bad('«El cliente nunca ha respondido» se compara con «es» y «sí» o «no»');
  });
export type ConditionDef = z.infer<typeof conditionSchema>;

/** Lo que se sabe del contacto al evaluar las condiciones. */
export interface ContactFacts {
  readonly customs: Readonly<Record<string, string | number | boolean | readonly string[] | null>>;
  readonly tagIds: ReadonlySet<string>;
  readonly source: string;
  readonly ownerId: string | null;
  readonly consent: string;
  /** La cita del hecho (o la que la ejecución arrastra): nulo si no hay ninguna. */
  readonly appointment?: AppointmentFacts | null;
  /** El seguimiento de la IA del hecho (o el más reciente del contacto): nulo si no tiene. Solo se carga si alguna condición lo pide. */
  readonly followUp?: FollowUpFacts | null;
  /** Que el contacto nunca haya escrito en ninguna conversación. Solo se carga si alguna condición lo pide. */
  readonly neverReplied?: boolean;
}

/** Lo que una condición necesita saber del seguimiento de un contacto (ADR-87). */
export interface FollowUpFacts {
  readonly status: FollowUpChainStatus;
  /** Pasos ya enviados (0 = ninguno todavía). */
  readonly step: number;
  readonly silence: FollowUpSilence;
  /** Días completos desde que el cliente escribió por última vez (o, si nunca lo hizo, desde que empezó el seguimiento). */
  readonly idleDays: number;
}

const norm = (v: unknown): string => String(v).trim().toLowerCase();
const isEmpty = (v: ContactFacts['customs'][string] | undefined): boolean => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** ¿El contacto cumple TODAS las condiciones? Sin condiciones, siempre. */
export function meetsConditions(conditions: readonly ConditionDef[], f: ContactFacts): boolean {
  return conditions.every((c) => meets(c, f));
}

function meets(c: ConditionDef, f: ContactFacts): boolean {
  const v = c.value ?? '';
  if (c.field === 'tag') return c.op === 'has' ? f.tagIds.has(v) : !f.tagIds.has(v);
  if (c.field === 'source') return c.op === 'eq' ? norm(f.source) === norm(v) : norm(f.source) !== norm(v);
  if (c.field === 'consent') return f.consent === v;
  if (isAppointmentField(c.field)) return meetsAppointment(c.field, c.op, v, f.appointment ?? null);
  if (isFollowUpField(c.field)) return meetsFollowUp(c.field, c.op, v, f);
  if (c.field === 'owner') return c.op === 'is_set' ? f.ownerId !== null : c.op === 'is_unset' ? f.ownerId === null : c.op === 'eq' ? f.ownerId === v : f.ownerId !== v;
  const cur = f.customs[c.field.slice('custom:'.length)];
  switch (c.op) {
    case 'is_empty':
      return isEmpty(cur);
    case 'not_empty':
      return !isEmpty(cur);
    case 'eq':
      return !isEmpty(cur) && (Array.isArray(cur) ? cur.some((x) => norm(x) === norm(v)) : norm(cur) === norm(v));
    case 'neq':
      return isEmpty(cur) || (Array.isArray(cur) ? !cur.some((x) => norm(x) === norm(v)) : norm(cur) !== norm(v));
    case 'contains':
      return !isEmpty(cur) && (Array.isArray(cur) ? cur.some((x) => norm(x).includes(norm(v))) : norm(cur).includes(norm(v)));
    case 'gt':
    case 'lt': {
      const a = typeof cur === 'number' ? cur : Number(cur);
      const b = Number(v.replace(',', '.'));
      if (isEmpty(cur) || !Number.isFinite(a) || !Number.isFinite(b)) return false;
      return c.op === 'gt' ? a > b : a < b;
    }
    default:
      return false;
  }
}

function compareNumber(op: ConditionDef['op'], a: number, b: number): boolean {
  switch (op) {
    case 'eq':
      return a === b;
    case 'gt':
      return a > b;
    case 'lt':
      return a < b;
    case 'gte':
      return a >= b;
    case 'lte':
      return a <= b;
    default:
      return false;
  }
}

function meetsFollowUp(field: FollowUpField, op: ConditionDef['op'], v: string, f: ContactFacts): boolean {
  const fu = f.followUp ?? null;
  if (field === 'client_never_replied') return f.neverReplied === undefined ? false : f.neverReplied === (v === 'yes');
  if (field === 'follow_up_status') {
    const cur = fu?.status ?? 'none';
    return op === 'eq' ? cur === v : cur !== v;
  }
  if (!fu) return false; // sin seguimiento no hay paso, silencio ni días que comparar
  if (field === 'follow_up_silence') return op === 'eq' ? fu.silence === v : fu.silence !== v;
  return compareNumber(op, field === 'follow_up_step' ? fu.step : fu.idleDays, Number(v));
}

function meetsAppointment(field: AppointmentField, op: ConditionDef['op'], v: string, a: AppointmentFacts | null): boolean {
  if (!a) return false;
  const cur = { appointment_type: a.typeId, appointment_agenda: a.agendaId, appointment_owner: a.ownerId, appointment_created_by: a.createdVia, appointment_status: a.status }[field];
  if (op === 'is_set') return cur !== null;
  if (op === 'is_unset') return cur === null;
  return op === 'eq' ? cur === v : cur !== v;
}

// ---------------------------------------------------------------------------------------------- acciones

export const ACTION_TYPES = ['assign_user', 'assign_queue', 'assign_appointment_owner', 'move_stage', 'upsert_opportunity', 'set_field', 'add_tag', 'remove_tag', 'create_task', 'send_text', 'send_template', 'wait', 'run_rule', 'start_agent', 'http_request'] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export const ACTION_LABEL: Record<ActionType, string> = {
  assign_user: 'Asignar a una persona',
  assign_queue: 'Asignar con el reparto de un departamento',
  assign_appointment_owner: 'Asignar asesor a la cita',
  move_stage: 'Mover la oportunidad de etapa',
  upsert_opportunity: 'Crear o actualizar oportunidad',
  set_field: 'Cambiar un campo del contacto',
  add_tag: 'Poner una etiqueta',
  remove_tag: 'Quitar una etiqueta',
  create_task: 'Crear una tarea',
  send_text: 'Enviar un mensaje de texto',
  send_template: 'Enviar una plantilla de WhatsApp',
  wait: 'Esperar',
  run_rule: 'Ejecutar otra automatización',
  start_agent: 'Activar al agente de IA en la conversación',
  http_request: 'Llamar a otro sistema (HTTP)',
};

/** Cuánto puede esperar una regla como mínimo y como máximo en una sola espera. */
export const MIN_WAIT_MS = 60_000;
export const MAX_WAIT_MS = 30 * 86_400_000;
export const WAIT_UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
export type WaitUnit = keyof typeof WAIT_UNITS;
/** Lo que dura una espera, en milisegundos. */
export const waitMs = (a: { amount: number; unit: WaitUnit }): number => a.amount * WAIT_UNITS[a.unit];
/** «2 horas», «1 día»…: para el historial y la prueba. */
export function waitText(a: { amount: number; unit: WaitUnit }): string {
  const one = a.amount === 1;
  return `${a.amount} ${{ minutes: one ? 'minuto' : 'minutos', hours: one ? 'hora' : 'horas', days: one ? 'día' : 'días' }[a.unit]}`;
}

/** Cuántas llamadas HTTP puede tener una regla como máximo. */
export const MAX_HTTP_ACTIONS = 3;
/** Las variables que puede llevar el cuerpo de una llamada HTTP (nunca la dirección: no se ponen datos personales en una dirección). */
export const HTTP_VARIABLES = ['nombre', 'primer_nombre', 'correo', 'telefono', 'id'] as const;
export type HttpVariable = (typeof HTTP_VARIABLES)[number];
export type HttpVariables = Record<HttpVariable, string>;
const HTTP_VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** Los valores de ejemplo con los que se comprueba, al guardar, que el cuerpo sigue siendo JSON válido. */
const HTTP_SAMPLE: HttpVariables = { nombre: 'Ana "la" Pérez', primer_nombre: 'Ana', correo: 'ana@ejemplo.com', telefono: '+593999999999', id: '018f2a5c-0000-7000-8000-000000000000' };

/** Las variables del cuerpo que no existen (vacío si todas son válidas). */
export function unknownHttpVariables(template: string): string[] {
  return [...template.matchAll(HTTP_VARIABLE)].map((m) => m[1]!).filter((v) => !(HTTP_VARIABLES as readonly string[]).includes(v.toLowerCase()));
}
/** Las variables que el cuerpo usa (para dejar constancia de qué datos salieron). */
export function httpVariablesUsed(template: string): HttpVariable[] {
  return [...new Set([...template.matchAll(HTTP_VARIABLE)].map((m) => m[1]!.toLowerCase()).filter((v): v is HttpVariable => (HTTP_VARIABLES as readonly string[]).includes(v)))];
}
/** Arma el cuerpo: cada variable se reemplaza por su valor ESCAPADO como texto JSON (un nombre con comillas no rompe ni inyecta nada). */
export function renderHttpBody(template: string, v: HttpVariables): string {
  return template.replace(HTTP_VARIABLE, (m, name: string) => {
    const key = name.toLowerCase() as HttpVariable;
    return (HTTP_VARIABLES as readonly string[]).includes(key) ? JSON.stringify(v[key]).slice(1, -1) : m;
  });
}
/** Si el cuerpo, ya armado, es un objeto o una lista JSON. */
export function isJsonContainer(text: string): boolean {
  try {
    const j: unknown = JSON.parse(text);
    return typeof j === 'object' && j !== null;
  } catch {
    return false;
  }
}

export const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('assign_user'), user_id: uuid }),
  z.strictObject({ type: z.literal('assign_queue'), queue_id: uuid }),
  z
    .strictObject({ type: z.literal('assign_appointment_owner'), mode: z.enum(['user', 'queue', 'conversation_owner']), user_id: uuid.optional(), queue_id: uuid.optional(), also_owner: z.boolean().default(false) })
    .superRefine((a, ctx) => {
      const issue = (path: string, message: string): void => ctx.addIssue({ code: 'custom', path: [path], message });
      if (a.mode === 'user' && a.user_id === undefined) issue('user_id', 'Elige una persona');
      if (a.mode === 'queue' && a.queue_id === undefined) issue('queue_id', 'Elige un departamento');
      if (a.mode !== 'user' && a.user_id !== undefined) issue('user_id', 'La persona solo se elige con «una persona»');
      if (a.mode !== 'queue' && a.queue_id !== undefined) issue('queue_id', 'El departamento solo se elige con «repartir en un departamento»');
    }),
  /** `lost_reason` solo aplica si la etapa es la de «perdida» (ADR-87): ahí la regla cierra la oportunidad. `create_if_missing`: sin oportunidad abierta, la crea en una etapa abierta. */
  z.strictObject({ type: z.literal('move_stage'), stage_id: uuid, lost_reason: z.string().trim().min(1).max(200).refine((v) => !/\p{Cc}/u.test(v), 'caracteres no permitidos').optional(), create_if_missing: z.boolean().optional() }),
  /** Sin oportunidad abierta en el pipeline de la etapa la crea; con una, la mueve hacia adelante (nunca retrocede). Sin `pipeline_id`, el pipeline por omisión. */
  z.strictObject({ type: z.literal('upsert_opportunity'), pipeline_id: uuid.optional(), stage_id: uuid }),
  z.strictObject({ type: z.literal('set_field'), field: varKey, value: z.string().trim().max(500) }),
  z.strictObject({ type: z.literal('add_tag'), tag_id: uuid }),
  z.strictObject({ type: z.literal('remove_tag'), tag_id: uuid }),
  z.strictObject({ type: z.literal('create_task'), title: z.string().trim().min(1).max(120), due_in_hours: z.number().int().min(0).max(720).optional(), assignee: z.union([z.literal('owner'), uuid]).default('owner') }),
  z
    .strictObject({ type: z.literal('send_text'), text: z.string().trim().max(1000).optional(), attachment: z.strictObject({ asset_id: uuid }).optional() })
    .refine((a) => (a.text ?? '') !== '' || a.attachment !== undefined, { message: 'Escribe el mensaje o adjunta un archivo de la biblioteca', path: ['text'] }),
  z
    .strictObject({ type: z.literal('wait'), amount: z.number().int().min(1).max(43_200), unit: z.enum(['minutes', 'hours', 'days']), /** ADR-87: al despertar, si el cliente escribió mientras esperaba, la ejecución se detiene en lugar de seguir. */ cancel_if_client_replies: z.boolean().optional() })
    .refine((a) => waitMs(a) >= MIN_WAIT_MS && waitMs(a) <= MAX_WAIT_MS, { message: 'La espera va de 1 minuto a 30 días', path: ['amount'] }),
  z.strictObject({ type: z.literal('run_rule'), automation_id: uuid }),
  z.strictObject({ type: z.literal('start_agent') }),
  z
    .strictObject({ type: z.literal('http_request'), method: z.enum(['GET', 'POST']), url: z.string().trim().min(1).max(2000), body: z.string().max(4000).optional() })
    .superRefine((a, ctx) => {
      const issue = (path: string, message: string): void => ctx.addIssue({ code: 'custom', path: [path], message });
      if (a.url.includes('{{')) issue('url', 'La dirección no puede llevar variables: no se ponen datos personales en una dirección');
      else {
        const d = parseDestination(a.url);
        if (!d.ok) issue('url', d.message);
      }
      if (a.method === 'GET' && a.body !== undefined && a.body.trim() !== '') issue('body', 'Una llamada GET no lleva cuerpo');
      if (a.method === 'POST' && a.body !== undefined && a.body.trim() !== '') {
        const bad = unknownHttpVariables(a.body);
        if (bad.length > 0) issue('body', `Variable desconocida: ${bad.map((b) => `{{${b}}}`).join(', ')}. Disponibles: ${HTTP_VARIABLES.map((h) => `{{${h}}}`).join(', ')}`);
        else if (!isJsonContainer(renderHttpBody(a.body, HTTP_SAMPLE))) issue('body', 'El cuerpo debe ser un JSON válido (un objeto o una lista); pon las variables entre comillas, por ejemplo {"nombre": "{{nombre}}"}');
      }
    }),
  z.strictObject({ type: z.literal('send_template'), channel_id: uuid, template_id: uuid, params: z.record(z.string().regex(/^(?:(?:header|body):[A-Za-z0-9_]{1,30}|button:\d{1,2}:[A-Za-z0-9_]{1,30})$/), z.string().max(200)).default({}) }),
]);
export type ActionDef = z.infer<typeof actionSchema>;

/** La definición completa de una regla, tal como la manda el editor. */
export const definitionSchema = z
  .strictObject({
    trigger: triggerSchema,
    conditions: z.array(conditionSchema).max(MAX_CONDITIONS).default([]),
    actions: z.array(actionSchema).max(MAX_ACTIONS).default([]),
  })
  .superRefine((d, ctx) => {
    if (isAppointmentEventType(d.trigger.type)) return;
    for (const [i, c] of d.conditions.entries()) if (isAppointmentField(c.field)) ctx.addIssue({ code: 'custom', path: ['conditions', i, 'field'], message: 'Las condiciones de la cita solo sirven con un disparador de citas' });
  });
export type DefinitionInput = z.input<typeof definitionSchema>;
export type Definition = z.output<typeof definitionSchema>;
