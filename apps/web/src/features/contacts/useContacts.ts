import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { Consent, Contact, ContactAccess, ContactList, CustomValue, OwnerOption } from '../../lib/types';
import { NO_DATE, dateParams, isActiveDate, type DateFilter } from './contactDates';

export type SortKey = 'recent' | 'oldest' | 'updated' | 'updated_oldest' | 'az' | 'za';
export type FollowUpFilter = '' | 'any' | 'active' | 'paused' | 'finished_no_reply' | 'replied' | 'cancelled';
export const FOLLOW_UP_FILTER_LABEL: Record<Exclude<FollowUpFilter, ''>, string> = { any: 'En curso o en pausa', active: 'En curso', paused: 'En pausa', finished_no_reply: 'Terminó sin respuesta', replied: 'Respondió', cancelled: 'Cancelado' };
export interface ContactFilters {
  q: string;
  /** '' = todos · 'me' = míos · 'none' = sin asignar · otro = id de la persona (solo quien ve todos los contactos). */
  owner: string;
  consent: '' | Consent;
  /** Id de la empresa por la que se filtra ('' = todas) y su nombre (solo para mostrar la etiqueta; no se envía). */
  company: string;
  companyName: string;
  /** Seguimiento con IA (ADR-87): '' = todos · 'any' = en curso o en pausa · o un estado de la cadena vigente de una conversación abierta. */
  followUp: FollowUpFilter;
  /** Prospecto calificado (ADR-102): '' = todos · 'yes' · 'no'; `qualifiedAt` es cuándo se calificó (implica «yes»). */
  qualified: '' | 'yes' | 'no';
  qualifiedAt: DateFilter;
  /** Ids de etiquetas: el contacto debe tener TODAS. */
  tags: string[];
  /** Filtros de campos personalizados, `variable:operador[:valor]`. */
  cf: string[];
  /** Fecha de creación y de última actualización de la ficha (días de la zona de la empresa; ver `contactDates`). */
  created: DateFilter;
  updated: DateFilter;
  sort: SortKey;
}
export const NO_CONTACT_FILTERS: ContactFilters = { q: '', owner: '', consent: '', company: '', companyName: '', followUp: '', qualified: '', qualifiedAt: NO_DATE, tags: [], cf: [], created: NO_DATE, updated: NO_DATE, sort: 'recent' };
export const SORT_LABEL: Record<SortKey, string> = { recent: 'Más recientes', oldest: 'Más antiguos', updated: 'Actualizados hace poco', updated_oldest: 'Actualizados hace más tiempo', az: 'Nombre (A–Z)', za: 'Nombre (Z–A)' };
export const SORT_PARAMS: Record<SortKey, { sort: 'created_at' | 'updated_at' | 'name'; order: 'asc' | 'desc' }> = {
  recent: { sort: 'created_at', order: 'desc' },
  oldest: { sort: 'created_at', order: 'asc' },
  updated: { sort: 'updated_at', order: 'desc' },
  updated_oldest: { sort: 'updated_at', order: 'asc' },
  az: { sort: 'name', order: 'asc' },
  za: { sort: 'name', order: 'desc' },
};
const PAGE = 25;

/** ¿Hay algún filtro puesto? (el orden no cuenta). */
export const hasFilters = (f: ContactFilters): boolean => f.q.trim() !== '' || f.owner !== '' || f.consent !== '' || f.company !== '' || f.followUp !== '' || f.qualified !== '' || isActiveDate(f.qualifiedAt) || f.tags.length > 0 || f.cf.length > 0 || isActiveDate(f.created) || isActiveDate(f.updated);

export function contactsQuery(f: ContactFilters, cursor?: string, list?: string): string {
  const p = new URLSearchParams();
  if (f.q.trim()) p.set('q', f.q.trim());
  if (f.owner) p.set('owner', f.owner);
  if (f.consent) p.set('consent', f.consent);
  if (f.company) p.set('company', f.company);
  if (f.followUp) p.set('follow_up', f.followUp);
  if (f.qualified) p.set('qualified', f.qualified);
  for (const [k, v] of dateParams('qualified', f.qualifiedAt)) p.set(k, v);
  for (const t of f.tags) p.append('tag', t);
  for (const c of f.cf) p.append('cf', c);
  for (const [k, v] of [...dateParams('created', f.created), ...dateParams('updated', f.updated)]) p.set(k, v);
  if (list) p.set('list', list);
  const s = SORT_PARAMS[f.sort];
  p.set('sort', s.sort);
  p.set('order', s.order);
  p.set('limit', String(PAGE));
  if (cursor) p.set('cursor', cursor);
  return p.toString();
}

/** Contactos de la organización activa. El servidor decide cuáles ve la persona (los suyos, o todos con `contacts.view_all`). */
export function useContacts(f: ContactFilters, list?: string) {
  return useInfiniteQuery({
    queryKey: ['contacts', 'list', f, list ?? null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<ContactList>(`/contacts?${contactsQuery(f, pageParam, list)}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  });
}

/** Qué puede hacer la persona con los contactos, para abrir la ficha desde fuera de la lista. */
export function useContactAccess() {
  return useQuery({ queryKey: ['contact-access'], staleTime: 60_000, retry: false, queryFn: async (): Promise<ContactAccess> => (await api<ContactList>('/contacts?limit=1')).access });
}

/** Personas a las que se puede asignar un contacto. Sin permiso el servidor responde 403: la lista queda vacía. */
export function useOwners(enabled: boolean) {
  return useQuery({
    queryKey: ['contacts', 'owners'],
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<OwnerOption[]> => {
      try {
        return (await api<{ items: OwnerOption[] }>('/contacts/owners')).items;
      } catch {
        return [];
      }
    },
  });
}

export interface ContactInput {
  name: string;
  email: string | null;
  phones: string[];
  consent: Consent;
  /** Solo se envía si la persona puede asignar (si no, el servidor lo asigna a quien lo crea). */
  owner_id?: string | null;
  /** Campos personalizados (ADR-44): solo las variables que cambian; `null` vacía el valor. */
  custom_fields?: Record<string, CustomValue | null>;
  /** Etiquetas PERSONALIZADAS (ADR-46): reemplaza el conjunto; las del sistema no se tocan. */
  tag_ids?: string[];
}

export function useCreateContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ContactInput) => api<Contact>('/contacts', { method: 'POST', body: input }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['contacts'] }),
  });
}

export function useUpdateContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<ContactInput> }) => api<Contact>(`/contacts/${id}`, { method: 'PATCH', body: input }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['contacts'] }),
  });
}

/** Borrado lógico de varios contactos en una sola operación (hasta 200). Devuelve cuáles se borraron y cuáles se omitieron (no se ven o ya no existían). */
export function useBulkDeleteContacts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api<{ deleted: string[]; skipped: string[] }>('/contacts/bulk-delete', { method: 'POST', body: { ids } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['contacts'] }),
  });
}

export function useDeleteContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ id: string; deleted: true }>(`/contacts/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['contacts'] }),
  });
}
