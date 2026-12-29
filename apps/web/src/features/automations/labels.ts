import type { PillKind } from '../../ui/Pill';
import type { ActionType, AutomationStatus, TriggerType, WaitUnit } from './useAutomations';

export const STATUS_LABEL: Record<AutomationStatus, string> = { draft: 'Borrador', active: 'Activa', paused: 'En pausa' };
export const STATUS_KIND: Record<AutomationStatus, PillKind> = { draft: 'muted', active: 'ok', paused: 'warn' };

export const TRIGGER_LABEL: Record<TriggerType, string> = {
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
export const TRIGGERS = Object.keys(TRIGGER_LABEL) as TriggerType[];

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
export const ACTIONS = Object.keys(ACTION_LABEL) as ActionType[];

/** Una frase que ayuda a elegir cada acción. */
export const ACTION_HINT: Record<ActionType, string> = {
  assign_user: 'Cambia el responsable del contacto y de sus oportunidades abiertas. No toca las conversaciones.',
  assign_queue: 'Reparte la conversación «sin asignar» del contacto con las reglas de ese departamento.',
  assign_appointment_owner: 'Actúa sobre la cita que disparó la regla; con otro disparador, sobre la próxima cita agendada del contacto. La persona tiene que atender a esa hora y no tener otra cita: si no, se anota y no se asigna.',
  move_stage: 'Mueve la oportunidad abierta del contacto en el pipeline de esa etapa. Si no tiene una, no pasa nada: para crearla usa «Crear o actualizar oportunidad». Moverla a «perdida» la cierra con su motivo; ganar no se hace aquí (es la venta).',
  upsert_opportunity: 'Si el contacto no tiene una oportunidad abierta en ese pipeline, la crea en la etapa; si la tiene, la lleva a esa etapa. Nunca la hace retroceder.',
  set_field: 'Escribe un valor en un campo personalizado del contacto.',
  add_tag: 'Con «Lead» sale además el evento Lead a Meta, una sola vez por contacto. «Cita agendada» y «Venta» las pone el sistema.',
  remove_tag: 'Una etiqueta personalizada o «Lead». Quitar «Lead» cancela su evento a Meta si aún no salió.',
  create_task: 'Usa {{nombre}} o {{primer_nombre}} en el título.',
  send_text: 'Solo a una conversación abierta y dentro de las 24 horas desde el último mensaje del cliente. Nunca abre una conversación. Puede llevar un archivo de la biblioteca (por GoHighLevel solo texto).',
  send_template: 'Puede abrir la conversación. Necesita una plantilla aprobada por Meta.',
  wait: 'La ejecución se pausa y sigue con las acciones de abajo cuando pase el tiempo (de 1 minuto a 30 días). Si pausas o borras la regla, o borras al contacto, no continúa; si editas la regla, lo que ya empezó sigue como estaba.',
  run_rule: 'Corre otra automatización activa con este contacto, en su propia ejecución y solo si el contacto cumple sus condiciones. Si se llaman en círculo, se corta.',
  http_request: 'Avisa a otro sistema (n8n, Zapier, tu CRM…). Solo a dominios que autorices en «Destinos permitidos», por https y sin seguir redirecciones. Si el destino pide una clave, va dentro de la dirección (solo la ve el administrador); no se guardan ni la dirección completa ni la respuesta, solo el dominio y el código.',
  start_agent: 'El agente de la conexión de la conversación contesta lo que el cliente escriba desde ahora (lo anterior no). Si una persona escribe después, el agente se pausa otra vez.',
};
export const HTTP_VARIABLE_HELP = ['{{nombre}}', '{{primer_nombre}}', '{{correo}}', '{{telefono}}', '{{id}}'];

/** ¿Este dominio está cubierto por la lista de permitidos? Igual que en el servidor (que es quien decide): exacto o `*.dominio` (nunca el dominio base). */
export function hostCovered(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

export const UNIT_LABEL: Record<WaitUnit, string> = { minutes: 'minutos', hours: 'horas', days: 'días' };

export const RUN_LABEL = { queued: 'En cola', waiting: 'Esperando', done: 'Hecha', skipped: 'Omitida', failed: 'Con fallos' } as const;
export const RUN_KIND: Record<keyof typeof RUN_LABEL, PillKind> = { queued: 'info', waiting: 'accent', done: 'ok', skipped: 'muted', failed: 'crit' };
export const STEP_LABEL = { done: 'Hecho', skipped: 'Omitido', failed: 'Falló' } as const;
export const STEP_KIND = { done: 'ok', skipped: 'muted', failed: 'crit' } as const satisfies Record<string, PillKind>;
export const WOULD_LABEL = { do: 'Lo haría', skip: 'Se omitiría', fail: 'Fallaría' } as const;
export const WOULD_KIND = { do: 'ok', skip: 'muted', fail: 'crit' } as const satisfies Record<string, PillKind>;

export const CONSENT_LABEL = { unknown: 'Sin definir', granted: 'Concedido', revoked: 'Revocado' } as const;

export const OP_LABEL: Record<string, string> = {
  eq: 'es igual a',
  neq: 'es distinto de',
  contains: 'contiene',
  gt: 'es mayor que',
  lt: 'es menor que',
  gte: 'es al menos',
  lte: 'es como máximo',
  is_empty: 'está vacío',
  not_empty: 'no está vacío',
  has: 'tiene',
  not_has: 'no tiene',
  is_set: 'tiene responsable',
  is_unset: 'no tiene responsable',
};
export const NO_VALUE_OPS = ['is_empty', 'not_empty', 'is_set', 'is_unset'];

/** Condiciones sobre la cita (V28): solo con un disparador de citas. */
export const APPOINTMENT_FIELD_LABEL = {
  appointment_type: 'Tipo de cita',
  appointment_agenda: 'Agenda de la cita',
  appointment_owner: 'Asesor de la cita',
  appointment_created_by: 'Quién creó la cita',
  appointment_status: 'Estado de la cita',
} as const;
export const isAppointmentField = (f: string): f is keyof typeof APPOINTMENT_FIELD_LABEL => f in APPOINTMENT_FIELD_LABEL;
export const CREATED_VIA_LABEL: Record<string, string> = { manual: 'Una persona', ai: 'La IA', automation: 'Una automatización', form: 'Un formulario' };
export const APPOINTMENT_STATUS_LABEL: Record<string, string> = { scheduled: 'Agendada', completed: 'Completada', cancelled: 'Cancelada' };

/** Condiciones sobre el seguimiento de la IA (ADR-87): valen con cualquier disparador. */
export const FOLLOW_UP_FIELD_LABEL = {
  follow_up_status: 'Estado del seguimiento',
  follow_up_step: 'Pasos enviados del seguimiento',
  follow_up_silence: 'Silencio del cliente',
  follow_up_idle_days: 'Días sin respuesta del cliente',
  client_never_replied: 'El cliente nunca ha respondido',
} as const;
export const isFollowUpField = (f: string): f is keyof typeof FOLLOW_UP_FIELD_LABEL => f in FOLLOW_UP_FIELD_LABEL;
export const FOLLOW_UP_STATUS_LABEL: Record<string, string> = { none: 'Sin seguimiento', active: 'En curso', paused: 'En pausa', finished_no_reply: 'Terminó sin respuesta', replied: 'El cliente respondió', cancelled: 'Cancelado' };
export const FOLLOW_UP_SILENCE_LABEL: Record<string, string> = { never_replied: 'Nunca había respondido', stopped_replying: 'Dejó de responder' };
export const YES_NO_LABEL: Record<string, string> = { yes: 'Sí', no: 'No' };

/** Cómo se dice cada comparación según el campo («tiene responsable» no sirve para una agenda). */
export function opLabel(field: string, op: string): string {
  if (field === 'follow_up_idle_days') return ({ eq: 'es', gt: 'es más de', lt: 'es menos de', gte: 'es al menos', lte: 'es como máximo' } as Record<string, string>)[op] ?? op;
  if (field === 'follow_up_step') return ({ eq: 'es', gte: 'es al menos', lte: 'es como máximo' } as Record<string, string>)[op] ?? op;
  if (isFollowUpField(field)) return op === 'neq' ? 'no es' : 'es';
  if (isAppointmentField(field)) {
    if (op === 'eq') return 'es';
    if (op === 'neq') return 'no es';
    if (field === 'appointment_agenda') return op === 'is_set' ? 'es una agenda compartida' : 'es la agenda personal';
    return op === 'is_set' ? 'tiene asesor' : 'sin asesor';
  }
  return OP_LABEL[op] ?? op;
}

/** Los operadores que el servidor acepta según el campo de la condición. */
export function opsFor(field: string): string[] {
  if (field.startsWith('custom:')) return ['eq', 'neq', 'contains', 'gt', 'lt', 'is_empty', 'not_empty'];
  if (field === 'tag') return ['has', 'not_has'];
  if (field === 'source') return ['eq', 'neq'];
  if (field === 'owner') return ['is_set', 'is_unset', 'eq', 'neq'];
  if (field === 'appointment_owner') return ['is_unset', 'is_set', 'eq', 'neq'];
  if (field === 'appointment_agenda') return ['eq', 'neq', 'is_set', 'is_unset'];
  if (isAppointmentField(field)) return ['eq', 'neq'];
  if (field === 'follow_up_status' || field === 'follow_up_silence') return ['eq', 'neq'];
  if (field === 'follow_up_step') return ['gte', 'eq', 'lte'];
  if (field === 'follow_up_idle_days') return ['gte', 'gt', 'eq', 'lt', 'lte'];
  return ['eq']; // consentimiento
}

/** Orígenes conocidos de un contacto (el servidor acepta cualquier texto: el origen puede ser el de una integración). */
export const SOURCE_SUGGESTIONS = ['manual', 'import', 'meta_ctwa', 'whatsapp', 'form', 'messenger', 'instagram'];
