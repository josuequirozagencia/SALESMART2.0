import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface Person { id: string; name: string }
export interface Reminder {
  id: string;
  offset_minutes: number;
  send_at: string;
  status: 'scheduled' | 'sent' | 'skipped' | 'failed' | 'cancelled';
  via: 'text' | 'template' | null;
  reason: string | null;
  /** Estado de entrega del mensaje (`queued`, `sent`, `delivered`, `read`, `failed`). */
  delivery: string | null;
}
export interface AppointmentEmail {
  kind: 'confirmation' | 'rescheduled' | 'reminder';
  offset_minutes: number | null;
  send_at: string;
  status: 'scheduled' | 'sent' | 'skipped' | 'failed' | 'cancelled';
  reason: string | null;
}

export interface Appointment {
  id: string;
  contact: { id: string; name: string };
  conversation_id: string | null;
  owner: Person | null;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  kind: string;
  /** Tipo de cita de la empresa (V28); nulo en las citas antiguas. */
  type?: { id: string; name: string; modality: string } | null;
  /** Agenda compartida donde está la cita; nulo = la agenda personal de su asesor. */
  agenda?: { id: string; name: string } | null;
  notes: string | null;
  status: 'scheduled' | 'completed' | 'cancelled';
  cancel_reason: string | null;
  created_at: string;
  reminders: Reminder[];
  reminder_offsets: number[];
  reminder_template: { id: string; name: string } | null;
  can: { edit: boolean; cancel: boolean; complete: boolean };
  /** Google Calendar (67c): si esta cita se envía y cómo va (`null` = todavía sin sincronizar). */
  calendar?: { enabled: boolean; state: 'off' | 'pending' | 'synced' | 'failed' | 'gone' | null };
  /** Videollamada de Google Meet (V28): el enlace llega de Google, a veces unos segundos después de agendar. */
  video?: { enabled: boolean; state: 'none' | 'pending' | 'ready' | 'failed'; url: string | null; error: string | null };
  /** Mensaje de confirmación que se envió al agendar (`null` = no se pidió). */
  confirmation?: { state: 'pending' | 'sent' | 'sent_awaiting_link' | 'skipped'; reason: string | null } | null;
  /** Correos al cliente (ADR-106); una API anterior no los manda. */
  emails?: AppointmentEmail[];
  /** Quién hizo qué (V28 PR 7): cómo se creó y si la IA la reprogramó o la canceló. */
  origin?: { created_via: 'manual' | 'ai' | 'automation' | 'form'; rescheduled_by_ai: boolean; cancelled_by_ai: boolean; reschedule_count: number };
}
export interface TemplateVariable { id: string; part: string; key: string }
export interface AppointmentOptions {
  timezone: string;
  max_reminders: number;
  /** ¿Hay plantillas por esta conexión? Falso (cuentas de Zernio, ADR-82): solo recordatorios que salgan dentro de la ventana de 24 h. Omitido = sí. */
  templates_available?: boolean;
  window: { open: boolean; expires_at: string | null };
  templates: Array<{ id: string; name: string; language: string; category: string; body: string; variables: TemplateVariable[] }>;
  blocked: 'unassigned' | 'not_owner' | 'channel_off' | null;
  /** La conversación no tiene asesor: solo se puede agendar en una agenda compartida y la cita queda sin responsable (V28, PR 5b). */
  needs_agenda?: boolean;
  /** Estado del calendario de Google de la empresa (para el interruptor «Crear evento en Google Calendar»). */
  calendar: { state: 'connected' | 'needs_reconnect' | 'pending_calendar' | 'none' };
  /** ¿Se puede ofrecer la videollamada de Google Meet? (calendario conectado). */
  video?: { available: boolean };
  /** Textos de confirmación por omisión y las variables que admiten. */
  confirmation?: { default_text: string; default_text_video: string; variables: string[] };
  /** Tipos de cita vigentes y agendas compartidas vigentes de la empresa (V28). Sin tipos, el formulario ofrece la lista de siempre. */
  types?: Array<{ id: string; name: string; modality: string; duration_minutes: number; default_agenda_id: string | null; confirmation_enabled: boolean; email_enabled?: boolean; confirmation_text: string | null; reminder_offsets: number[] }>;
  agendas?: Array<{ id: string; name: string }>;
}
export interface AppointmentList { items: Appointment[]; timezone: string }
export interface AgendaFilters { from: string; to: string }

export interface CreateAppointmentInput {
  conversation_id: string;
  starts_at: string;
  duration_minutes: number;
  kind?: string;
  /** Tipo de cita de la empresa: el servidor toma de él el nombre, y los textos de los mensajes. */
  type_id?: string;
  /** Agenda compartida; sin ella, la del tipo o la personal. */
  agenda_id?: string | null;
  notes?: string;
  reminders: number[];
  reminder_template_id?: string;
  reminder_params?: Record<string, string>;
  /** ¿Crear la cita como evento en Google Calendar? (solo se manda con el calendario conectado). */
  calendar_event?: boolean;
  /** ¿Crear un enlace de Google Meet con la cita? (exige el evento en Google). */
  video_call?: boolean;
  /** Texto del mensaje de confirmación; sin él no se envía ninguno. */
  confirmation_text?: string;
  /** Falso = esta cita no manda correos al cliente (ADR-106). */
  client_emails?: boolean;
  /** Agendar aunque no haya cupo (solo un administrador). */
  force?: boolean;
}

/** Para qué se piden las horas libres: una cita nueva de una conversación, o reprogramar una que ya existe. */
export interface AvailabilityParams {
  conversationId?: string;
  appointmentId?: string;
  agendaId?: string;
  date: string;
  durationMinutes: number;
}
export interface DayAvailability {
  timezone: string;
  date: string;
  windows: Array<{ from: string; to: string }>;
  slots: Array<{ starts_at: string; remaining: number }>;
}

export function useAvailability(p: AvailabilityParams | null) {
  return useQuery({
    queryKey: ['availability', p],
    enabled: p !== null,
    staleTime: 0,
    retry: false,
    queryFn: () => {
      const q = new URLSearchParams({ date: p!.date, duration_minutes: String(p!.durationMinutes) });
      if (p!.appointmentId) q.set('appointment_id', p!.appointmentId);
      else q.set('conversation_id', p!.conversationId ?? '');
      if (!p!.appointmentId && p!.agendaId) q.set('agenda_id', p!.agendaId);
      return api<DayAvailability>(`/appointments/availability?${q.toString()}`);
    },
  });
}

export function useAppointmentOptions(conversationId: string) {
  return useQuery({ queryKey: ['appointment-options', conversationId], staleTime: 0, retry: false, queryFn: () => api<AppointmentOptions>(`/appointments/options?conversation_id=${conversationId}`) });
}

export function useAgenda(f: AgendaFilters) {
  return useQuery({
    queryKey: ['appointments', f],
    retry: false,
    queryFn: () => api<AppointmentList>(`/appointments?from=${encodeURIComponent(f.from)}&to=${encodeURIComponent(f.to)}`),
  });
}

export function useAppointment(id: string | undefined) {
  return useQuery({ queryKey: ['appointment', id], enabled: !!id, retry: false, queryFn: () => api<Appointment>(`/appointments/${id}`) });
}

function useDone() {
  const qc = useQueryClient();
  // Agendar mueve etiquetas, oportunidades y la conversación
  return () => Promise.all(['appointments', 'appointment', 'availability', 'conversation', 'conversations', 'opportunities', 'contacts'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

export function useCreateAppointment() {
  const done = useDone();
  return useMutation({ mutationFn: ({ key, input }: { key: string; input: CreateAppointmentInput }) => api<Appointment>('/appointments', { method: 'POST', body: input, headers: { 'idempotency-key': key } }), onSettled: done });
}

export function useUpdateAppointment(id: string) {
  const done = useDone();
  return useMutation({ mutationFn: (input: { starts_at?: string; duration_minutes?: number; kind?: string; notes?: string | null; reminders?: number[]; calendar_event?: boolean; video_call?: boolean; force?: boolean }) => api<Appointment>(`/appointments/${id}`, { method: 'PATCH', body: input }), onSettled: done });
}

/** «Reintentar» el enlace de la videollamada cuando Google no lo entregó. */
export function useRetryVideo(id: string) {
  const done = useDone();
  return useMutation({ mutationFn: () => api<Appointment>(`/appointments/${id}/video/retry`, { method: 'POST' }), onSettled: done });
}

export function useCancelAppointment(id: string) {
  const done = useDone();
  return useMutation({ mutationFn: (reason: string) => api<Appointment>(`/appointments/${id}/cancel`, { method: 'POST', body: { reason } }), onSettled: done });
}

export function useCompleteAppointment(id: string) {
  const done = useDone();
  return useMutation({ mutationFn: () => api<Appointment>(`/appointments/${id}/complete`, { method: 'POST' }), onSettled: done });
}

/** Opciones de «minutos antes» que se ofrecen (la API acepta cualquier valor entre 1 minuto y 30 días). */
export const REMINDER_CHOICES: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 15, label: '15 min antes' },
  { minutes: 30, label: '30 min antes' },
  { minutes: 60, label: '1 hora antes' },
  { minutes: 120, label: '2 horas antes' },
  { minutes: 1440, label: '1 día antes' },
  { minutes: 2880, label: '2 días antes' },
];
export const offsetLabel = (minutes: number): string => REMINDER_CHOICES.find((c) => c.minutes === minutes)?.label ?? (minutes % 1440 === 0 ? `${minutes / 1440} días antes` : minutes % 60 === 0 ? `${minutes / 60} h antes` : `${minutes} min antes`);
