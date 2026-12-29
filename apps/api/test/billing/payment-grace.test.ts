// ADR-103 — Pago fallido del plan: 3 días de acceso, correo el día del fallo y recordatorio el día 2, luego pausa; al pagar se reactiva sola. Rutas cubiertas (el registro de endpoints exige que
// este archivo las escriba tal cual):
//   GET /v1/organization/payment-status
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { MAIL_PROVIDER } from '../../src/mail';
import type { MemoryMailProvider } from '../../src/mail/fakes';
import { paymentFailedMail } from '../../src/mail/templates';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { BillingModule, FAKE_PAYMENT_SIGNATURE_HEADER, PAYMENT_PROVIDER, PaymentDunningJob, signFakePayment, type FakePaymentProvider } from '../../src/modules/billing';
import { OrganizationsModule } from '../../src/modules/organizations';
import { PlatformModule } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, PlatformModule, BillingModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const KEY = randomBytes(32).toString('base64');
const SECRET = 'secreto-de-avisos-de-prueba-0001';
const DAY = 86_400_000;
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
let mail: MemoryMailProvider;
let job: PaymentDunningJob;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE payment_events, subscriptions, billing_orders, payment_products, credit_packs, ai_ledger, ai_holds, ai_wallets, provider_credentials, provider_selection, platform_audit, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users, plans CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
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
function deliver(events: Record<string, unknown>[]) {
  const body = JSON.stringify({ events });
  return fetch(`${base}/integrations/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', [FAKE_PAYMENT_SIGNATURE_HEADER]: signFakePayment(body, SECRET) }, body });
}
interface Order { id: string; amount: string; currency: string }
interface Status { due_since: string | null; pause_at: string | null; paused: boolean; can_pay: boolean }
const ev = (type: string, org: string, order: Order, extra: Record<string, unknown> = {}) => ({ id: `evt_${randomBytes(6).toString('hex')}`, type, reference: `${org}.${order.id}`, subscription_id: 'fake_sub_1', amount: order.amount, currency: order.currency, occurred_at: new Date().toISOString(), ...extra });
const status = (token: string) => call('GET', '/organization/payment-status', token).then((r) => json<Status>(r));
const dueOf = async (org = ORG_A): Promise<Date | null> => (await admin.query('SELECT payment_due_at FROM organizations WHERE id = $1', [org])).rows[0].payment_due_at as Date | null;
const subOf = async (org = ORG_A) => (await admin.query('SELECT status, past_due_at, failed_notice_at, reminder_at FROM subscriptions WHERE organization_id = $1', [org])).rows[0] as { status: string; past_due_at: Date | null; failed_notice_at: Date | null; reminder_at: Date | null };
/** Mueve hacia atrás el cobro pendiente (simula que pasaron días). */
async function backdate(days: number, org = ORG_A): Promise<void> {
  await admin.query(`UPDATE subscriptions SET past_due_at = past_due_at - make_interval(days => $2) WHERE organization_id = $1`, [org, days]);
  await admin.query(`UPDATE organizations SET payment_due_at = payment_due_at - make_interval(days => $2) WHERE id = $1`, [org, days]);
}

/** Un plan pagado hace un mes (su periodo acaba de vencer) y un cobro de renovación que no pasó ahora. */
async function failedRenewal(org = ORG_A, token = T.alice): Promise<Order> {
  const r = await call('POST', '/platform/plans', T.root, { name: `Pro ${org.slice(-2)}`, price_amount: '29.9', billing_period: 'monthly' });
  const plan = await json<{ id: string }>(r);
  const { order } = await json<{ order: Order }>(await call('POST', '/billing/checkout', token, { item: 'plan', plan_id: plan.id }, { 'idempotency-key': `pago-${randomBytes(4).toString('hex')}` }));
  expect((await deliver([ev('checkout.paid', org, order, { occurred_at: new Date(Date.now() - 31 * DAY).toISOString() })])).status).toBe(200);
  expect((await deliver([ev('subscription.past_due', org, order)])).status).toBe(200);
  return order;
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PAYMENT_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', PAYMENT_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  fake = app.get<FakePaymentProvider>(PAYMENT_PROVIDER);
  mail = app.get<MemoryMailProvider>(MAIL_PROVIDER);
  job = app.get(PaymentDunningJob);
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  fake.checkouts.length = 0;
  fake.cancelled.length = 0;
  mail.paymentFailedOutbox.length = 0;
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  expect((await call('PUT', '/platform/providers/payments/kunfupay/credentials', T.root, { values: { api_key: 'clave-de-prueba-0001', webhook_secret: SECRET } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/payments/active', T.root, { provider: 'kunfupay' })).status).toBe(200);
});

describe('cobro del plan que no pasó', () => {
  it('conserva el acceso 3 días con el aviso; el estado lo ve toda la empresa y solo quien administra puede pagar', async () => {
    await failedRenewal();
    const sub = await subOf();
    expect(sub.status).toBe('past_due');
    expect(sub.past_due_at).not.toBeNull();
    expect((await dueOf())?.getTime()).toBe(sub.past_due_at?.getTime());
    const a = await status(T.alice);
    expect(a).toMatchObject({ paused: false, can_pay: true });
    expect(new Date(a.pause_at!).getTime() - new Date(a.due_since!).getTime()).toBe(3 * DAY);
    expect(await status(T.carol)).toMatchObject({ paused: false, can_pay: false, due_since: a.due_since });
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
    // A↔B: la otra empresa está al día y no ve nada del cobro de A
    expect(await status(T.bob)).toEqual({ due_since: null, pause_at: null, paused: false, reason: null, can_pay: true });
    expect((await call('GET', '/organization/payment-status?organization_id=' + ORG_A, T.bob).then((r) => json<Status>(r))).due_since).toBeNull();
    expect((await call('GET', '/organization/payment-status')).status).toBe(401);
  });

  it('manda el correo el día del fallo y el recordatorio el día 2, una vez cada uno y solo a quien administra la facturación', async () => {
    await failedRenewal();
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(1);
    expect(mail.paymentFailedOutbox[0]).toMatchObject({ to: 'alice@a.test', organizationName: 'Barbería Norte', stage: 'failed', payUrl: 'https://app.ejemplo.test/settings/billing' });
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(1);
    await backdate(2);
    await job.run(new Date());
    expect(mail.paymentFailedOutbox.map((m) => m.stage)).toEqual(['failed', 'reminder']);
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(2);
    const audits = (await admin.query(`SELECT field FROM audit_logs WHERE organization_id = $1 AND entity_type = 'subscription' AND field LIKE 'payment_%' ORDER BY at, id`, [ORG_A])).rows.map((r: { field: string }) => r.field);
    expect(audits).toEqual(['payment_failed_notice', 'payment_reminder']);
  });

  it('si el primer correo no salió a tiempo, el día 2 sale solo el recordatorio; un fallo del correo no se reintenta', async () => {
    await failedRenewal();
    await backdate(2);
    mail.failNext = true;
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(0);
    const sub = await subOf();
    expect(sub.reminder_at).not.toBeNull();
    expect(sub.failed_notice_at).not.toBeNull();
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(0);
  });

  it('pasados los 3 días la cuenta queda en pausa sin borrar nada; «Plan y pagos» sigue abierto; al pagar se reactiva al instante', async () => {
    const order = await failedRenewal();
    await backdate(3);
    const denied = await call('GET', '/ai/credits', T.alice);
    expect(denied.status).toBe(403);
    expect((await json<{ error: { code: string } }>(denied)).error.code).toBe('ACCOUNT_PAUSED');
    expect((await call('GET', '/ai/credits', T.carol)).status).toBe(403);
    expect(await status(T.alice)).toMatchObject({ paused: true, can_pay: true });
    expect((await call('GET', '/billing', T.alice)).status).toBe(200);
    // la otra empresa sigue normal
    expect((await call('GET', '/ai/credits', T.bob)).status).toBe(200);
    // ya en pausa, no se mandan más correos
    await job.run(new Date());
    expect(mail.paymentFailedOutbox).toHaveLength(0);
    // la tarjeta pasa: la suscripción vuelve a estar al día y la cuenta se reactiva en la petición siguiente
    expect((await deliver([ev('subscription.renewed', ORG_A, order, { period_end: new Date(Date.now() + 30 * DAY).toISOString() })])).status).toBe(200);
    expect(await subOf()).toMatchObject({ status: 'active', past_due_at: null, failed_notice_at: null, reminder_at: null });
    expect(await dueOf()).toBeNull();
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
    expect(await status(T.alice)).toMatchObject({ due_since: null, paused: false });
  });

  it('pagar un plan nuevo durante el cobro pendiente cancela en la pasarela la suscripción anterior y quita la pausa', async () => {
    const old = await failedRenewal();
    await backdate(4);
    const plan = await json<{ id: string }>(await call('POST', '/platform/plans', T.root, { name: 'Pro nuevo', price_amount: '19.9', billing_period: 'monthly' }));
    const r = await call('POST', '/billing/checkout', T.alice, { item: 'plan', plan_id: plan.id }, { 'idempotency-key': 'pago-nuevo-0001' });
    expect(r.status).toBe(201);
    const { order } = await json<{ order: Order }>(r);
    expect((await deliver([ev('checkout.paid', ORG_A, order, { subscription_id: 'fake_sub_2' })])).status).toBe(200);
    // se cancela con la sesión de pago de la orden vieja, no con el id de la suscripción
    const ref = (await admin.query('SELECT provider_ref FROM billing_orders WHERE id = $1', [old.id])).rows[0].provider_ref as string;
    expect(ref).toMatch(/^fake_chk_/);
    expect(fake.cancelled).toEqual([ref]);
    expect(await dueOf()).toBeNull();
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
  });

  it('la tarea pone al día la fecha de la empresa si el aviso no alcanzó a hacerlo', async () => {
    await failedRenewal();
    await admin.query('UPDATE organizations SET payment_due_at = NULL WHERE id = $1', [ORG_A]);
    await job.run(new Date());
    expect((await dueOf())?.getTime()).toBe((await subOf()).past_due_at?.getTime());
    // una cancelación sin pagar conserva el cobro pendiente (la pausa sigue hasta pagar)
    await admin.query(`UPDATE subscriptions SET status = 'cancelled' WHERE organization_id = $1`, [ORG_A]);
    await job.run(new Date());
    expect(await dueOf()).not.toBeNull();
  });
});

describe('plan cancelado', () => {
  /** Un plan pagado hace `daysAgo` días y cancelado ese mismo día. */
  async function cancelled(daysAgo: number): Promise<Order> {
    const plan = await json<{ id: string }>(await call('POST', '/platform/plans', T.root, { name: `Can ${randomBytes(3).toString('hex')}`, price_amount: '29.9', billing_period: 'monthly' }));
    const { order } = await json<{ order: Order }>(await call('POST', '/billing/checkout', T.alice, { item: 'plan', plan_id: plan.id }, { 'idempotency-key': `can-${randomBytes(4).toString('hex')}` }));
    const at = new Date(Date.now() - daysAgo * DAY);
    await deliver([ev('checkout.paid', ORG_A, order, { occurred_at: at.toISOString(), period_end: new Date(at.getTime() + 30 * DAY).toISOString() })]);
    await deliver([ev('subscription.cancelled', ORG_A, order, { occurred_at: at.toISOString() })]);
    return order;
  }

  it('conserva el acceso hasta el fin de lo pagado y no manda correos antes', async () => {
    await cancelled(5);
    await job.run(new Date());
    expect(await subOf()).toMatchObject({ status: 'cancelled', past_due_at: null });
    expect(await dueOf()).toBeNull();
    expect(mail.paymentFailedOutbox).toHaveLength(0);
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
  });

  it('al vencer lo pagado da 3 días con los dos correos, luego pausa sin borrar nada, y pagar un plan la reactiva', async () => {
    await cancelled(5);
    // terminó lo pagado hace un momento (la cancelación fue antes)
    await admin.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 minute', updated_at = now() - interval '20 days' WHERE organization_id = $1`, [ORG_A]);
    await job.run(new Date());
    expect(Math.abs((await dueOf())!.getTime() - (Date.now() - 60_000))).toBeLessThan(30_000);
    expect(await status(T.alice)).toMatchObject({ paused: false, reason: 'cancelled' });
    expect((await status(T.bob)).due_since).toBeNull();
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
    await backdate(2);
    await job.run(new Date());
    expect(mail.paymentFailedOutbox.map((m) => [m.stage, m.reason])).toEqual([['failed', 'cancelled'], ['reminder', 'cancelled']]);
    await backdate(1);
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(403);
    expect(await status(T.alice)).toMatchObject({ paused: true, reason: 'cancelled' });
    expect((await call('GET', '/ai/credits', T.bob)).status).toBe(200);
    const plan = await json<{ id: string }>(await call('POST', '/platform/plans', T.root, { name: 'Vuelve', price_amount: '19.9', billing_period: 'monthly' }));
    const { order } = await json<{ order: Order }>(await call('POST', '/billing/checkout', T.alice, { item: 'plan', plan_id: plan.id }, { 'idempotency-key': 'vuelve-0001' }));
    await deliver([ev('checkout.paid', ORG_A, order, { subscription_id: 'fake_sub_9' })]);
    expect(await dueOf()).toBeNull();
    expect((await call('GET', '/ai/credits', T.alice)).status).toBe(200);
    await job.run(new Date());
    expect(await dueOf()).toBeNull();
  });

  it('un pago tardío de una suscripción cancelada extiende lo pagado sin volver a encenderla', async () => {
    const order = await cancelled(5);
    const end = new Date(Date.now() + 60 * DAY);
    await deliver([ev('subscription.renewed', ORG_A, order, { period_end: end.toISOString() })]);
    const [s] = (await admin.query('SELECT status, current_period_end FROM subscriptions WHERE organization_id = $1', [ORG_A])).rows as { status: string; current_period_end: Date }[];
    expect(s!.status).toBe('cancelled');
    expect(s!.current_period_end.getTime()).toBe(end.getTime());
  });

  it('una cancelación que se sabe tarde da los 3 días desde que se supo', async () => {
    await cancelled(45);
    expect(Math.abs((await dueOf())!.getTime() - Date.now())).toBeLessThan(60_000);
    expect(await status(T.alice)).toMatchObject({ paused: false, reason: 'cancelled' });
  });
});

describe('correo de cobro fallido', () => {
  it('escapa el nombre y solo acepta un enlace http(s)', () => {
    const m = paymentFailedMail({ to: 'x@y.test', organizationName: '<b>Norte</b>', stage: 'failed', reason: 'failed', pauseWhen: 'lunes', payUrl: 'https://app.test/settings/billing' });
    expect(m.html).toContain('&lt;b&gt;Norte&lt;/b&gt;');
    expect(m.html).not.toContain('<b>Norte</b>');
    expect(m.text).toContain('https://app.test/settings/billing');
    expect(paymentFailedMail({ to: 'x@y.test', organizationName: 'N', stage: 'reminder', reason: 'failed', pauseWhen: 'lunes', payUrl: null }).subject).toMatch(/^Recordatorio/);
    const c = paymentFailedMail({ to: 'x@y.test', organizationName: 'N', stage: 'failed', reason: 'cancelled', pauseWhen: 'lunes', payUrl: null });
    expect(c.subject).toBe('Terminó el plan de N');
    expect(c.text).not.toContain('No pudimos cobrar');
    expect(() => paymentFailedMail({ to: 'x@y.test', organizationName: 'N', stage: 'failed', reason: 'failed', pauseWhen: 'lunes', payUrl: 'javascript:alert(1)' })).toThrow();
  });
});
