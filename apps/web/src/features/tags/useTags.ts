import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { ContactTag, TagList } from '../../lib/types';

/** Etiquetas de la empresa (las del sistema y las personalizadas) y si la persona puede administrarlas. */
export function useTags() {
  return useQuery({ queryKey: ['tags'], staleTime: 30_000, queryFn: () => api<TagList>('/tags') });
}

/** Las etiquetas del sistema que una persona coloca a mano; las demás solo las pone el sistema. */
export type MarkKey = 'lead' | 'registration';
export const isMarkable = (t: ContactTag): boolean => t.system_key === 'lead' || t.system_key === 'registration';
export const MARK_LABEL: Record<MarkKey, string> = { lead: 'Lead', registration: 'Registro completado' };

export interface LeadMarkResult { lead: boolean; event: 'queued' | 'skipped' | 'none' }

/** El texto que se le dice a la persona tras colocar o quitar «Lead»: si salió a Meta, o por qué no. */
const leadNotice = (r: LeadMarkResult): string => {
  if (!r.lead) return 'Lead quitado.';
  if (r.event === 'queued') return 'Lead marcado: se avisa a Meta (una sola vez por contacto).';
  if (r.event === 'skipped') return 'Lead marcado. No llegó por un anuncio de Meta, así que no se envía el evento.';
  return 'Lead marcado.';
};

export interface RegistrationMarkResult { registration: boolean; event: LeadMarkResult['event'] }
const registrationNotice = (r: RegistrationMarkResult): string => {
  if (!r.registration) return 'Registro completado quitado.';
  if (r.event === 'queued') return 'Registro completado marcado: se avisa a Meta (una sola vez por contacto).';
  if (r.event === 'skipped') return 'Registro completado marcado. No llenó un formulario, así que no se envía el evento.';
  return 'Registro completado marcado.';
};

/**
 * Coloca o quita una de las etiquetas del sistema que se manejan a mano («Lead» y «Registro completado», ADR-107). Al colocarla sale su evento a Meta una vez por contacto. Refresca la conversación, el contacto y los listados.
 */
export function useSetMark(contactId: string, key: MarkKey) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (on: boolean): Promise<{ on: boolean; notice: string }> => {
      const method = on ? 'PUT' : 'DELETE';
      if (key === 'lead') { const r = await api<LeadMarkResult>(`/contacts/${contactId}/lead`, { method }); return { on: r.lead, notice: leadNotice(r) }; }
      const r = await api<RegistrationMarkResult>(`/contacts/${contactId}/registration`, { method });
      return { on: r.registration, notice: registrationNotice(r) };
    },
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ['contact-journey', contactId] }), qc.invalidateQueries({ queryKey: ['conversation'] }), qc.invalidateQueries({ queryKey: ['conversations'] }), qc.invalidateQueries({ queryKey: ['contacts'] }), qc.invalidateQueries({ queryKey: ['contact', contactId] })]),
  });
}

function useDone() {
  const qc = useQueryClient();
  // Renombrar o borrar una etiqueta cambia lo que muestran los contactos
  return () => Promise.all([qc.invalidateQueries({ queryKey: ['tags'] }), qc.invalidateQueries({ queryKey: ['contacts'] })]);
}

export function useCreateTag() {
  const done = useDone();
  return useMutation({ mutationFn: (input: { name: string; color: string }) => api<ContactTag>('/tags', { method: 'POST', body: input }), onSettled: done });
}

export function useUpdateTag() {
  const done = useDone();
  return useMutation({ mutationFn: ({ id, input }: { id: string; input: { name?: string; color?: string } }) => api<ContactTag>(`/tags/${id}`, { method: 'PATCH', body: input }), onSettled: done });
}

export function useDeleteTag() {
  const done = useDone();
  return useMutation({ mutationFn: (id: string) => api<{ id: string; deleted: true }>(`/tags/${id}`, { method: 'DELETE' }), onSettled: done });
}
