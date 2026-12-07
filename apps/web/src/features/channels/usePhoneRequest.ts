import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

/** Ajustes de «pedir el teléfono» a quien escribe con un nombre de usuario de WhatsApp (ADR-81, 81.2). */
export interface PhoneRequestSettings {
  auto_enabled: boolean;
  /** El texto propio de la empresa; null = el de siempre. */
  body: string | null;
  default_body: string;
  /** El texto que de verdad se enviará. */
  text: string;
}

export function usePhoneRequest() {
  return useQuery({ queryKey: ['phone-request'], retry: false, refetchOnMount: 'always', queryFn: () => api<PhoneRequestSettings>('/channels/meta/phone-request') });
}

export function useSavePhoneRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { auto_enabled?: boolean; body?: string | null }) => api<PhoneRequestSettings>('/channels/meta/phone-request', { method: 'PUT', body: b }),
    onSuccess: (s) => qc.setQueryData(['phone-request'], s),
  });
}
