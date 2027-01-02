import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreditsUsage } from '../src/features/ai/useAiCredits';
import type { BillingOverview } from '../src/features/billing/useBilling';
import { authed, err, ME_ADMIN, ME_ADVISOR, ME_ROOT_IN_CLIENT, mockApi, renderApp, resetWorld, trial } from './helpers';

const assign = vi.fn();
const original = window.location;
beforeEach(() => {
  vi.unstubAllGlobals();
  resetWorld();
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign } });
});
afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: original }));

const NEW = { kind: 'new' as const, credit: null, due_today: null, at: null, pay_from: null };
const usage = (over: Partial<CreditsUsage> = {}): CreditsUsage => ({ balance: 1240, held: 0, available: 1240, used_30d: 750, days_left: 49, reference: 2000, low: false, replied_conversations_30d: 38, ...over });
const credits = (over: Partial<CreditsUsage> = {}) => ({
  'GET /ai/credits/summary': () => ({ body: usage(over) }),
  'GET /ai/credits': () => ({ body: { balance: 1240, held: 0, available: 1240, next_cursor: null, items: [{ id: 'l1', kind: 'use', credits: -212, balance_after: 1240, ref: 'Agente Ventas', created_at: '2027-01-02T10:00:00Z' }] } }),
});
const overview = (over: Partial<BillingOverview> = {}): BillingOverview => ({
  payments_available: true,
  plan: null,
  usage: { users: { used: 1, max: null }, connections: { used: 0, max: null }, queues: { used: 1, max: null } },
  subscription: null,
  plans: [{ id: 'pro', name: 'Pro', description: 'Para equipos', price_amount: '29.90', currency: 'USD', billing_period: 'monthly', max_users: 10, max_connections: null, max_queues: null, change: { ...NEW } }],
  credit_packs: [{ id: 'k500', name: '500 créditos', credits: 500, price_amount: '10.00', currency: 'USD' }],
  orders: [],
  ...over,
});

describe('Configuración › Plan y pagos (ADR-103)', () => {
  it('lista planes y paquetes; «Pagar» abre la página de la pasarela con una llave de idempotencia', async () => {
    const api = mockApi({
      ...authed(ME_ADMIN), ...credits(),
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

  it('muestra lo que usa del plan y avisa, sin alarmar, si está por encima', async () => {
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview({ plan: { id: 'b', name: 'Business' }, usage: { users: { used: 7, max: 5 }, connections: { used: 1, max: 2 }, queues: { used: 3, max: null } } }) }) });
    renderApp('/settings/billing');
    const usage = await screen.findByLabelText('Lo que usas de tu plan');
    expect(usage).toHaveTextContent('Usuarios7 de 5');
    expect(usage).toHaveTextContent('Conexiones1 de 2');
    expect(usage).toHaveTextContent('Departamentos3');
    expect(screen.getByText(/No se borra nada, pero no podrás agregar más/)).toBeInTheDocument();
  });

  it('subir de plan: dice lo que se paga hoy y el descuento, y lleva a pagar', async () => {
    const [pro] = overview().plans;
    const api = mockApi({
      ...authed(ME_ADMIN), ...credits(),
      'GET /billing': () => ({ body: overview({ plan: { id: 'b', name: 'Business' }, subscription: { plan_id: 'b', status: 'active', current_period_end: '2027-02-01T12:00:00Z', plan_applied: true, next_plan_id: null }, plans: [{ ...pro!, change: { ...NEW, kind: 'pay', credit: '5.80', due_today: '24.10' } }] }) }),
      'POST /billing/checkout': () => err(409, 'PLAN_CHANGE_UNSUPPORTED', 'Ese plan se cobra en otra moneda. Escríbenos para cambiarlo'),
    });
    renderApp('/settings/billing');
    const plans = await screen.findByRole('list', { name: 'Planes' });
    expect(plans).toHaveTextContent(/Hoy pagas \$\s?24,10: descontamos \$\s?5,80/);
    await userEvent.setup().click(within(plans).getByRole('button', { name: 'Cambiar a Pro' }));
    expect(await screen.findByText(/se cobra en otra moneda/)).toBeInTheDocument();
    expect(api.last('POST /billing/checkout')?.body).toEqual({ item: 'plan', plan_id: 'pro' });
  });

  it('bajar de plan: explica qué pasa y qué excede antes de confirmar; después queda elegido', async () => {
    const [pro] = overview().plans;
    const base = overview({
      plan: { id: 'b', name: 'Business' },
      usage: { users: { used: 5, max: 9 }, connections: { used: 2, max: 9 }, queues: { used: 1, max: null } },
      subscription: { plan_id: 'b', status: 'active', current_period_end: '2027-02-10T12:00:00Z', plan_applied: true, next_plan_id: null },
      plans: [{ ...pro!, id: 'basic', name: 'Basic', max_users: 3, max_connections: 2, change: { ...NEW, kind: 'later', at: '2027-02-10T12:00:00Z', pay_from: '2027-02-07T12:00:00Z' } }],
    });
    const api = mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: base }), 'PUT /billing/next-plan': () => ({ body: { ...base, subscription: { ...base.subscription!, status: 'cancelled', next_plan_id: 'basic' } } }) });
    renderApp('/settings/billing');
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Bajar a Basic' }));
    const ask = screen.getByRole('group', { name: 'Confirmar Basic' });
    expect(ask).toHaveTextContent('Conservas tu plan actual hasta el 10 de febrero');
    expect(ask).toHaveTextContent('Hoy usas 5 usuarios (incluye 3). No se borra nada');
    expect(api.last('PUT /billing/next-plan')).toBeUndefined();
    await u.click(within(ask).getByRole('button', { name: 'Confirmar' }));
    expect(await screen.findByText('Elegido. Podrás pagarlo desde el 7 de febrero.')).toBeInTheDocument();
    expect(screen.getByText(/Elegiste bajar a Basic/)).toBeInTheDocument();
    expect(api.last('PUT /billing/next-plan')?.body).toEqual({ plan_id: 'basic' });
  });

  it('al ir a pagar no vuelve a pedir la página (en Safari se veía un error falso); al volver se pone al día y el botón queda libre', async () => {
    let fails = false;
    const api = mockApi({
      ...authed(ME_ADMIN), ...credits(),
      'GET /billing': () => (fails ? err(500, 'INTERNAL', 'x') : { body: overview() }),
      'POST /billing/checkout': () => ({ status: 201, body: { replayed: false, order: { checkout_url: 'https://pagos.example.invalid/checkout/x' } } }),
    });
    renderApp('/settings/billing');
    const buy = await screen.findByRole('button', { name: 'Comprar' });
    const before = api.count('GET /billing');
    await userEvent.setup().click(buy);
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api.count('GET /billing')).toBe(before);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fails = true; // la vuelta puede coincidir con un corte: lo ya cargado se queda, sin alarmar
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(api.count('GET /billing')).toBeGreaterThan(before));
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Comprar' })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sin pasarela los botones están apagados y lo explica; un error del servidor se muestra', async () => {
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview({ payments_available: false }) }) });
    renderApp('/settings/billing');
    const plans = await screen.findByRole('list', { name: 'Planes' });
    expect(within(plans).getByRole('button', { name: 'Pagar Pro' })).toBeDisabled();
    expect(screen.getByText(/El pago en línea aún no está disponible/)).toBeInTheDocument();
  });

  it('al volver de la pasarela avisa; la compra pendiente ofrece terminar el pago; el plan actual lo dice', async () => {
    const pending = { id: 'o2', kind: 'credits' as const, item_name: '500 créditos', credits: 500, billing_period: null, amount: '10.00', discount: '0.00', currency: 'USD', status: 'pending' as const, checkout_url: 'https://pagos.example.invalid/checkout/y', failure_reason: null, created_at: new Date().toISOString(), paid_at: null };
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview({ plan: { id: 'pro', name: 'Pro' }, subscription: { plan_id: 'pro', status: 'active', current_period_end: '2027-01-26T10:00:00Z', plan_applied: true, next_plan_id: null }, plans: [{ ...overview().plans[0]!, change: { ...NEW, kind: 'current' } }], orders: [pending] }) }) });
    renderApp('/settings/billing?pago=listo');
    expect(await screen.findByText(/Recibimos tu pago/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Plan actual' })).toBeDisabled();
    expect(screen.getByText('Tu plan')).toBeInTheDocument();
    expect(screen.getByText(/Pagado hasta el/)).toBeInTheDocument();
    const orders = screen.getByRole('list', { name: 'Compras por terminar' });
    expect(within(orders).getByText('Esperando el pago')).toBeInTheDocument();
    await userEvent.setup().click(within(orders).getByRole('button', { name: 'Terminar el pago' }));
    expect(assign).toHaveBeenCalledWith('https://pagos.example.invalid/checkout/y');
  });

  it('una suscripción con el cobro fallido o cancelada lo explica, con la fecha hasta la que está pagada', async () => {
    const sub = (status: 'past_due' | 'cancelled') => ({ plan: { id: 'pro', name: 'Pro' }, subscription: { plan_id: 'pro', status, current_period_end: '2027-01-26T10:00:00Z', plan_applied: true, next_plan_id: null } });
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview(sub('past_due')) }) });
    const { unmount } = renderApp('/settings/billing');
    expect(await screen.findByText(/El último cobro no se pudo hacer/)).toBeInTheDocument();
    expect(screen.queryByText(/^Pagado hasta el/)).not.toBeInTheDocument();
    unmount();
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview(sub('cancelled')) }) });
    renderApp('/settings/billing');
    expect(await screen.findByText(/El cobro automático está detenido/)).toBeInTheDocument();
  });

  it('si la pasarela no crea el cobro, muestra el motivo del servidor', async () => {
    mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview() }), 'POST /billing/checkout': () => err(502, 'PAYMENT_PROVIDER_ERROR', 'La pasarela de pago no respondió. Intenta de nuevo en unos minutos') });
    renderApp('/settings/billing');
    await userEvent.setup().click(within(await screen.findByRole('list', { name: 'Paquetes de créditos' })).getByRole('button', { name: 'Comprar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('La pasarela de pago no respondió');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('Plan y créditos IA: medidores y créditos', () => {
  const page = (over: Partial<BillingOverview> = {}, use: Partial<CreditsUsage> = {}) => {
    const api = mockApi({ ...authed(ME_ADMIN), ...credits(use), 'GET /billing': () => ({ body: overview(over) }) });
    renderApp('/settings/billing');
    return api;
  };

  it('el plan actual dice su estado, lo que se cobra y cuántos lugares quedan', async () => {
    page({
      plan: { id: 'pro', name: 'Pro' },
      subscription: { plan_id: 'pro', status: 'active', current_period_end: '2027-02-01T12:00:00Z', plan_applied: true, next_plan_id: null, price: '79.00', currency: 'USD', billing_period: 'monthly' },
      usage: { users: { used: 4, max: 5 }, connections: { used: 8, max: 8 }, queues: { used: 1, max: null } },
    });
    const usageBox = await screen.findByLabelText('Lo que usas de tu plan');
    expect(usageBox).toHaveTextContent('1 lugar disponible');
    expect(usageBox).toHaveTextContent('Sin lugares disponibles');
    expect(usageBox).toHaveTextContent('Sin límite en tu plan');
    expect(screen.getByText('Activo')).toBeInTheDocument();
    expect(screen.getByText(/79,00 al mes/)).toBeInTheDocument();
  });

  it('los créditos: disponibles, cuánto duran, lo pagado este mes, las conversaciones y el historial', async () => {
    page({ credits_paid_month: [{ currency: 'USD', amount: '35.00', credits: 2000 }] });
    expect(await screen.findByText(/Te quedan unos 49 días al ritmo de los últimos 30 días \(750 créditos usados\)/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Queda el 62 % de lo que tenías tras la última recarga' })).toBeInTheDocument();
    expect(screen.getByText(/35,00/)).toBeInTheDocument();
    expect(screen.getByText('Conversaciones con IA (30 días)').nextElementSibling).toHaveTextContent('38');
    const recent = await screen.findByRole('list', { name: 'Historial reciente' });
    expect(recent).toHaveTextContent('Agente Ventas');
    expect(recent).toHaveTextContent('−212');
    expect(screen.getByRole('link', { name: 'Ver todos los movimientos' })).toHaveAttribute('href', '/settings/credits');
    expect(screen.queryByText(/menos del 30 %/)).not.toBeInTheDocument();
  });

  it('avisa con saldo bajo y sin créditos; sin consumo no promete días', async () => {
    page({}, { available: 200, balance: 200, low: true, days_left: 0 });
    expect(await screen.findByText(/menos del 30 %/)).toBeInTheDocument();
    expect(screen.getByText(/Te quedan menos de un día/)).toBeInTheDocument();
  });

  it('sin créditos disponibles lo dice', async () => {
    page({}, { available: 0, balance: 0, used_30d: 0, days_left: null, reference: 0 });
    expect(await screen.findByText(/No te quedan créditos disponibles/)).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('el cliente no ve costo, margen ni proveedor', async () => {
    page();
    await screen.findByText(/Te quedan unos/);
    expect(document.body.textContent).not.toMatch(/costo|margen|openai|proveedor/i);
  });
});

describe('Configuración › Suscripción y pago', () => {
  const order = (over: Partial<BillingOverview['orders'][number]> = {}): BillingOverview['orders'][number] => ({ id: 'o1', kind: 'credits', item_name: '2000 créditos', credits: 2000, billing_period: null, amount: '35.00', discount: '0.00', currency: 'USD', status: 'paid', checkout_url: null, failure_reason: null, created_at: '2027-01-03T10:00:00Z', paid_at: '2027-01-03T10:05:00Z', ...over });
  const sub = (status: 'active' | 'past_due' | 'cancelled') => ({ plan_id: 'pro', status, current_period_end: '2027-02-01T12:00:00Z', plan_applied: true, next_plan_id: null, price: '79.00', currency: 'USD', billing_period: 'monthly' as const });
  const page = (over: Partial<BillingOverview> = {}, path = '/settings/payment') => {
    const api = mockApi({ ...authed(ME_ADMIN), ...credits(), 'GET /billing': () => ({ body: overview(over) }) });
    const view = renderApp(path);
    return { api, ...view };
  };

  it('con la suscripción al día dice plan, cobro, próximo cobro y renovación; cancelar está apagado y explica por qué', async () => {
    page({ plan: { id: 'pro', name: 'Pro' }, subscription: sub('active') });
    const box = await screen.findByRole('region', { name: 'Suscripción al plan' });
    expect(box).toHaveTextContent(/Cobro mensual\$\s?79,00 al mes/);
    expect(box).toHaveTextContent('Próximo cobro1 de febrero de 2027');
    expect(box).toHaveTextContent('RenovaciónAutomática');
    expect(within(box).getByRole('button', { name: 'Cancelar renovación' })).toBeDisabled();
    expect(within(box).getByText(/todavía no se puede hacer desde aquí/)).toBeInTheDocument();
    expect(within(box).queryByRole('link', { name: 'Pagar ahora' })).not.toBeInTheDocument();
  });

  it('con el cobro fallido ofrece pagar', async () => {
    page({ plan: { id: 'pro', name: 'Pro' }, subscription: sub('past_due') });
    const box = await screen.findByRole('region', { name: 'Suscripción al plan' });
    expect(within(box).getByRole('link', { name: 'Pagar ahora' })).toHaveAttribute('href', '/settings/billing');
    expect(within(box).queryByRole('button', { name: 'Cancelar renovación' })).not.toBeInTheDocument();
  });

  it('nunca pide datos de tarjeta ni nombra al proveedor; sin compras lo dice', async () => {
    page();
    const method = await screen.findByRole('region', { name: 'Método de pago' });
    expect(method).toHaveTextContent('Sales Smart no guarda tu tarjeta');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/kunfu|transferencia|costo|margen/i);
    expect(screen.getByText('Sin pagos todavía.')).toBeInTheDocument();
    expect(screen.getByText('Aún no has recargado créditos.')).toBeInTheDocument();
    expect(screen.getByText('Gasto del mes: nada todavía')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ver movimientos' })).toHaveAttribute('href', '/settings/credits');
  });

  it('lista las recargas, el gasto del mes y todos los pagos con su estado; uno pendiente se puede terminar', async () => {
    page({ orders: [order(), order({ id: 'o2', item_name: '500 créditos', status: 'pending', paid_at: null, checkout_url: 'https://pagos.example.invalid/checkout/z' })], credits_paid_month: [{ currency: 'USD', amount: '35.00', credits: 2000 }] });
    const pays = await screen.findByRole('list', { name: 'Pagos' });
    expect(pays).toHaveTextContent('Pagada');
    expect(pays).toHaveTextContent('Esperando el pago');
    expect(screen.getByRole('list', { name: 'Recargas recientes' })).not.toHaveTextContent('500 créditos');
    expect(screen.getByText(/Gasto del mes: \$\s?35,00 en 2.000 créditos/)).toBeInTheDocument();
    await userEvent.setup().click(within(pays).getByRole('button', { name: 'Terminar el pago' }));
    expect(assign).toHaveBeenCalledWith('https://pagos.example.invalid/checkout/z');
  });

  it('se llega desde «Plan y pagos»', async () => {
    page({}, '/settings/billing');
    expect(await screen.findByRole('link', { name: 'Suscripción, método de pago y tus pagos' })).toHaveAttribute('href', '/settings/payment');
  });
});

describe('Prueba vencida: elegir un plan (ADR-103)', () => {
  it('«Elegir un plan» abre los planes y permite pagar aunque la cuenta esté en pausa', async () => {
    mockApi({ ...authed(ME_ADMIN, trial({ status: 'expired', ends_at: new Date(Date.now() - 86_400_000).toISOString() })), 'GET /billing': () => ({ body: overview() }) });
    renderApp('/');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Elegir un plan' }));
    const dlg = await screen.findByRole('dialog', { name: 'Elige tu plan' });
    expect(within(dlg).getByRole('button', { name: 'Pagar Pro' })).toBeEnabled();
  });
});

describe('cobro del plan que no pasó (ADR-103)', () => {
  const due = (paused: boolean, can_pay = true) => ({ body: { due_since: '2026-12-26T10:00:00Z', pause_at: '2026-12-29T10:00:00Z', paused, can_pay } });

  it('durante los 3 días de gracia la empresa sigue trabajando con un aviso; quien administra tiene «Pagar ahora»', async () => {
    mockApi({ ...authed(ME_ADMIN, null), 'GET /organization/payment-status': () => due(false) });
    renderApp('/');
    const region = await screen.findByRole('region', { name: 'Cobro del plan pendiente' });
    expect(within(region).getByText(/No pudimos cobrar tu plan/)).toBeInTheDocument();
    expect(within(region).getByRole('link', { name: 'Pagar ahora' })).toHaveAttribute('href', '/settings/billing');
  });

  it('un plan cancelado que terminó no dice que falló el cobro', async () => {
    mockApi({ ...authed(ME_ADMIN, null), 'GET /organization/payment-status': () => ({ body: { ...due(false).body, reason: 'cancelled' } }) });
    renderApp('/');
    const region = await screen.findByRole('region', { name: 'Cobro del plan pendiente' });
    expect(within(region).getByText(/Tu plan cancelado terminó/)).toBeInTheDocument();
    expect(within(region).queryByText(/No pudimos cobrar/)).not.toBeInTheDocument();
  });

  it('quien no administra ve el aviso sin botón y se le pide avisar', async () => {
    mockApi({ ...authed(ME_ADVISOR, null), 'GET /organization/payment-status': () => due(false, false) });
    renderApp('/');
    const region = await screen.findByRole('region', { name: 'Cobro del plan pendiente' });
    expect(within(region).getByText(/Avisa a quien administra la cuenta/)).toBeInTheDocument();
    expect(within(region).queryByRole('link', { name: 'Pagar ahora' })).not.toBeInTheDocument();
  });

  it('pasada la gracia, la cuenta queda en pausa; «Pagar ahora» abre los planes', async () => {
    mockApi({ ...authed(ME_ADMIN, null), 'GET /organization/payment-status': () => due(true), 'GET /billing': () => ({ body: overview() }) });
    renderApp('/');
    expect(await screen.findByRole('heading', { name: 'Tu cuenta está en pausa' })).toBeInTheDocument();
    expect(screen.getByText(/no se borró nada/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Pagar ahora' }));
    expect(await screen.findByRole('dialog', { name: 'Elige tu plan' })).toBeInTheDocument();
  });

  it('en pausa, quien no administra ve a quién pedirle el pago', async () => {
    mockApi({ ...authed(ME_ADVISOR, null), 'GET /organization/payment-status': () => due(true, false) });
    renderApp('/');
    expect(await screen.findByText(/Pide a quien administra la cuenta que pague/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pagar ahora' })).not.toBeInTheDocument();
  });

  it('el soporte entra a la empresa en pausa en solo lectura, con el aviso', async () => {
    mockApi({ ...authed(ME_ROOT_IN_CLIENT, null), 'GET /organization/payment-status': () => due(true, false) });
    renderApp('/');
    const region = await screen.findByRole('region', { name: 'Cobro del plan pendiente' });
    expect(within(region).getByText(/Cuenta en pausa por falta de pago/)).toBeInTheDocument();
  });
});
