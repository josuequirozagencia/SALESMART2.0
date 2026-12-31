import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface MetaSettings {
  configured: boolean;
  /** ¿El servidor puede hablar con Meta y cifrar credenciales? Si no, no se puede guardar. */
  available: boolean;
  dataset_id: string | null;
  /** Cuenta de WhatsApp Business y dataset donde Meta recibe los eventos de los chats (v20). */
  waba_id: string | null;
  messaging_dataset_id: string | null;
  /** Últimos 4 del token: lo único que se devuelve de él. */
  token_last4: string | null;
  grace_minutes: number;
  test_event_code: string | null;
  enabled: boolean;
  /** ¿El Lead sin clic de anuncio sale al pixel con el teléfono con huella? */
  lead_without_click?: boolean;
  last_error: string | null;
  last_check_at: string | null;
  /** Último evento que Meta confirmó haber recibido (no es lo mismo que comprobar el token). */
  last_event_at?: string | null;
  counts: Record<string, number>;
}
export interface MetaEvent {
  id: string;
  event_id: string;
  type: 'Lead' | 'CompleteRegistration' | 'Schedule' | 'Purchase' | 'SaleCanceled';
  status: 'pending' | 'sent' | 'skipped' | 'blocked' | 'failed' | 'expired' | 'cancelled' | 'held';
  attempts: number;
  contact: { id: string; name: string } | null;
  send_after: string;
  sent_at: string | null;
  last_error: string | null;
  created_at: string;
  can_retry: boolean;
  /** A dónde va (ADR-90): el pixel del departamento o la mensajería del número. */
  target?: 'pixel' | 'messaging';
  department?: { id: string; name: string } | null;
  branch?: { id: string; name: string } | null;
  connection?: { id: string; name: string } | null;
  /** Con qué se hizo el último intento y qué contestó Meta. `null`: no se intentó, o salió antes de guardar estos datos. */
  delivery?: { dataset_id: string; test_code: string | null; events_received: number | null; trace_id: string | null } | null;
}
export interface MetaEventList { items: MetaEvent[]; next_cursor: string | null }
export interface SaveMetaInput { dataset_id: string; access_token?: string; waba_id?: string | null; messaging_dataset_id?: string | null; grace_minutes: number; test_event_code: string | null; enabled: boolean; lead_without_click?: boolean }
export type EventStatusFilter = '' | MetaEvent['status'];

export interface MetaBranch {
  id: string;
  name: string;
  is_default: boolean;
  status: 'active' | 'inactive';
  dataset_id: string | null;
  token_last4: string | null;
  test_event_code: string | null;
  last_error: string | null;
  last_check_at: string | null;
  last_event_at?: string | null;
  departments: number;
  events: { pending: number; attention: number };
}
export interface MetaConnection {
  id: string;
  name: string;
  provider: string;
  status: string;
  branch_id: string | null;
  waba_id: string | null;
  waba_editable: boolean;
  messaging_dataset_id: string | null;
  error: string | null;
  checked_at: string | null;
}
export interface MetaBranches {
  configured: boolean;
  available: boolean;
  branches: MetaBranch[];
  connections: MetaConnection[];
  departments: Array<{ id: string; name: string; branch_id: string | null }>;
}
export interface BranchTest { ok: boolean; checks: Array<{ label: string; ok: boolean; detail: string | null }> }
export interface CreateBranchInput { name: string; dataset_id: string; access_token: string; test_event_code: string | null }
export interface UpdateBranchInput { name?: string; dataset_id?: string; access_token?: string; test_event_code?: string | null; status?: 'active' | 'inactive' }
export interface ConnectionMessagingInput { branch_id: string | null; waba_id?: string; messaging_dataset_id?: string }

export function useMetaBranches() {
  return useQuery({ queryKey: ['meta-branches'], retry: false, queryFn: () => api<MetaBranches>('/meta/branches') });
}

export function useMetaSettings() {
  return useQuery({ queryKey: ['meta-settings'], retry: false, queryFn: () => api<MetaSettings>('/meta/settings') });
}

export function useMetaEvents(status: EventStatusFilter, limit: number) {
  return useQuery({
    queryKey: ['meta-events', status, limit],
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: () => api<MetaEventList>(`/meta/events?limit=${limit}${status ? `&status=${status}` : ''}`),
  });
}

function useDone() {
  const qc = useQueryClient();
  return () => Promise.all([qc.invalidateQueries({ queryKey: ['meta-settings'] }), qc.invalidateQueries({ queryKey: ['meta-events'] }), qc.invalidateQueries({ queryKey: ['meta-branches'] })]);
}

export function useSaveMeta() {
  const done = useDone();
  return useMutation({ mutationFn: (input: SaveMetaInput) => api<MetaSettings>('/meta/settings', { method: 'PUT', body: input }), onSettled: done });
}

export function useTestMeta() {
  const done = useDone();
  return useMutation({ mutationFn: () => api<{ ok: true; dataset_name: string | null; messaging_dataset_name: string | null }>('/meta/settings/test', { method: 'POST' }), onSettled: done });
}

/** «Crear o recuperar el dataset de mensajes» de la cuenta de WhatsApp Business: Meta lo da y el servidor lo guarda junto con la cuenta. */
export function useMessagingDataset() {
  const done = useDone();
  return useMutation({ mutationFn: (wabaId: string) => api<MetaSettings>('/meta/messaging-dataset', { method: 'POST', body: { waba_id: wabaId } }), onSettled: done });
}

/** Vuelve a poner en cola los eventos fallidos o bloqueados que Meta aún acepta; los de más de 7 días pasan a «vencido». */
export function useRetryAllMetaEvents() {
  const done = useDone();
  return useMutation({ mutationFn: () => api<{ requeued: number; expired: number }>('/meta/events/retry-all', { method: 'POST' }), onSettled: done });
}

export function useRetryMetaEvent() {
  const done = useDone();
  return useMutation({ mutationFn: (id: string) => api<MetaEvent>(`/meta/events/${id}/retry`, { method: 'POST' }), onSettled: done });
}

export function useCreateBranch() {
  const done = useDone();
  return useMutation({ mutationFn: (input: CreateBranchInput) => api<MetaBranches>('/meta/branches', { method: 'POST', body: input }), onSettled: done });
}

export function useUpdateBranch() {
  const done = useDone();
  return useMutation({ mutationFn: ({ id, input }: { id: string; input: UpdateBranchInput }) => api<MetaBranches>(`/meta/branches/${id}`, { method: 'PATCH', body: input }), onSettled: done });
}

export function useTestBranch() {
  const done = useDone();
  return useMutation({ mutationFn: (id: string) => api<BranchTest>(`/meta/branches/${id}/test`, { method: 'POST' }), onSettled: done });
}

export function useAssignDepartment() {
  const done = useDone();
  return useMutation({ mutationFn: ({ id, branchId }: { id: string; branchId: string | null }) => api<MetaBranches>(`/meta/departments/${id}/branch`, { method: 'PUT', body: { branch_id: branchId } }), onSettled: done });
}

export function useSetMessaging() {
  const done = useDone();
  return useMutation({ mutationFn: ({ id, input }: { id: string; input: ConnectionMessagingInput }) => api<MetaBranches>(`/meta/connections/${id}`, { method: 'PUT', body: input }), onSettled: done });
}

export function useClearMessaging() {
  const done = useDone();
  return useMutation({ mutationFn: (id: string) => api<MetaBranches>(`/meta/connections/${id}`, { method: 'DELETE' }), onSettled: done });
}

/** «Eventos a Meta sin salir»: ¿quiero recibir el aviso? Es de cada persona y solo lo tiene quien administra las integraciones (a los demás el servidor les responde 403). */
export function useMetaAlert(enabled: boolean) {
  return useQuery({ queryKey: ['meta-alert'], retry: false, enabled, queryFn: () => api<{ enabled: boolean }>('/meta/alert') });
}

export function useSetMetaAlert() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => api<{ enabled: boolean }>('/meta/alert', { method: 'PUT', body: { enabled: on } }),
    onSuccess: (r) => qc.setQueryData(['meta-alert'], r),
    // Al apagarlo se retira el que estuviera sin leer
    onSettled: () => qc.invalidateQueries({ queryKey: ['notifications'] }),
  });
}
