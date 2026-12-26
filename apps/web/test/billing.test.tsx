import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BillingOverview } from '../src/features/billing/useBilling';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, trial } from './helpers';

const assign = vi.fn();
const original = window.location;
beforeEach(() => {
  vi.unstubAllGlobals();
  resetWorld();
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign } });
});
afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: original }));

const overview = (over: Partial<BillingOverview> = {}): BillingOverview => ({
  payments_available: true,
  plan: null,
  subscription: null,
  plans: [{ id: 'pro', name: 'Pro', description: 'Para equipos', price_amount: '29.90', currency: 'USD', billing_period: 'monthly', max_users: 10, max_connections: null, max_queues: null }],
  credit_packs: [{ id: 'k500', name: '500 créditos', credits: 500, price_amount: '10.00', currency: 'USD' }],
  orders: [],
  ...over,
});

describe('Configuración › Plan y pagos (ADR-102)', () => {
  it('lista planes y paquetes; «Pagar» abre la página de la pasarela con una llave de idempotencia', async () => {
    const api = mockApi({
      ...authed(ME_ADMIN),
      'GET /billing': () => ({ body: overview() }),
      'POST /billing/checkout': () => ({ status: 201, body: { replayed: false, order: { id: 'o1', kind: 'plan', item_name: 'Pro', credits: null, billing_period: 'monthly', amount: '29.90', currency: 'USD', status: 'pending', checkout_url: 'https://pagos.example.invalid/checkout/x', failure_reason: null, created_at: new Date().toISOString(), paid_at: null } } }),
    });
    renderApp('/settings/billing');
    const u = userEvent.setup();
    const plans = await screen.findByRole('list', { name: 'Planes' });
    expect(within(plans).getByText(/29,90/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Plan y pagos' })).getByText('Prueba gratuita')).toBeInTheDocument();
    await u.click(within(plans).getByRole('button', { name: 'Pagar Pro' }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('https://pagos.example.invalid/checkout/x'));
    expect(api.last('POST /billing/checkout')?.body).toEqual({ item: 'plan', plan_id: 'pro' });
    expect(api.last('POST /billing/checkout')?.headers['idempotency-key']).toMatch(/^web-/);
    expect(within(screen.getByRole('list', { name: 'Paquetes de créditos' })).getByRole('button', { name: 'Comprar' })).toBeEnabled();
  });

  it('sin pasarela los botones están apagados y lo explica; un error del servidor se muestra', async () => {
    mockApi({ ...authed(ME_ADMIN), 'GET /billing': () => ({ body: overview({ payments_available: false }) }) });
    renderApp('/settings/billing');
    const plans = await screen.findByRole('list', { name: 'Planes' });
    expect(within(plans).getByRole('button', { name: 'Pagar Pro' })).toBeDisabled();
    expect(screen.getByText(/El pago en línea aún no está disponible/)).toBeInTheDocument();
  });

  it('al volver de la pasarela avisa; la compra pendiente ofrece terminar el pago; el plan actual lo dice', async () => {
    const pending = { id: 'o2', kind: 'credits' as const, item_name: '500 créditos', credits: 500, billing_period: null, amount: '10.00', currency: 'USD', status: 'pending' as const, checkout_url: 'https://pagos.example.invalid/checkout/y', failure_reason: null, created_at: new Date().toISOString(), paid_at: null };
    mockApi({ ...authed(ME_ADMIN), 'GET /billing': () => ({ body: overview({ plan: { id: 'pro', name: 'Pro' }, subscription: { plan_id: 'pro', status: 'active', current_period_end: '2027-01-26T10:00:00Z', plan_applied: true }, orders: [pending] }) }) });
    renderApp('/settings/billing?pago=listo');
    expect(await screen.findByText(/Recibimos tu pago/)).toBeInTheDocument();
    expect(await screen.findByText('Es tu plan actual')).toBeInTheDocument();
    expect(screen.getByText(/Pagado hasta el/)).toBeInTheDocument();
    const orders = screen.getByRole('list', { name: 'Compras recientes' });
    expect(within(orders).getByText('Esperando el pago')).toBeInTheDocument();
    await userEvent.setup().click(within(orders).getByRole('button', { name: 'Terminar el pago' }));
    expect(assign).toHaveBeenCalledWith('https://pagos.example.invalid/checkout/y');
  });

  it('una suscripción con el cobro fallido o cancelada lo explica, con la fecha hasta la que está pagada', async () => {
    const sub = (status: 'past_due' | 'cancelled') => ({ plan: { id: 'pro', name: 'Pro' }, subscription: { plan_id: 'pro', status, current_period_end: '2027-01-26T10:00:00Z', plan_applied: true } });
    mockApi({ ...authed(ME_ADMIN), 'GET /billing': () => ({ body: overview(sub('past_due')) }) });
    const { unmount } = renderApp('/settings/billing');
    expect(await screen.findByText(/El último cobro no se pudo hacer/)).toBeInTheDocument();
    expect(screen.queryByText(/^Pagado hasta el/)).not.toBeInTheDocument();
    unmount();
    mockApi({ ...authed(ME_ADMIN), 'GET /billing': () => ({ body: overview(sub('cancelled')) }) });
    renderApp('/settings/billing');
    expect(await screen.findByText(/Cancelaste el cobro automático/)).toBeInTheDocument();
  });

  it('si la pasarela no crea el cobro, muestra el motivo del servidor', async () => {
    mockApi({ ...authed(ME_ADMIN), 'GET /billing': () => ({ body: overview() }), 'POST /billing/checkout': () => err(502, 'PAYMENT_PROVIDER_ERROR', 'La pasarela de pago no respondió. Intenta de nuevo en unos minutos') });
    renderApp('/settings/billing');
    await userEvent.setup().click(within(await screen.findByRole('list', { name: 'Paquetes de créditos' })).getByRole('button', { name: 'Comprar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('La pasarela de pago no respondió');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('Prueba vencida: elegir un plan (ADR-102)', () => {
  it('«Elegir un plan» abre los planes y permite pagar aunque la cuenta esté en pausa', async () => {
    mockApi({ ...authed(ME_ADMIN, trial({ status: 'expired', ends_at: new Date(Date.now() - 86_400_000).toISOString() })), 'GET /billing': () => ({ body: overview() }) });
    renderApp('/');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Elegir un plan' }));
    const dlg = await screen.findByRole('dialog', { name: 'Elige tu plan' });
    expect(within(dlg).getByRole('button', { name: 'Pagar Pro' })).toBeEnabled();
  });
});
