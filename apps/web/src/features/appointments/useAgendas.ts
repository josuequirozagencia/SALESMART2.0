import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { WeekHours } from '../../lib/types';

/** Agenda compartida (V28, ADR-79): varias personas atienden en ella con su propio horario y cupo. */
export interface Agenda {
  id: string;
  name: string;
  capacity: number;
  buffer_minutes: number;
  /** Horario propio por día; nulo = hereda el de `inherit_queue_id` o, sin él, el de la empresa. */
  days: WeekHours | null;
  inherit_queue_id: string | null;
  archived: boolean;
}
export interface AgendaInput {
  name: string;
  capacity: number;
  buffer_minutes: number;
  days: WeekHours | null;
  inherit_queue_id: string | null;
}
export interface AgendaList { items: Agenda[]; limits: { max_agendas: number } }

export type Modality = 'in_person' | 'video' | 'phone' | 'link';
/** Tipo de cita: cómo es la cita, qué mensajes salen y qué puede hacer la IA con ella. */
export interface AppointmentType {
  id: string;
  name: string;
  fact_name: string | null;
  modality: Modality;
  location: string | null;
  default_agenda_id: string | null;
  duration_minutes: number;
  duration_min_minutes: number;
  duration_max_minutes: number;
  min_notice_minutes: number;
  horizon_days: number;
  max_active_per_contact: number;
  confirmation_enabled: boolean;
  /** Correos al cliente (ADR-106); una API anterior no lo manda. */
  email_enabled?: boolean;
  confirmation_text: string | null;
  reminder_text: string | null;
  reminder_offsets: number[];
  ai_can_book: boolean;
  ai_can_reschedule: boolean;
  ai_can_cancel: boolean;
  ai_min_notice_minutes: number;
  ai_max_reschedules: number;
  ai_cancel_requires_reason: boolean;
  archived: boolean;
}
export type AppointmentTypeInput = Omit<AppointmentType, 'id' | 'archived'>;
export interface AppointmentTypeList { items: AppointmentType[]; limits: { max_types: number }; variables: string[] }

const AGENDAS = ['agendas'] as const;
const TYPES = ['appointment-types'] as const;
const withArchived = (path: string, archived: boolean): string => (archived ? `${path}?include_archived=1` : path);

export function useAgendaList(archived: boolean) {
  return useQuery({ queryKey: [...AGENDAS, archived], retry: false, queryFn: () => api<AgendaList>(withArchived('/agendas', archived)) });
}
export function useTypeList(archived: boolean) {
  return useQuery({ queryKey: [...TYPES, archived], retry: false, queryFn: () => api<AppointmentTypeList>(withArchived('/appointment-types', archived)) });
}

/** Cambiar una agenda o un tipo cambia lo que ofrece «Agendar» y lo que dicen las citas ya hechas. */
function useRefresh(root: readonly string[]) {
  const qc = useQueryClient();
  return () => Promise.all([root, ['appointment-options'], ['appointments']].map((k) => qc.invalidateQueries({ queryKey: [...k] })));
}

export function useCreateAgenda() {
  const done = useRefresh(AGENDAS);
  return useMutation({ mutationFn: (input: AgendaInput) => api<Agenda>('/agendas', { method: 'POST', body: input }), onSettled: done });
}
export function useUpdateAgenda() {
  const done = useRefresh(AGENDAS);
  return useMutation({ mutationFn: ({ id, input }: { id: string; input: Partial<AgendaInput> }) => api<Agenda>(`/agendas/${id}`, { method: 'PATCH', body: input }), onSettled: done });
}
export function useArchiveAgenda() {
  const done = useRefresh(AGENDAS);
  return useMutation({ mutationFn: ({ id, restore }: { id: string; restore?: boolean }) => api<Agenda>(`/agendas/${id}/${restore ? 'restore' : 'archive'}`, { method: 'POST' }), onSettled: done });
}

export function useCreateType() {
  const done = useRefresh(TYPES);
  return useMutation({ mutationFn: (input: Partial<AppointmentTypeInput> & { name: string }) => api<AppointmentType>('/appointment-types', { method: 'POST', body: input }), onSettled: done });
}
export function useUpdateType() {
  const done = useRefresh(TYPES);
  return useMutation({ mutationFn: ({ id, input }: { id: string; input: Partial<AppointmentTypeInput> }) => api<AppointmentType>(`/appointment-types/${id}`, { method: 'PATCH', body: input }), onSettled: done });
}
export function useArchiveType() {
  const done = useRefresh(TYPES);
  return useMutation({ mutationFn: ({ id, restore }: { id: string; restore?: boolean }) => api<AppointmentType>(`/appointment-types/${id}/${restore ? 'restore' : 'archive'}`, { method: 'POST' }), onSettled: done });
}
