import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { MetaApp, MetaAppState } from '../../lib/types';

/** La app de Meta propia de la empresa (ADR-80; solo quien administra conexiones). */
export function useMetaApp() {
  // Al abrir el diálogo se vuelve a preguntar: la verificación ocurre en Meta, fuera de esta pantalla
  return useQuery({ queryKey: ['meta-app'], retry: false, refetchOnMount: 'always', queryFn: () => api<MetaAppState>('/channels/meta/app') });
}

export function useMetaAppActions() {
  const qc = useQueryClient();
  const done = (): Promise<unknown> => qc.invalidateQueries({ queryKey: ['meta-app'] });
  return {
    save: useMutation({ mutationFn: (b: { app_id: string; app_secret: string }) => api<MetaApp>('/channels/meta/app', { method: 'PUT', body: b }), onSettled: done }),
    regenerate: useMutation({ mutationFn: () => api<MetaApp>('/channels/meta/app/verify-token', { method: 'POST' }), onSettled: done }),
    remove: useMutation({ mutationFn: () => api<{ removed: true }>('/channels/meta/app', { method: 'DELETE' }), onSettled: done }),
  };
}
