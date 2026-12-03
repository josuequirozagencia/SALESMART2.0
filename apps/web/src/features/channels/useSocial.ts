import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { SocialOverview, SocialPlatform } from '../../lib/types';

/** Cuentas de Facebook, Instagram y WhatsApp conectadas por Zernio (ADR-82; solo quien administra conexiones). */
export function useSocialAccounts() {
  // El regreso de la autorización vuelve a esta pantalla: se pregunta siempre al abrirla
  return useQuery({ queryKey: ['social-accounts'], retry: false, refetchOnMount: 'always', queryFn: () => api<SocialOverview>('/social/accounts') });
}

export interface SocialConnectInput {
  platform: SocialPlatform;
  whatsapp_onboarding?: 'coexistence' | 'api';
  account_id?: string;
}

export function useSocialActions() {
  const qc = useQueryClient();
  const done = (): Promise<unknown> => qc.invalidateQueries({ queryKey: ['social-accounts'] });
  return {
    connect: useMutation({ mutationFn: (b: SocialConnectInput) => api<{ url: string }>('/social/connect', { method: 'POST', body: b }) }),
    refresh: useMutation({ mutationFn: () => api<SocialOverview>('/social/refresh', { method: 'POST' }), onSettled: done }),
    disconnect: useMutation({ mutationFn: (id: string) => api<SocialOverview>(`/social/accounts/${id}`, { method: 'DELETE' }), onSettled: done }),
  };
}
