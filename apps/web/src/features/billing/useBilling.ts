import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { newKey } from '../../lib/idempotency';

export type BillingPeriod = 'monthly' | 'yearly';
export interface PlanForSale {
  id: string;
  name: string;
  description: string | null;
  price_amount: string;
  currency: string;
  billing_period: BillingPeriod;
  max_users: number | null;
  max_connections: number | null;
  max_queues: number | null;
}
export interface CreditPack {
  id: string;
  name: string;
  credits: number;
  price_amount: string;
  currency: string;
}
export type OrderStatus = 'pending' | 'paid' | 'failed' | 'expired';
export interface Order {
  id: string;
  kind: 'plan' | 'credits';
  item_name: string;
  credits: number | null;
  billing_period: BillingPeriod | null;
  amount: string;
  currency: string;
  status: OrderStatus;
  checkout_url: string | null;
  failure_reason: string | null;
  created_at: string;
  paid_at: string | null;
}
export interface BillingOverview {
  payments_available: boolean;
  plan: { id: string; name: string } | null;
  usage: Record<'users' | 'connections' | 'queues', { used: number; max: number | null }>;
  subscription: { plan_id: string; status: 'active' | 'past_due' | 'cancelled' | 'expired'; current_period_end: string; plan_applied: boolean } | null;
  plans: PlanForSale[];
  credit_packs: CreditPack[];
  orders: Order[];
}
export type CheckoutItem = { item: 'plan'; plan_id: string } | { item: 'credits'; credit_pack_id: string };

export const PERIOD_LABEL: Record<BillingPeriod, string> = { monthly: 'al mes', yearly: 'al año' };
export const STATUS_LABEL: Record<OrderStatus, string> = { pending: 'Esperando el pago', paid: 'Pagada', failed: 'No se pagó', expired: 'Venció' };

export const money = (amount: string, currency: string): string => {
  try {
    return new Intl.NumberFormat('es-EC', { style: 'currency', currency }).format(Number(amount));
  } catch {
    return `${amount} ${currency}`;
  }
};

export function useBilling() {
  return useQuery({ queryKey: ['billing'], staleTime: 15_000, retry: false, queryFn: () => api<BillingOverview>('/billing') });
}

/** Abre la página de pago de la pasarela. Una llave por clic: el servidor devuelve la misma orden si el mismo clic se reintenta. */
export function useCheckout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ item, key }: { item: CheckoutItem; key?: string }) => api<{ order: Order; replayed: boolean }>('/billing/checkout', { method: 'POST', body: item, headers: { 'Idempotency-Key': key ?? newKey() } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['billing'] }),
  });
}

/** Lleva a la página de pago (en la misma pestaña: al terminar, la pasarela vuelve a «Plan y pagos»). */
export function goToCheckout(url: string): void {
  if (/^https:\/\//i.test(url)) window.location.assign(url);
}
