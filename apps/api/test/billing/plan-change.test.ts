// ADR-103 — Reglas puras de subir y bajar de plan: cuánto se descuenta y desde cuándo se puede pagar.
import { describe, expect, it } from 'vitest';
import { planChange, type PaidPlan } from '../../src/modules/billing';

const now = new Date('2027-01-16T00:00:00Z');
const paid = (o: Partial<PaidPlan> = {}): PaidPlan => ({ planId: 'business', status: 'active', price: '50.00', currency: 'USD', period: 'monthly', periodEnd: new Date('2027-02-01T00:00:00Z'), ...o });
const plan = (id: string, price: string, o: { currency?: string; billing_period?: 'monthly' | 'yearly' } = {}) => ({ id, price_amount: price, currency: 'USD', billing_period: 'monthly' as const, ...o });

describe('planChange', () => {
  it('sin nada pagado y vigente es una compra normal', () => {
    for (const p of [null, paid({ status: 'past_due' }), paid({ status: 'expired' }), paid({ periodEnd: now })]) expect(planChange(p, plan('pro', '100'), now)).toEqual({ kind: 'new' });
  });

  it('subir descuenta los días sin usar (16 de 31)', () => {
    expect(planChange(paid(), plan('pro', '100'), now)).toEqual({ kind: 'pay', credit: '25.80', dueToday: '74.20' });
    // también con el cobro automático ya detenido
    expect(planChange(paid({ status: 'cancelled' }), plan('pro', '100'), now)).toEqual({ kind: 'pay', credit: '25.80', dueToday: '74.20' });
  });

  it('el primer cobro nunca queda por debajo de 0,99', () => {
    expect(planChange(paid({ price: '500', period: 'yearly', periodEnd: new Date('2028-01-15T00:00:00Z') }), plan('pro', '45'), now)).toEqual({ kind: 'pay', credit: '44.01', dueToday: '0.99' });
  });

  it('pasar de mes a año es subir; el mismo plan activo es el actual; otra moneda no se puede comparar', () => {
    expect(planChange(paid(), plan('business-anual', '400', { billing_period: 'yearly' }), now).kind).toBe('pay');
    expect(planChange(paid(), plan('business', '50'), now)).toEqual({ kind: 'current' });
    expect(planChange(paid(), plan('pro', '100', { currency: 'EUR' }), now)).toEqual({ kind: 'unsupported' });
  });

  it('un plan menor espera; se puede pagar los últimos 3 días, con su descuento', () => {
    const at = new Date('2027-02-01T00:00:00Z');
    const payFrom = new Date('2027-01-29T00:00:00Z');
    expect(planChange(paid(), plan('basic', '20'), now)).toEqual({ kind: 'later', at, payFrom });
    expect(planChange(paid({ status: 'cancelled' }), plan('business', '50'), now)).toEqual({ kind: 'later', at, payFrom });
    expect(planChange(paid({ status: 'cancelled' }), plan('basic', '20'), payFrom)).toEqual({ kind: 'pay', credit: '4.83', dueToday: '15.17' });
  });

  it('un periodo que termina un 31 no se cuenta de más', () => {
    const p = paid({ periodEnd: new Date('2027-03-31T00:00:00Z') });
    expect(planChange(p, plan('pro', '100'), new Date('2027-02-28T00:00:00Z'))).toMatchObject({ credit: '50.00' });
  });
});
