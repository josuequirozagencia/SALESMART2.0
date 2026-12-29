import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

/** Cobro del plan de la empresa activa (ADR-103). `due_since` null = al día. */
export interface PaymentStatus {
  due_since: string | null;
  pause_at: string | null;
  paused: boolean;
  /** `cancelled` = se canceló el plan y terminó lo pagado. Sin el dato (servidor anterior) se trata como un cobro fallido. */
  reason?: 'failed' | 'cancelled' | null;
  can_pay: boolean;
}

const NONE: PaymentStatus = { due_since: null, pause_at: null, paused: false, can_pay: false };

/**
 * Estado del cobro del plan. Con un cobro pendiente se vuelve a preguntar seguido, para que la pausa aparezca al vencer los 3 días y se quite en cuanto se confirma el pago. Si la consulta
 * falla, se sigue como si estuviera al día: el servidor es quien pausa.
 */
export function usePaymentStatus(enabled: boolean) {
  return useQuery({
    queryKey: ['payment-status'],
    enabled,
    staleTime: 60_000,
    refetchInterval: (q) => (q.state.data?.paused ? 10_000 : q.state.data?.due_since ? 5 * 60_000 : false),
    queryFn: async (): Promise<PaymentStatus> => {
      try {
        return await api<PaymentStatus>('/organization/payment-status');
      } catch {
        return NONE;
      }
    },
  });
}

/** «lunes, 29 de diciembre, 10:30» en la hora de este navegador. */
export const pauseDate = (iso: string): string => new Date(iso).toLocaleString('es', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
