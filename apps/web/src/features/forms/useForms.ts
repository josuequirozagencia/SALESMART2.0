import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { TemplateList, WeekHours } from '../../lib/types';

export type FieldKind = 'text' | 'long_text' | 'email' | 'phone' | 'number' | 'select' | 'radio' | 'checkbox' | 'date';
/** Formas del botón de enviar (ADR-98). */
export type ButtonShape = 'square' | 'rounded' | 'pill';
export type FormStatus = 'draft' | 'published' | 'paused';

export interface FormCard {
  id: string;
  name: string;
  /** Dato de ejemplo creado por el sistema (M10.6): se marca «Ejemplo». */
  is_sample?: boolean | undefined;
  description: string | null;
  status: FormStatus;
  field_count: number;
  submissions: number;
  last_submission_at: string | null;
  /** El identificador público (solo permite enviar). */
  public_token: string;
  created_at: string;
}

/** Un campo del formulario; `maps_to`: `name`, `phone`, `email`, `note` o `custom:<variable>`. */
export interface FormField {
  id?: string;
  key?: string;
  kind: FieldKind;
  label: string;
  maps_to: string;
  required: boolean;
  options: string[] | null;
  placeholder?: string | null;
  /** Respuestas que no califican: quien elija una no ve la agenda (ADR-104). Solo en campos de selección. */
  disqualify?: string[] | null;
}

export interface FormDesign {
  /** `#rrggbb`. */
  button_color: string;
  button_shape: ButtonShape;
  button_text: string;
}

/** Con qué puede escribirle el formulario al lead y qué secuencia tiene el agente de cada conexión (`GET /forms/options`). */
export interface FormOptions {
  /** Con Google Calendar conectado, las citas por videollamada llevan su enlace de Meet. */
  google_connected: boolean;
  timezone: string;
  advisors: Array<{ id: string; name: string }>;
  channels: Array<{
    id: string;
    name: string;
    /** `official`: el primer mensaje es una plantilla aprobada; `qr`: texto libre. */
    kind: 'official' | 'qr';
    agent: { id: string; name: string; sequence: 'ready' | 'agent_off' | 'disabled' | 'no_steps' | 'needs_template' } | null;
  }>;
}

/** Qué ve primero quien abre un formulario con agenda. */
export type BookingOrder = 'form_first' | 'calendar_first';

export interface FormDetail extends FormCard {
  /** Asesor fijo que recibe los leads; sin él los reparte el departamento. */
  owner_id: string | null;
  design: FormDesign;
  queue_id: string | null;
  pipeline_id: string | null;
  stage_id: string | null;
  extra_tag_id: string | null;
  mark_lead: boolean;
  mark_registration: boolean;
  consent_text: string;
  thanks_message: string;
  redirect_url: string | null;
  allowed_domains: string[];
  phone_prefix: string;
  /** Seguimiento de cada envío: tarea para el responsable y, opcionalmente, un primer mensaje de WhatsApp (plantilla en la conexión oficial, `text` por QR). `params`: valor de cada variable de la plantilla por su clave (`body:1`). `ai`: después arranca la secuencia del agente. */
  follow_up: { task: boolean; channel_id: string | null; template_id: string | null; params: Record<string, string>; text: string | null; ai: boolean };
  /** Agenda del formulario (ADR-104); sin `type_id`, solo recoge datos. `channel_id`: por dónde sale la confirmación con el enlace (plantilla en la oficial; por QR, el texto del tipo de cita). */
  booking: { type_id: string | null; agenda_id: string | null; order: BookingOrder; channel_id: string | null; template_id: string | null; params: Record<string, string>; /** Horario propio del formulario; null = las horas de atención de la agenda */ days: WeekHours | null };
  disqualified_message: string;
  heading: string | null;
  intro: string | null;
  fields: FormField[];
  /** Qué le falta para poder publicarse. */
  missing: string[];
}

export type FormPatch = Partial<{
  name: string;
  description: string | null;
  queue_id: string | null;
  pipeline_id: string | null;
  stage_id: string | null;
  extra_tag_id: string | null;
  mark_lead: boolean;
  mark_registration: boolean;
  consent_text: string;
  thanks_message: string;
  redirect_url: string | null;
  allowed_domains: string[];
  phone_prefix: string;
  follow_up_task: boolean;
  follow_up_channel_id: string | null;
  follow_up_template_id: string | null;
  follow_up_params: Record<string, string>;
  follow_up_text: string | null;
  follow_up_ai: boolean;
  owner_id: string | null;
  button_color: string;
  button_shape: ButtonShape;
  button_text: string;
  booking_type_id: string | null;
  booking_agenda_id: string | null;
  booking_order: BookingOrder;
  booking_channel_id: string | null;
  booking_template_id: string | null;
  booking_params: Record<string, string>;
  booking_days: WeekHours | null;
  disqualified_message: string;
  heading: string | null;
  intro: string | null;
}>;

export interface FormSubmission {
  id: string;
  at: string;
  contact: { id: string; name: string };
  contact_created: boolean;
  source_url: string | null;
  utm: Record<string, string>;
  values: Record<string, unknown>;
  /** Contestó algo que no califica: no vio la agenda. */
  disqualified?: boolean;
  appointment?: { id: string; starts_at: string; status: string } | null;
}

export function useForms() {
  return useQuery({ queryKey: ['forms'], retry: false, queryFn: () => api<{ items: FormCard[]; limits: { max_forms: number } }>('/forms') });
}

export function useForm(id: string) {
  return useQuery({ queryKey: ['form', id], retry: false, queryFn: () => api<FormDetail>(`/forms/${id}`) });
}

/** Asesores y conexiones que se pueden elegir en un formulario. */
export function useFormOptions() {
  return useQuery({ queryKey: ['form-options'], retry: false, queryFn: () => api<FormOptions>('/forms/options') });
}

/** Las plantillas de una conexión (para elegir la del seguimiento). Sin conexión elegida no consulta. */
export function useFollowUpTemplates(channelId: string) {
  return useQuery({ queryKey: ['channel-templates', channelId], enabled: channelId !== '', retry: false, queryFn: () => api<TemplateList>(`/channels/${channelId}/templates`) });
}

export function useFormSubmissions(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['form-submissions', id], enabled, retry: false, queryFn: () => api<{ items: FormSubmission[]; next_cursor: string | null }>(`/forms/${id}/submissions?limit=50`) });
}

export function useFormMutations() {
  const qc = useQueryClient();
  const done = (id?: string) => async (): Promise<void> => {
    await Promise.all([qc.invalidateQueries({ queryKey: ['forms'] }), id ? qc.invalidateQueries({ queryKey: ['form', id] }) : Promise.resolve()]);
  };
  return {
    create: useMutation({ mutationFn: (b: { name: string; description?: string | null }) => api<FormDetail>('/forms', { method: 'POST', body: b }), onSettled: done() }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: FormPatch }) => api<FormDetail>(`/forms/${id}`, { method: 'PATCH', body: patch }), onSettled: (_d, _e, v) => done(v.id)() }),
    setFields: useMutation({ mutationFn: ({ id, fields }: { id: string; fields: FormField[] }) => api<FormDetail>(`/forms/${id}/fields`, { method: 'PUT', body: { fields: fields.map((f) => ({ ...(f.key ? { key: f.key } : {}), kind: f.kind, label: f.label, maps_to: f.maps_to, required: f.required, options: f.options, placeholder: f.placeholder?.trim() ? f.placeholder.trim() : null, ...(f.disqualify?.length ? { disqualify: f.disqualify } : {}) })) } }), onSettled: (_d, _e, v) => done(v.id)() }),
    publish: useMutation({ mutationFn: (id: string) => api<FormDetail>(`/forms/${id}/publish`, { method: 'POST' }), onSettled: (_d, _e, id) => done(id)() }),
    pause: useMutation({ mutationFn: (id: string) => api<FormDetail>(`/forms/${id}/pause`, { method: 'POST' }), onSettled: (_d, _e, id) => done(id)() }),
    remove: useMutation({ mutationFn: (id: string) => api<{ id: string; deleted: true }>(`/forms/${id}`, { method: 'DELETE' }), onSettled: done() }),
  };
}
