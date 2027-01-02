// ADR-103 — Cobro en línea (pasarela simulada; el adaptador de Kunfu Pay se prueba aparte en kunfupay.provider.test.ts). Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/billing
//   PUT /v1/billing/next-plan
//   POST /v1/billing/checkout
//   GET /v1/platform/billing/credit-packs
//   POST /v1/platform/billing/credit-packs
//   PATCH /v1/platform/billing/credit-packs/:id
//   POST /v1/integrations/payments/webhook
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import type { AppConfig } from '../../src/config';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { addPeriod, BillingModule, FAKE_PAYMENT_SIGNATURE_HEADER, PAYMENT_PROVIDER, PaymentProviderError, signFakePayment, SubscriptionCancelService, type FakePaymentProvider } from '../../src/modules/billing';
import { BillingService, CHECKOUT_LIMIT } from '../../src/modules/billing/billing.service';
import { OrganizationsModule } from '../../src/modules/organizations';
import { PlatformModule } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, PlatformModule, BillingModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const KEY = randomBytes(32).toString('base64');
const SECRET = 'secreto-de-avisos-de-prueba-0001';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
  root: 'f0000000-0000-4000-8000-0000000000f1', // Súper Admin
};

let admin: Client;
let app: INestApplication;
let fake: FakePaymentProvider;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query(
    'TRUNCATE payment_events, subscriptions, billing_orders, payment_products, credit_packs, ai_ledger, ai_holds, ai_wallets, provider_credentials, provider_selection, platform_audit, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users, plans CASCADE',
  );
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', null]] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}

async function configurePayments(): Promise<void> {
  expect((await call('PUT', '/platform/providers/payments/kunfupay/credentials', T.root, { values: { api_key: 'clave-de-prueba-0001', webhook_secret: SECRET } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/payments/active', T.root, { provider: 'kunfupay' })).status).toBe(200);
}

interface Pack { id: string; name: string; credits: number; price_amount: string; currency: string; active: boolean }
interface Order { id: string; kind: string; status: string; checkout_url: string | null; amount: string; currency: string; item_name: string; credits: number | null; failure_reason: string | null }
interface Overview { payments_available: boolean; plan: { id: string; name: string } | null; subscription: { plan_id: string; status: string; current_period_end: string; plan_applied: boolean; next_plan_id: string | null } | null; plans: Array<{ change: { kind: string; credit: string | null; due_today: string | null }; id: string; name: string; price_amount: string }>; credit_packs: Pack[]; orders: Order[]; credits_paid_month?: { currency: string; amount: string; credits: number }[] }

const mkPack = async (body: Record<string, unknown>): Promise<Pack> => {
  const r = await call('POST', '/platform/billing/credit-packs', T.root, body);
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  return json<Pack>(r);
};
const mkPlan = async (name: string, price: string | null, period: 'monthly' | 'yearly' = 'monthly'): Promise<{ id: string }> => {
  const r = await call('POST', '/platform/plans', T.root, { name, price_amount: price, billing_period: period });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  return json<{ id: string }>(r);
};
let n = 0;
const checkout = (token: string, body: unknown, key = `pago-${(n += 1)}-${Date.now()}`) => call('POST', '/billing/checkout', token, body, { 'idempotency-key': key });
const overview = (token = T.alice) => call('GET', '/billing', token).then((r) => json<Overview>(r));

/** Un aviso de la pasarela simulada, firmado como ella (o con otra firma). */
function deliver(events: Record<string, unknown>[], signature?: string) {
  const body = JSON.stringify({ events });
  return fetch(`${base}/integrations/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', [FAKE_PAYMENT_SIGNATURE_HEADER]: signature ?? signFakePayment(body, SECRET) }, body });
}
const paid = (org: string, order: Order, extra: Record<string, unknown> = {}) => ({ id: `evt_${randomBytes(6).toString('hex')}`, type: 'checkout.paid', reference: `${org}.${order.id}`, amount: order.amount, currency: order.currency, occurred_at: new Date().toISOString(), ...extra });
/** La sesión de pago que la pasarela dio a una orden. */
const sessionOf = async (orderId: string): Promise<string> => (await admin.query('SELECT provider_ref FROM billing_orders WHERE id = $1', [orderId])).rows[0].provider_ref as string;
/** Los créditos comprados (sin la bienvenida, que se da al crear el monedero). */
const balanceOf = async (org: string): Promise<number> => Number((await admin.query(`SELECT COALESCE(SUM(credits),0)::int AS n FROM ai_ledger WHERE organization_id = $1 AND kind = 'purchase'`, [org])).rows[0].n);

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PAYMENT_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', PAYMENT_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  fake = app.get<FakePaymentProvider>(PAYMENT_PROVIDER);
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  fake.checkouts.length = 0;
  fake.products.length = 0;
  fake.needsSubscriptionProduct = false;
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
});

describe('catálogo y permisos', () => {
  it('solo el Súper Admin administra los paquetes; la empresa ve solo los activos y los planes con precio', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    expect(pack).toMatchObject({ credits: 500, price_amount: '10.00', currency: 'USD', active: true });
    const hidden = await mkPack({ name: 'Oculto', credits: 50, price_amount: '2', active: false });
    expect((await call('GET', '/platform/billing/credit-packs', T.alice)).status).toBe(403);
    expect((await call('POST', '/platform/billing/credit-packs', T.alice, { name: 'x', credits: 1, price_amount: '1' })).status).toBe(403);
    expect((await call('POST', '/platform/billing/credit-packs', T.root, { name: 'x', credits: 0, price_amount: '1' })).status).toBe(400);
    expect((await call('POST', '/platform/billing/credit-packs', T.root, { name: 'x', credits: 1, price_amount: '0' })).status).toBe(400);
    const upd = await call('PATCH', `/platform/billing/credit-packs/${hidden.id}`, T.root, { price_amount: '3.5' });
    expect(await json(upd)).toMatchObject({ price_amount: '3.50', active: false });
    expect((await call('PATCH', `/platform/billing/credit-packs/${IDS.alice}`, T.root, { active: true })).status).toBe(404);
    expect((await json<{ items: Pack[] }>(await call('GET', '/platform/billing/credit-packs', T.root))).items).toHaveLength(2);

    const free = await mkPlan('Básico', null);
    const pro = await mkPlan('Pro', '29.9');
    const ov = await overview();
    expect(ov.credit_packs.map((p) => p.id)).toEqual([pack.id]);
    expect(ov.plans.map((p) => p.id)).toEqual([pro.id]);
    expect(ov.plans[0]).toMatchObject({ name: 'Pro', price_amount: '29.90' });
    expect(ov.plans.map((p) => p.id)).not.toContain(free.id);
    // la asesora no administra la empresa
    expect((await call('GET', '/billing', T.carol)).status).toBe(403);
    expect((await checkout(T.carol, { item: 'credits', credit_pack_id: pack.id })).status).toBe(403);
  });

  it('sin pasarela configurada no se puede pagar (503) y la pantalla lo dice', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    expect((await overview()).payments_available).toBe(false);
    const r = await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id });
    expect(r.status).toBe(503);
    expect((await json<{ error: { code: string } }>(r)).error.code).toBe('PAYMENTS_UNAVAILABLE');
    expect((await admin.query('SELECT count(*)::int AS n FROM billing_orders')).rows[0].n).toBe(0);
  });
});

describe('pagar un paquete de créditos', () => {
  beforeEach(configurePayments);

  it('abre la página de pago con nuestra referencia; la misma llave devuelve la misma orden y otra compra con esa llave da 409', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const other = await mkPack({ name: '1000 créditos', credits: 1000, price_amount: '18' });
    expect((await call('POST', '/billing/checkout', T.alice, { item: 'credits', credit_pack_id: pack.id })).status).toBe(400); // sin llave
    expect((await checkout(T.alice, { item: 'credits', credit_pack_id: IDS.alice })).status).toBe(404);
    const r = await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }, 'llave-fija-0001');
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
    const { order, replayed } = await json<{ order: Order; replayed: boolean }>(r);
    expect(replayed).toBe(false);
    expect(order).toMatchObject({ kind: 'credits', status: 'pending', amount: '10.00', currency: 'USD', credits: 500, item_name: '500 créditos' });
    expect(order.checkout_url).toMatch(/^https:\/\//);
    expect(fake.checkouts).toHaveLength(1);
    expect(fake.checkouts[0]).toMatchObject({ reference: `${ORG_A}.${order.id}`, mode: 'payment', amount: '10.00', currency: 'USD' });
    expect(fake.checkouts[0]!.successUrl).toBe('http://localhost:5173/settings/billing?pago=listo');
    const again = await json<{ order: Order; replayed: boolean }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }, 'llave-fija-0001'));
    expect(again).toMatchObject({ replayed: true, order: { id: order.id, checkout_url: order.checkout_url } });
    expect(fake.checkouts).toHaveLength(1); // no se abrió otro cobro
    const clash = await checkout(T.alice, { item: 'credits', credit_pack_id: other.id }, 'llave-fija-0001');
    expect(clash.status).toBe(409);
    expect((await json<{ error: { code: string } }>(clash)).error.code).toBe('IDEMPOTENCY_MISMATCH');
    // cambiar el catálogo no reescribe la orden
    await call('PATCH', `/platform/billing/credit-packs/${pack.id}`, T.root, { price_amount: '99', credits: 1 });
    expect((await overview()).orders[0]).toMatchObject({ id: order.id, amount: '10.00', credits: 500 });
  });

  it('el aviso firmado marca la orden pagada y suma los créditos una sola vez, aunque llegue repetido', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }));
    const before = await balanceOf(ORG_A);
    const event = paid(ORG_A, order);
    expect((await deliver([event], 'f'.repeat(64))).status).toBe(403); // firma inválida
    expect((await deliver([event], 'no-es-hex')).status).toBe(403);
    expect((await overview()).orders[0]!.status).toBe('pending');
    expect((await overview()).credits_paid_month).toEqual([]); // nada pagado todavía
    const ok = await deliver([event]);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await deliver([event])).toHaveProperty('status', 200); // repetido
    await Promise.all([deliver([event]), deliver([event])]); // repetido y a la vez
    const ov = await overview();
    expect(ov.orders[0]).toMatchObject({ id: order.id, status: 'paid', checkout_url: null });
    expect(await balanceOf(ORG_A)).toBe(before + 500);
    // lo pagado en créditos este mes, solo de esta empresa
    expect(ov.credits_paid_month).toEqual([{ currency: 'USD', amount: '10.00', credits: 500 }]);
    expect((await overview(T.bob)).credits_paid_month).toEqual([]);
    const ledger = (await admin.query(`SELECT kind, credits, idempotency_key FROM ai_ledger WHERE organization_id = $1 AND kind = 'purchase'`, [ORG_A])).rows;
    expect(ledger).toEqual([{ kind: 'purchase', credits: 500, idempotency_key: `order:${order.id}` }]);
    expect((await admin.query(`SELECT outcome FROM payment_events WHERE organization_id = $1`, [ORG_A])).rows).toEqual([{ outcome: 'applied' }]);
    // otro aviso de pago (otro id) para la misma orden no vuelve a sumar
    expect((await deliver([paid(ORG_A, order)])).status).toBe(200);
    expect(await balanceOf(ORG_A)).toBe(before + 500);
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = $1 AND entity_type = 'billing_order' AND field = 'status'`, [ORG_A])).rows[0].n).toBe(1);
    // el saldo del monedero es el del libro: bienvenida + compra
    const w = (await admin.query(`SELECT balance_cache FROM ai_wallets WHERE organization_id = $1`, [ORG_A])).rows[0].balance_cache as number;
    expect(w).toBe(Number((await admin.query(`SELECT COALESCE(SUM(credits),0)::int AS n FROM ai_ledger WHERE organization_id = $1`, [ORG_A])).rows[0].n));
  });

  it('un importe o una moneda distintos no se aplican; un aviso fallido o vencido cierra la orden pendiente', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const a = (await json<{ order: Order }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }))).order;
    const before = await balanceOf(ORG_A);
    await deliver([paid(ORG_A, a, { amount: '1.00' })]);
    await deliver([paid(ORG_A, a, { currency: 'EUR' })]);
    expect((await overview()).orders.find((o) => o.id === a.id)!.status).toBe('pending');
    expect(await balanceOf(ORG_A)).toBe(before);
    expect((await admin.query(`SELECT outcome FROM payment_events WHERE order_id = $1 ORDER BY received_at`, [a.id])).rows.map((r: { outcome: string }) => r.outcome)).toEqual(['mismatch', 'mismatch']);
    await deliver([{ id: 'evt_fallo_1', type: 'checkout.failed', reference: `${ORG_A}.${a.id}` }]);
    expect((await overview()).orders.find((o) => o.id === a.id)).toMatchObject({ status: 'failed', failure_reason: 'La pasarela no aprobó el pago' });
    const b = (await json<{ order: Order }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }))).order;
    await deliver([{ id: 'evt_vence_1', type: 'checkout.expired', reference: `${ORG_A}.${b.id}` }]);
    expect((await overview()).orders.find((o) => o.id === b.id)!.status).toBe('expired');
    // un pago que llega después de vencer la página sí se aplica: la pasarela ya cobró
    await deliver([paid(ORG_A, b)]);
    expect((await overview()).orders.find((o) => o.id === b.id)!.status).toBe('paid');
    expect(await balanceOf(ORG_A)).toBe(before + 500);
  });

  it('sin importe o sin moneda no se suman créditos, tampoco con un aviso de suscripción; un reembolso queda registrado sin cambiar nada', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }));
    const session = await sessionOf(order.id);
    await deliver([paid(ORG_A, order, { amount: undefined, checkout_id: session })]);
    await deliver([paid(ORG_A, order, { currency: undefined, checkout_id: session })]);
    await deliver([{ ...paid(ORG_A, order, { amount: undefined, currency: undefined, checkout_id: session }), type: 'subscription.renewed' }]);
    expect((await overview()).orders[0]!.status).toBe('pending');
    expect(await balanceOf(ORG_A)).toBe(0);
    await deliver([paid(ORG_A, order, { checkout_id: session })]);
    expect(await balanceOf(ORG_A)).toBe(500);
    expect((await deliver([{ ...paid(ORG_A, order), type: 'payment.reversed' }])).status).toBe(200);
    expect(await balanceOf(ORG_A)).toBe(500);
    expect((await overview()).orders[0]!.status).toBe('paid');
    expect((await admin.query(`SELECT outcome FROM payment_events WHERE type = 'payment.reversed'`)).rows).toEqual([{ outcome: 'ignored' }]);
  });

  it('si la pasarela no crea el cobro, la orden queda fallida y la respuesta es 502', async () => {
    const pack = await mkPack({ name: 'Paquete [fallar]', credits: 10, price_amount: '1' });
    const r = await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id });
    expect(r.status).toBe(502);
    expect((await json<{ error: { code: string } }>(r)).error.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect((await overview()).orders[0]).toMatchObject({ status: 'failed', checkout_url: null });
  });

  it('A↔B: cada empresa ve solo sus compras, y un aviso con la empresa equivocada no toca la orden de otra', async () => {
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const a = (await json<{ order: Order }>(await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }))).order;
    expect((await overview(T.bob)).orders).toEqual([]);
    const aliceBefore = await balanceOf(ORG_A);
    const bobBefore = await balanceOf(ORG_B);
    expect((await deliver([paid(ORG_B, a)])).status).toBe(200); // referencia de B con la orden de A: no existe en B
    expect((await deliver([{ ...paid(ORG_A, a), reference: 'algo-que-no-es-nuestro' }])).status).toBe(200);
    expect((await overview()).orders[0]!.status).toBe('pending');
    expect(await balanceOf(ORG_A)).toBe(aliceBefore);
    expect(await balanceOf(ORG_B)).toBe(bobBefore);
    expect((await admin.query('SELECT count(*)::int AS n FROM payment_events')).rows[0].n).toBe(0);
    // la llave de A no choca con la de B
    expect((await checkout(T.bob, { item: 'credits', credit_pack_id: pack.id }, 'misma-llave-01')).status).toBe(201);
    expect((await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id }, 'misma-llave-01')).status).toBe(201);
  });
});

describe('pagar un plan', () => {
  beforeEach(configurePayments);

  it('el pago confirmado activa la suscripción y asigna el plan a la empresa; el mismo plan vigente no se vuelve a cobrar', async () => {
    const pro = await mkPlan('Pro', '29.9', 'yearly');
    const r = await checkout(T.alice, { item: 'plan', plan_id: pro.id });
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
    const { order } = await json<{ order: Order }>(r);
    expect(fake.checkouts[0]).toMatchObject({ mode: 'subscription', interval: 'year', amount: '29.90' });
    expect((await overview()).plan).toBeNull();
    const at = new Date('2026-12-26T10:00:00Z');
    expect((await deliver([paid(ORG_A, order, { occurred_at: at.toISOString(), subscription_id: 'fake_sub_1' })])).status).toBe(200);
    const ov = await overview();
    expect(ov.plan).toEqual({ id: pro.id, name: 'Pro' });
    expect(ov.subscription).toMatchObject({ plan_id: pro.id, status: 'active', plan_applied: true, current_period_end: addPeriod(at, 'yearly').toISOString() });
    expect((await admin.query('SELECT plan_id FROM organizations WHERE id = $1', [ORG_A])).rows[0].plan_id).toBe(pro.id);
    expect((await admin.query('SELECT plan_id FROM organizations WHERE id = $1', [ORG_B])).rows[0].plan_id).toBeNull();
    expect((await admin.query(`SELECT provider_subscription_id FROM subscriptions WHERE organization_id = $1`, [ORG_A])).rows[0].provider_subscription_id).toBe('fake_sub_1');
    const again = await checkout(T.alice, { item: 'plan', plan_id: pro.id });
    expect(again.status).toBe(409);
    expect((await json<{ error: { code: string } }>(again)).error.code).toBe('ALREADY_SUBSCRIBED');
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = $1 AND entity_type = 'subscription' AND field = 'plan_id'`, [ORG_A])).rows[0].n).toBe(1);
  });

  it('con la prueba vencida (cuenta en pausa) se puede ver «Plan y pagos» y pagar; el pago saca a la empresa de la pausa', async () => {
    await admin.query(`INSERT INTO trials(id, organization_id, owner_user_id, started_at, ends_at, status, expired_at) VALUES (gen_random_uuid(),$1,$2, now() - interval '12 days', now() - interval '5 days', 'expired', now() - interval '5 days')`, [ORG_A, IDS.alice]);
    const pro = await mkPlan('Pro', '29.9');
    expect((await call('GET', '/billing', T.alice)).status).toBe(200);
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: pro.id }));
    expect((await deliver([paid(ORG_A, order)])).status).toBe(200);
    expect((await overview()).plan).toEqual({ id: pro.id, name: 'Pro' });
  });

  it('si el plan no se pudo asignar, el siguiente aviso o «Plan y pagos» lo reintentan', async () => {
    const pro = await mkPlan('Pro', '29.9');
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: pro.id }));
    // Simula que el paso de identidad falló: suscripción pagada sin el plan asignado
    await admin.query(`INSERT INTO billing_orders(id, organization_id, kind, plan_id, item_name, billing_period, amount, currency, status, provider, idempotency_key, paid_at) VALUES (gen_random_uuid(), $1, 'plan', $2, 'Pro', 'monthly', 29.9, 'USD', 'paid', 'fake', 'manual-0001', now())`, [ORG_B, pro.id]);
    const bOrder = (await admin.query(`SELECT id FROM billing_orders WHERE organization_id = $1`, [ORG_B])).rows[0].id as string;
    await admin.query(`INSERT INTO subscriptions(id, organization_id, plan_id, status, current_period_end, provider, last_order_id) VALUES (gen_random_uuid(), $1, $2, 'active', now() + interval '20 days', 'fake', $3)`, [ORG_B, pro.id, bOrder]);
    expect((await overview(T.bob)).plan).toEqual({ id: pro.id, name: 'Pro' });
    expect((await admin.query('SELECT plan_applied_at FROM subscriptions WHERE organization_id = $1', [ORG_B])).rows[0].plan_applied_at).not.toBeNull();
    // un plan archivado después de pagar no se asigna (queda para revisión)
    await admin.query(`UPDATE plans SET archived_at = now() WHERE id = $1`, [pro.id]);
    expect((await deliver([paid(ORG_A, order)])).status).toBe(200);
    expect((await admin.query('SELECT plan_id FROM organizations WHERE id = $1', [ORG_A])).rows[0].plan_id).toBeNull();
    expect((await admin.query('SELECT status, plan_applied_at FROM subscriptions WHERE organization_id = $1', [ORG_A])).rows[0]).toMatchObject({ status: 'active', plan_applied_at: null });
  });
});

describe('cobro recurrente del plan', () => {
  beforeEach(configurePayments);

  const subOf = async (org = ORG_A) => (await admin.query(`SELECT status, current_period_end, provider_subscription_id FROM subscriptions WHERE organization_id = $1`, [org])).rows[0] as { status: string; current_period_end: Date; provider_subscription_id: string | null };
  const ev = (type: string, order: Order, extra: Record<string, unknown> = {}) => ({ id: `evt_${randomBytes(6).toString('hex')}`, type, reference: `${ORG_A}.${order.id}`, subscription_id: 'fake_sub_1', occurred_at: new Date().toISOString(), ...extra });
  async function paidPlan(): Promise<{ order: Order; plan: { id: string }; at: Date }> {
    const plan = await mkPlan('Pro', '29.9');
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: plan.id }));
    const at = new Date(Date.now() - 25 * 86_400_000);
    expect((await deliver([paid(ORG_A, order, { occurred_at: at.toISOString(), subscription_id: 'fake_sub_1' })])).status).toBe(200);
    return { order, plan, at };
  }

  it('una renovación extiende el periodo pagado una sola vez; la falta de pago y la cancelación cambian el estado sin quitar el plan', async () => {
    const { order, plan, at } = await paidPlan();
    const firstEnd = addPeriod(at, 'monthly');
    expect((await subOf()).current_period_end.toISOString()).toBe(firstEnd.toISOString());
    // el primer cobro sin fecha (el mismo de la activación) no extiende
    await deliver([ev('subscription.renewed', order, { occurred_at: at.toISOString() })]);
    expect((await subOf()).current_period_end.toISOString()).toBe(firstEnd.toISOString());
    // renovación con la fecha de la pasarela
    const next = addPeriod(firstEnd, 'monthly');
    const renewal = ev('subscription.renewed', order, { period_end: next.toISOString() });
    await deliver([renewal]);
    await deliver([renewal]);
    await deliver([ev('subscription.renewed', order, { period_end: next.toISOString() })]); // otro aviso con la misma fecha
    expect(await subOf()).toMatchObject({ status: 'active', current_period_end: next });
    // un cobro fallido viejo (antes del fin del periodo) no tapa la renovación
    await deliver([ev('subscription.past_due', order, { occurred_at: firstEnd.toISOString() })]);
    expect((await subOf()).status).toBe('active');
    // un cobro fallido al vencer: pago pendiente; el plan sigue asignado
    await deliver([ev('subscription.past_due', order, { occurred_at: next.toISOString() })]);
    expect((await subOf()).status).toBe('past_due');
    expect((await overview()).subscription).toMatchObject({ status: 'past_due' });
    expect((await admin.query('SELECT plan_id FROM organizations WHERE id = $1', [ORG_A])).rows[0].plan_id).toBe(plan.id);
    // una renovación posterior la vuelve a activar
    const later = addPeriod(next, 'monthly');
    await deliver([ev('subscription.renewed', order, { period_end: later.toISOString() })]);
    expect(await subOf()).toMatchObject({ status: 'active', current_period_end: later });
    // cancelada: queda así aunque llegue otro cobro fallido
    await deliver([ev('subscription.cancelled', order)]);
    await deliver([ev('subscription.past_due', order, { occurred_at: later.toISOString() })]);
    expect((await subOf()).status).toBe('cancelled');
    const audits = (await admin.query(`SELECT field, new_value FROM audit_logs WHERE organization_id = $1 AND entity_type = 'subscription' AND field = 'status' ORDER BY at, id`, [ORG_A])).rows.map((r: { new_value: unknown }) => r.new_value);
    expect(audits).toEqual(['past_due', 'active', 'cancelled']);
    // cancelada con tiempo pagado: el mismo plan espera al final (antes se perderían días); sin tiempo pagado se puede volver a comprar
    expect((await checkout(T.alice, { item: 'plan', plan_id: plan.id })).status).toBe(409);
    await admin.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 minute'`);
    expect((await checkout(T.alice, { item: 'plan', plan_id: plan.id })).status).toBe(201);
  });

  it('un aviso de otra suscripción o de otra orden no toca la suscripción vigente; la renovación llegada antes de la activación la paga', async () => {
    const { order } = await paidPlan();
    const before = await subOf();
    await deliver([ev('subscription.cancelled', order, { subscription_id: 'otra_sub' })]);
    expect((await subOf()).status).toBe('active');
    // otra orden de plan (de otra compra anterior) no cambia la suscripción vigente
    const other = await mkPlan('Otro', '10');
    await admin.query(`INSERT INTO billing_orders(id, organization_id, kind, plan_id, item_name, billing_period, amount, currency, status, provider, idempotency_key, paid_at) VALUES (gen_random_uuid(), $1, 'plan', $2, 'Otro', 'monthly', 10, 'USD', 'paid', 'fake', 'manual-0002', now())`, [ORG_A, other.id]);
    const oldId = (await admin.query(`SELECT id FROM billing_orders WHERE idempotency_key = 'manual-0002'`)).rows[0].id as string;
    await deliver([ev('subscription.cancelled', { ...order, id: oldId })]);
    expect(await subOf()).toMatchObject({ status: 'active', current_period_end: before.current_period_end });
    // en B: la renovación llega antes que la activación y la orden queda pagada
    const pro = await mkPlan('Pro B', '20');
    const { order: b } = await json<{ order: Order }>(await checkout(T.bob, { item: 'plan', plan_id: pro.id }));
    const end = new Date(Date.now() + 30 * 86_400_000);
    await deliver([{ ...ev('subscription.renewed', b, { period_end: end.toISOString() }), reference: `${ORG_B}.${b.id}` }]);
    expect((await overview(T.bob)).orders[0]!.status).toBe('pending'); // sin la sesión de pago ni el importe no hay con qué comprobarlo
    await deliver([{ ...ev('subscription.renewed', b, { period_end: end.toISOString(), checkout_id: await sessionOf(b.id) }), reference: `${ORG_B}.${b.id}` }]);
    expect((await overview(T.bob)).orders[0]!.status).toBe('paid');
    expect(await subOf(ORG_B)).toMatchObject({ status: 'active', current_period_end: end });
    expect((await subOf()).status).toBe('active'); // A sin cambios
  });

  it('un aviso con la sesión de pago de otra orden no activa el plan', async () => {
    const pro = await mkPlan('Pro', '29.9');
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: pro.id }));
    await deliver([ev('checkout.paid', order, { checkout_id: 'fake_chk_de_otra_orden' })]);
    expect((await overview()).orders[0]!.status).toBe('pending');
    expect((await overview()).plan).toBeNull();
    await deliver([ev('checkout.paid', order, { checkout_id: await sessionOf(order.id) })]);
    expect((await overview()).plan).toEqual({ id: pro.id, name: 'Pro' });
  });

  const auto = async (id: string) => (await admin.query('SELECT cancel_requested_at, cancelled_at, cancel_attempts FROM billing_orders WHERE id = $1', [id])).rows[0] as { cancel_requested_at: Date | null; cancelled_at: Date | null; cancel_attempts: number };
  const nextPlan = (t: string, id: string) => call('PUT', '/billing/next-plan', t, { plan_id: id });
  const code = async (r: Response) => (await json<{ error: { code: string } }>(r)).error.code;

  it('subir de plan: paga hoy con el descuento de lo no usado; al confirmarse cambia el plan y se detiene la suscripción anterior', async () => {
    fake.needsSubscriptionProduct = true;
    const { order: old, plan } = await paidPlan(); // pagado hace 25 días: quedan pocos
    const pro = await mkPlan('Mayor', '100');
    const change = (await overview()).plans.find((p) => p.id === pro.id)!.change;
    expect(change.kind).toBe('pay');
    expect(Number(change.credit)).toBeGreaterThan(0);
    expect(Number(change.credit) + Number(change.due_today)).toBeCloseTo(100, 2);
    const { order } = await json<{ order: Order & { discount: string } }>(await checkout(T.alice, { item: 'plan', plan_id: pro.id }));
    expect(order).toMatchObject({ amount: change.due_today, discount: change.credit });
    // la pasarela cobra siempre el precio normal y descuenta solo el primero
    expect(fake.products.at(-1)).toMatchObject({ amount: '100.00', firstPayment: { discount: change.credit } });
    expect(fake.checkouts.at(-1)!.voucher).toBe(fake.products.at(-1)!.firstPayment!.code);
    expect((await admin.query(`SELECT 1 FROM payment_products WHERE plan_id = $1`, [pro.id])).rowCount).toBe(0); // no se reutiliza
    // abrir la página de pago todavía no cambia nada
    expect((await overview()).plan!.id).toBe(plan.id);
    expect((await auto(old.id)).cancel_requested_at).toBeNull();

    fake.cancelled.length = 0;
    await deliver([paid(ORG_A, order, { subscription_id: 'fake_sub_2' })]);
    const ov = await overview();
    expect(ov.plan!.id).toBe(pro.id);
    expect(ov.subscription).toMatchObject({ plan_id: pro.id, status: 'active' });
    expect(fake.cancelled).toEqual([await sessionOf(old.id)]);
    expect((await auto(old.id)).cancelled_at).not.toBeNull();
    // el aviso de cancelación de la vieja no toca la nueva
    await deliver([ev('subscription.cancelled', old)]);
    expect((await overview()).subscription!.status).toBe('active');
  });

  it('si la pasarela no puede detener la suscripción anterior, se reintenta hasta lograrlo', async () => {
    const { order: old } = await paidPlan();
    const pro = await mkPlan('Mayor', '100');
    const { order } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: pro.id }));
    fake.cancelled.length = 0;
    const no = vi.spyOn(fake, 'cancelSubscription').mockRejectedValue(new PaymentProviderError('rejected', 'cobro sin resolver', 409));
    try {
      expect((await deliver([paid(ORG_A, order, { subscription_id: 'fake_sub_2' })])).status).toBe(200);
      expect((await overview()).plan!.id).toBe(pro.id); // el plan nuevo entra igual
      expect(await auto(old.id)).toMatchObject({ cancelled_at: null, cancel_attempts: 1 });
      const cancels = app.get(SubscriptionCancelService);
      const run = (min: number) => TenantContext.run({ organizationId: ORG_A }, () => cancels.runDue(new Date(Date.now() + min * 60_000)));
      expect(await run(5)).toBe(0); // aún no toca
      expect((await auto(old.id)).cancel_attempts).toBe(1);
      expect(await run(11)).toBe(0);
      expect((await auto(old.id)).cancel_attempts).toBe(2);
      no.mockRestore();
      expect(await run(60)).toBe(1);
      expect(await run(600)).toBe(0);
      expect(fake.cancelled).toEqual([await sessionOf(old.id)]);
    } finally {
      no.mockRestore();
    }
  });

  it('bajar de plan: conserva el actual hasta el final, detiene su cobro y deja elegido el menor', async () => {
    const { order, plan } = await paidPlan();
    await admin.query(`UPDATE subscriptions SET current_period_end = now() + interval '20 days'`);
    const basic = await mkPlan('Básico', '10');
    // la pantalla muestra lo que se cobra en cada renovación
    expect((await overview()).subscription).toMatchObject({ price: '29.90', currency: 'USD', billing_period: 'monthly' });
    expect(await code(await checkout(T.alice, { item: 'plan', plan_id: basic.id }))).toBe('PLAN_CHANGE_LATER');
    expect((await nextPlan(T.carol, basic.id)).status).toBe(403);
    expect(await code(await nextPlan(T.alice, plan.id))).toBe('ALREADY_SUBSCRIBED');
    expect(await code(await nextPlan(T.alice, (await mkPlan('Mayor', '100')).id))).toBe('PLAN_CHANGE_NOW');
    expect(await code(await nextPlan(T.alice, ORG_B))).toBe('ITEM_NOT_FOUND');
    // otra empresa, sin plan pagado, no puede elegir uno para después ni toca lo de A
    expect(await code(await nextPlan(T.bob, basic.id))).toBe('PLAN_CHANGE_NOW');

    fake.cancelled.length = 0;
    for (let i = 0; i < 2; i++) {
      const ov = await json<Overview>(await nextPlan(T.alice, basic.id));
      expect(ov.plan!.id).toBe(plan.id);
      expect(ov.subscription).toMatchObject({ status: 'cancelled', next_plan_id: basic.id });
    }
    expect(fake.cancelled).toEqual([await sessionOf(order.id)]); // una sola vez

    // los últimos 3 días ya se puede pagar, y al pagarlo empieza el plan menor
    await admin.query(`UPDATE subscriptions SET current_period_end = now() + interval '2 days'`);
    const { order: low } = await json<{ order: Order }>(await checkout(T.alice, { item: 'plan', plan_id: basic.id }));
    await deliver([paid(ORG_A, low, { subscription_id: 'fake_sub_3' })]);
    const ov = await overview();
    expect(ov.plan!.id).toBe(basic.id);
    expect(ov.subscription).toMatchObject({ status: 'active', next_plan_id: null });
  });

  it('una pasarela que cobra sobre un producto propio lo crea una vez por plan y precio, y otra vez si cambia el precio', async () => {
    fake.needsSubscriptionProduct = true;
    const pro = await mkPlan('Pro', '29.9');
    expect((await checkout(T.alice, { item: 'plan', plan_id: pro.id })).status).toBe(201);
    expect((await checkout(T.bob, { item: 'plan', plan_id: pro.id })).status).toBe(201);
    expect(fake.products).toHaveLength(1);
    expect(fake.products[0]).toMatchObject({ name: 'Sales Smart · Pro', amount: '29.90', currency: 'USD', interval: 'month' });
    expect(fake.checkouts.map((c) => c.product)).toEqual([{ productId: 'fake_prod_1', planId: 'fake_plan_1' }, { productId: 'fake_prod_1', planId: 'fake_plan_1' }]);
    expect((await call('PATCH', `/platform/plans/${pro.id}`, T.root, { price_amount: '39' })).status).toBe(200);
    expect((await checkout(T.alice, { item: 'plan', plan_id: pro.id }, 'otra-compra-0001')).status).toBe(201);
    expect(fake.products).toHaveLength(2);
    expect(fake.checkouts[2]!.product).toEqual({ productId: 'fake_prod_2', planId: 'fake_plan_2' });
    expect((await admin.query('SELECT count(*)::int AS n FROM payment_products')).rows[0].n).toBe(2);
    // los créditos no piden producto
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    expect((await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id })).status).toBe(201);
    expect(fake.products).toHaveLength(2);
  });
});

describe('cobro abierto solo a empresas de prueba', () => {
  it('con PAYMENT_TEST_ORG_IDS las demás no ven nada a la venta ni pueden pagar; la de prueba sí', async () => {
    const pack = await json<{ id: string }>(await call('POST', '/platform/billing/credit-packs', T.root, { name: 'Prueba', credits: 100, price_amount: '1', currency: 'USD' }));
    // La configuración está congelada: se cambia la que usa el servicio
    const svc = app.get(BillingService) as unknown as { cfg: AppConfig };
    const cfg = svc.cfg;
    svc.cfg = { ...cfg, channels: { ...cfg.channels, paymentTestOrgIds: [ORG_A] } };
    try {
      const a = await json<{ payments_available: boolean; credit_packs: unknown[] }>(await call('GET', '/billing', T.alice));
      expect(a.payments_available).toBe(true);
      expect(a.credit_packs).toHaveLength(1);
      expect(await json(await call('GET', '/billing', T.bob))).toMatchObject({ payments_available: false, credit_packs: [], plans: [] });
      const buy = (token: string) => call('POST', '/billing/checkout', token, { item: 'credits', credit_pack_id: pack.id }, { 'idempotency-key': 'solo-prueba-0001' });
      expect((await buy(T.bob)).status).toBe(503);
      expect((await buy(T.alice)).status).toBe(201);
    } finally {
      svc.cfg = cfg;
    }
  });
});

describe('tope de compras', () => {
  it('una empresa no puede abrir cobros sin límite (429), y no afecta a otra', async () => {
    await configurePayments();
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    let last = 201;
    for (let i = 0; i <= CHECKOUT_LIMIT && last !== 429; i++) {
      last = (await checkout(T.alice, { item: 'credits', credit_pack_id: pack.id })).status;
      await admin.query(`UPDATE billing_orders SET status = 'failed' WHERE status = 'pending'`); // si no, seguiría la misma compra
    }
    expect(last).toBe(429);
    expect((await checkout(T.bob, { item: 'credits', credit_pack_id: pack.id })).status).toBe(201);
  });

  it('repetir «Comprar» sigue la compra que espera el pago; una pagada, vieja, de otra empresa o con otro precio abre una nueva', async () => {
    await configurePayments();
    const pack = await mkPack({ name: '500 créditos', credits: 500, price_amount: '10' });
    const buy = async (t = T.alice) => json<{ order: Order; replayed: boolean }>(await checkout(t, { item: 'credits', credit_pack_id: pack.id }));
    const first = await buy();
    expect(await buy()).toMatchObject({ replayed: true, order: { id: first.order.id, checkout_url: first.order.checkout_url } });
    expect((await buy(T.bob)).order.id).not.toBe(first.order.id);
    await admin.query(`UPDATE billing_orders SET created_at = now() - interval '13 hours' WHERE id = $1`, [first.order.id]);
    const second = await buy();
    expect(second.order.id).not.toBe(first.order.id);
    await deliver([paid(ORG_A, second.order)]);
    const third = await buy();
    expect(third).toMatchObject({ replayed: false, order: { status: 'pending' } });
    expect((await call('PATCH', `/platform/billing/credit-packs/${pack.id}`, T.root, { price_amount: '12' })).status).toBe(200);
    expect((await buy()).order).toMatchObject({ amount: '12.00' });
    expect((await admin.query('SELECT count(*)::int AS n FROM billing_orders WHERE organization_id = $1', [ORG_A])).rows[0].n).toBe(4);
  });
});

describe('fin del periodo', () => {
  it('un mes o un año desde el pago, con el último día del mes cuando no existe ese día', () => {
    expect(addPeriod(new Date('2026-01-31T12:00:00Z'), 'monthly').toISOString()).toBe('2026-02-28T12:00:00.000Z');
    expect(addPeriod(new Date('2026-03-15T00:00:00Z'), 'monthly').toISOString()).toBe('2026-04-15T00:00:00.000Z');
    expect(addPeriod(new Date('2028-02-29T00:00:00Z'), 'yearly').toISOString()).toBe('2029-02-28T00:00:00.000Z');
    expect(addPeriod(new Date('2026-12-26T10:00:00Z'), 'monthly').toISOString()).toBe('2027-01-26T10:00:00.000Z');
  });
});
