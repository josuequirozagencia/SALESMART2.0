import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export type TriggerType = 'contact_created' | 'message_received' | 'opportunity_created' | 'stage_changed' | 'field_changed' | 'sale_created' | 'form_submitted' | 'contact_qualified' | 'appointment_scheduled' | 'appointment_rescheduled' | 'appointment_cancelled' | 'appointment_completed' | 'follow_up_activated' | 'follow_up_step_sent' | 'follow_up_finished_no_reply' | 'follow_up_replied';
/** Los disparadores de citas (V28): son los únicos que admiten condiciones sobre la cita. */
export const isAppointmentTrigger = (t: TriggerType): boolean => t.startsWith('appointment_');
/** Los disparadores del seguimiento de la IA (ADR-87): admiten condiciones sobre el seguimiento, igual que cualquier otro disparador. */
export const isFollowUpTrigger = (t: TriggerType): boolean => t.startsWith('follow_up_');
export type ActionType = 'assign_user' | 'assign_queue' | 'assign_appointment_owner' | 'move_stage' | 'upsert_opportunity' | 'set_field' | 'add_tag' | 'remove_tag' | 'create_task' | 'send_text' | 'send_template' | 'wait' | 'run_rule' | 'start_agent' | 'http_request';
export type WaitUnit = 'minutes' | 'hours' | 'days';
export type AutomationStatus = 'draft' | 'active' | 'paused';

export interface Trigger {
  type: TriggerType;
  /** Según el disparador: `source`, `channel_id`, `pipeline_id`, `to_stage_id`, `to_status`, `form_id`, `field`, `value` o `step` (el paso: el servidor lo guarda y lo devuelve como número, así que se lee siempre con `String()`). */
  filter: Record<string, string>;
}
/** `field`: `custom:<variable>`, `tag`, `source`, `owner`, `consent` o, con un disparador de citas, `appointment_type|agenda|owner|created_by|status`. */
export interface Condition {
  field: string;
  op: string;
  value?: string;
}
/** Una acción: solo se usan los datos de su tipo (el servidor valida la forma estricta). */
export interface Action {
  type: ActionType;
  user_id?: string;
  queue_id?: string;
  /** Asignar asesor a la cita: una persona, el reparto de un departamento o el responsable de la conversación; y si además queda responsable de la conversación y del contacto sin responsable. */
  mode?: 'user' | 'queue' | 'conversation_owner';
  also_owner?: boolean;
  stage_id?: string;
  /** Crear o actualizar oportunidad: sin él, el pipeline por omisión. */
  pipeline_id?: string;
  /** Solo al mover a la etapa de perdida (ADR-87). */
  lost_reason?: string;
  /** Mover de etapa: sin oportunidad abierta, crearla en esa etapa. */
  create_if_missing?: boolean;
  field?: string;
  value?: string;
  tag_id?: string;
  title?: string;
  due_in_hours?: number;
  /** `owner` (el responsable del contacto) o el id de una persona. */
  assignee?: string;
  text?: string;
  /** Enviar un mensaje: un archivo de la biblioteca que lo acompaña (solo su id). */
  attachment?: { asset_id: string };
  channel_id?: string;
  template_id?: string;
  params?: Record<string, string>;
  /** Esperar: cuánto y en qué unidad (de 1 minuto a 30 días). */
  amount?: number;
  unit?: WaitUnit;
  /** Esperar: si el cliente escribe mientras tanto, la ejecución se detiene (ADR-87). */
  cancel_if_client_replies?: boolean;
  /** Ejecutar otra automatización. */
  automation_id?: string;
  /** Llamada HTTP: método, dirección (https, sin variables) y cuerpo JSON (solo POST). */
  method?: 'GET' | 'POST';
  url?: string;
  body?: string;
}

export interface Automation {
  id: string;
  name: string;
  /** Dato de ejemplo creado por el sistema (M10.6): se marca «Ejemplo». */
  is_sample?: boolean | undefined;
  description: string | null;
  status: AutomationStatus;
  trigger: Trigger;
  conditions: Condition[];
  actions: Action[];
  version: number;
  /** Ejecuciones de los últimos 7 días por resultado. */
  recent: { done: number; skipped: number; failed: number; queued: number; waiting: number };
  created_at: string;
  updated_at: string;
}
export interface AutomationList {
  items: Automation[];
  limits: { max_automations: number };
}
export interface AutomationInput {
  name: string;
  description: string | null;
  trigger: Trigger;
  conditions: Condition[];
  actions: Action[];
}

export interface RunStep {
  position: number;
  action: string;
  label: string;
  outcome: 'done' | 'skipped' | 'failed';
  detail: string | null;
}
export interface Run {
  id: string;
  at: string;
  /** `waiting`: una acción «esperar» la dejó en pausa hasta `resume_at`. */
  status: 'queued' | 'waiting' | 'done' | 'skipped' | 'failed';
  resume_at: string | null;
  reason: string | null;
  event_type: string;
  depth: number;
  contact: { id: string; name: string };
  steps: RunStep[];
}
export interface DryRun {
  contact: { id: string; name: string };
  conditions: Array<{ index: number; met: boolean }>;
  meets: boolean;
  actions: Array<{ position: number; action: string; label: string; would: 'do' | 'skip' | 'fail'; detail: string; after_wait: boolean }>;
}

/** Solo conserva los datos que corresponden al tipo de la acción (lo demás el servidor lo rechazaría por forma estricta). */
export function cleanAction(a: Action): Action {
  switch (a.type) {
    case 'assign_user':
      return { type: a.type, user_id: a.user_id ?? '' };
    case 'assign_queue':
      return { type: a.type, queue_id: a.queue_id ?? '' };
    case 'assign_appointment_owner': {
      const mode = a.mode ?? 'user';
      return { type: a.type, mode, ...(mode === 'user' ? { user_id: a.user_id ?? '' } : {}), ...(mode === 'queue' ? { queue_id: a.queue_id ?? '' } : {}), also_owner: a.also_owner ?? false };
    }
    case 'move_stage':
      return { type: a.type, stage_id: a.stage_id ?? '', ...((a.lost_reason ?? '').trim() ? { lost_reason: a.lost_reason!.trim() } : {}), ...(a.create_if_missing ? { create_if_missing: true } : {}) };
    case 'upsert_opportunity':
      return { type: a.type, stage_id: a.stage_id ?? '', ...(a.pipeline_id ? { pipeline_id: a.pipeline_id } : {}) };
    case 'set_field':
      return { type: a.type, field: a.field ?? '', value: a.value ?? '' };
    case 'add_tag':
    case 'remove_tag':
      return { type: a.type, tag_id: a.tag_id ?? '' };
    case 'create_task':
      return { type: a.type, title: a.title ?? '', ...(a.due_in_hours !== undefined && Number.isFinite(a.due_in_hours) ? { due_in_hours: a.due_in_hours } : {}), assignee: a.assignee || 'owner' };
    case 'send_text':
      return { type: a.type, ...((a.text ?? '').trim() !== '' || !a.attachment ? { text: a.text ?? '' } : {}), ...(a.attachment ? { attachment: { asset_id: a.attachment.asset_id } } : {}) };
    case 'send_template':
      return { type: a.type, channel_id: a.channel_id ?? '', template_id: a.template_id ?? '', params: a.params ?? {} };
    case 'wait':
      return { type: a.type, amount: a.amount ?? 1, unit: a.unit ?? 'hours', ...(a.cancel_if_client_replies ? { cancel_if_client_replies: true } : {}) };
    case 'run_rule':
      return { type: a.type, automation_id: a.automation_id ?? '' };
    case 'start_agent':
      return { type: a.type };
    case 'http_request': {
      const method = a.method ?? 'POST';
      return { type: a.type, method, url: (a.url ?? '').trim(), ...(method === 'POST' && (a.body ?? '').trim() !== '' ? { body: a.body } : {}) };
    }
  }
}

/** Las automatizaciones de la empresa (solo el administrador; para el resto el servidor responde 403). */
export function useAutomations() {
  return useQuery({ queryKey: ['automations'], retry: false, queryFn: () => api<AutomationList>('/automations') });
}

/** Los dominios a los que las automatizaciones pueden llamar (lista de permitidos de la empresa). */
export interface AutomationSettings {
  http_allowed_hosts: string[];
  limits: { max_hosts: number };
}
export function useAutomationSettings() {
  return useQuery({ queryKey: ['automation-settings'], retry: false, queryFn: () => api<AutomationSettings>('/automations/settings') });
}
export function useSaveAutomationSettings() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (hosts: string[]) => api<AutomationSettings>('/automations/settings', { method: 'PUT', body: { http_allowed_hosts: hosts } }), onSettled: () => qc.invalidateQueries({ queryKey: ['automation-settings'] }) });
}

export function useAutomationRuns(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['automation-runs', id], enabled, retry: false, queryFn: () => api<{ items: Run[]; next_cursor: string | null }>(`/automations/${id}/runs?limit=50`) });
}

export function useAutomationMutations() {
  const qc = useQueryClient();
  const done = (id?: string) => async (): Promise<void> => {
    await Promise.all([qc.invalidateQueries({ queryKey: ['automations'] }), id ? qc.invalidateQueries({ queryKey: ['automation-runs', id] }) : Promise.resolve()]);
  };
  return {
    create: useMutation({ mutationFn: (b: AutomationInput) => api<Automation>('/automations', { method: 'POST', body: { ...b, actions: b.actions.map(cleanAction) } }), onSettled: done() }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: Partial<AutomationInput> }) => api<Automation>(`/automations/${id}`, { method: 'PATCH', body: { ...patch, ...(patch.actions ? { actions: patch.actions.map(cleanAction) } : {}) } }), onSettled: (_d, _e, v) => done(v.id)() }),
    activate: useMutation({ mutationFn: (id: string) => api<Automation>(`/automations/${id}/activate`, { method: 'POST' }), onSettled: (_d, _e, id) => done(id)() }),
    pause: useMutation({ mutationFn: (id: string) => api<Automation>(`/automations/${id}/pause`, { method: 'POST' }), onSettled: (_d, _e, id) => done(id)() }),
    remove: useMutation({ mutationFn: (id: string) => api<{ id: string; deleted: true }>(`/automations/${id}`, { method: 'DELETE' }), onSettled: done() }),
    test: useMutation({ mutationFn: ({ id, contactId }: { id: string; contactId: string }) => api<DryRun>(`/automations/${id}/test`, { method: 'POST', body: { contact_id: contactId } }) }),
  };
}
