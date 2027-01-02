import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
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
  /** Qué pasa si se elige este plan: pagarlo ahora (con el descuento de lo no usado) o elegirlo para cuando termine lo pagado. */
  change: { kind: 'new' | 'current' | 'pay' | 'later' | 'unsupported'; credit: string | null; due_today: string | null; at: string | null; pay_from: string | null };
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
  discount: string;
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
  subscription: {
    plan_id: string;
    status: 'active' | 'past_due' | 'cancelled' | 'expired';
    current_period_end: string;
    plan_applied: boolean;
    next_plan_id: string | null;
    /** Lo que se cobra en cada renovación. */
    price?: string | null;
    currency?: string | null;
    billing_period?: BillingPeriod | null;
  } | null;
  /** Lo pagado en créditos este mes, por moneda. */
  credits_paid_month?: { currency: string; amount: string; credits: number }[];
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
    // Al ir a la página de pago no se vuelve a pedir nada: la petición se cortaría al salir y Safari mostraría un «no pudimos conectar» que no es cierto
    onSettled: (r) => (r?.order.checkout_url ? undefined : qc.invalidateQueries({ queryKey: ['billing'] })),
  });
}

/** Elige el plan que sigue cuando termine lo pagado (bajar de plan). */
export function useNextPlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (planId: string) => api<BillingOverview>('/billing/next-plan', { method: 'PUT', body: { plan_id: planId } }),
    onSuccess: (d) => qc.setQueryData(['billing'], d),
  });
}

/** Al volver con «Atrás» o cerrar la página de pago, el navegador puede devolver esta pantalla tal como quedó: se ponen al día la compra y los botones. */
export function useReturnFromCheckout(reset: (busy: null) => void) {
  const qc = useQueryClient();
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      reset(null);
      void qc.invalidateQueries({ queryKey: ['billing'] });
    };
    const shown = (e: PageTransitionEvent) => e.persisted && back();
    document.addEventListener('visibilitychange', back);
    window.addEventListener('pageshow', shown);
    return () => {
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('pageshow', shown);
    };
  }, [qc, reset]);
}

/** Lleva a la página de pago (en la misma pestaña: al terminar, la pasarela vuelve a «Plan y pagos»). */
export function goToCheckout(url: string): void {
  if (/^https:\/\//i.test(url)) window.location.assign(url);
}
