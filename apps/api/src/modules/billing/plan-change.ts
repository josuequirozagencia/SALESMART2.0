import type { PlanForSale } from '../organizations';

/** Kunfu Pay exige que el primer cobro con descuento quede en al menos 0,99. */
export const MIN_CHARGE_CENTS = 99;
/** Un plan menor (o el mismo, ya cancelado) se puede pagar desde 3 días antes de que termine lo pagado; antes se perderían días del plan actual. */
export const EARLY_PAY_DAYS = 3;
const DAY_MS = 86_400_000;

/** Lo que la empresa tiene pagado ahora. `price` es el precio de lista del periodo (sin descuentos). */
export interface PaidPlan {
  planId: string;
  status: 'active' | 'past_due' | 'cancelled' | 'expired';
  price: string;
  currency: string;
  period: 'monthly' | 'yearly';
  periodEnd: Date;
}

export type PlanChange =
  /** No hay nada pagado y vigente: compra normal. */
  | { kind: 'new' }
  /** Es el plan que ya paga. */
  | { kind: 'current' }
  /** Se puede pagar ahora: `credit` es el valor de los días sin usar que se descuenta del primer cobro. */
  | { kind: 'pay'; credit: string; dueToday: string }
  /** Se paga después: conserva el plan actual hasta `at` y se puede pagar desde `payFrom`. */
  | { kind: 'later'; at: Date; payFrom: Date }
  /** Otra moneda: no se puede comparar ni descontar. */
  | { kind: 'unsupported' };

const cents = (v: string): number => Math.round(Number(v) * 100);
const money = (c: number): string => (c / 100).toFixed(2);
const perYear = (price: string, period: 'monthly' | 'yearly'): number => cents(price) * (period === 'monthly' ? 12 : 1);

/** Cuándo empezó el periodo pagado que termina en `end` (el último día del mes no se pasa al mes siguiente). */
function periodStart(end: Date, period: 'monthly' | 'yearly'): Date {
  const d = new Date(end);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - (period === 'monthly' ? 1 : 12));
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}

/** El valor de los días sin usar del plan pagado, en centavos (hacia abajo). */
function unusedCents(paid: PaidPlan, now: Date): number {
  const start = periodStart(paid.periodEnd, paid.period).getTime();
  const end = paid.periodEnd.getTime();
  const left = Math.min(1, Math.max(0, (end - now.getTime()) / (end - start)));
  return Math.floor(cents(paid.price) * left);
}

/**
 * Qué pasa si la empresa elige `target` (ADR-103). Kunfu Pay no cambia una suscripción de plan ni la cancela al final del periodo: subir es pagar OTRA suscripción, con lo no usado como descuento
 * del primer cobro, y cancelar la anterior; bajar es detener el cobro actual y pagar el plan menor cuando termine lo pagado.
 * «Subir» = cuesta más al año, o pasar de pagar por mes a pagar por año.
 */
export function planChange(paid: PaidPlan | null, target: Pick<PlanForSale, 'id' | 'price_amount' | 'currency' | 'billing_period'>, now: Date): PlanChange {
  if (!paid || (paid.status !== 'active' && paid.status !== 'cancelled') || paid.periodEnd <= now) return { kind: 'new' };
  if (paid.planId === target.id && paid.status === 'active') return { kind: 'current' };
  if (paid.currency !== target.currency) return { kind: 'unsupported' };
  const toYearly = paid.period === 'monthly' && target.billing_period === 'yearly';
  const up = paid.planId !== target.id && (toYearly || perYear(target.price_amount, target.billing_period) > perYear(paid.price, paid.period));
  const payFrom = new Date(paid.periodEnd.getTime() - EARLY_PAY_DAYS * DAY_MS);
  if (!up && now < payFrom) return { kind: 'later', at: paid.periodEnd, payFrom };
  const price = cents(target.price_amount);
  const credit = Math.max(0, Math.min(unusedCents(paid, now), price - MIN_CHARGE_CENTS));
  return { kind: 'pay', credit: money(credit), dueToday: money(price - credit) };
}
