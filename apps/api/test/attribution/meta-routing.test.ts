// ADR-90 — Sucursales de la API de Conversiones: pixel por departamento y mensajería por número. Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/meta/branches
//   POST /v1/meta/branches
//   PATCH /v1/meta/branches/:id
//   POST /v1/meta/branches/:id/test
//   PUT /v1/meta/departments/:id/branch
//   PUT /v1/meta/connections/:id
//   DELETE /v1/meta/connections/:id
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AttributionModule, AttributionService, CapiSendError, CapiSenderService, FakeCapiProvider } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ContactsModule } from '../../src/modules/contacts';
import { OrganizationsModule } from '../../src/modules/organizations';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

/** Como el adaptador real: SIN credenciales de la empresa no envía. */
class CredFake extends FakeCapiProvider {
  override readonly requiresCredentials = true;
}
const fake = new CredFake();

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, AttributionModule.register({ capi: fake }), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const TOKEN_A = 'EAAGm0PX4ZCpsBAalicia0123456789abcdef';
const TOKEN_B = 'EAAGm0PX4ZCpsBAbeto0123456789abcdefgh';
const DATASET_A = '111122223333444';
const DATASET_B = '555566667777888';
const TOKEN_MALL = 'EAAGm0PX4ZCpsBAmall0123456789abcdefgh';
const DATASET_MALL = '999900001111222';
const WABA_MAIN = '100100100100100';
const WABA_MALL = '200200200200200';
const MSG_MAIN = '300300300300300';
const MSG_MALL = '400400400400400';
// Relativo a hoy: Meta no acepta eventos de más de 7 días y el sender también caduca por la hora del hecho (v20)
const NOW = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000);
const DAY = 24 * 60 * 60_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE meta_settings, meta_branches, meta_events, contact_touch_events, ad_creatives, conversations, whatsapp_accounts, channel_accounts, queues, contact_tags, tags, contact_phones, contacts, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);


const run = (org: string, now: Date) => inOrg(org, () => app.get(CapiSenderService).runDue(now));
const due = (): Date => new Date(Math.max(NOW.getTime() + 3 * DAY, Date.now() + 60_000));

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
  fake.sent.length = 0;
  fake.credentials.length = 0;
  fake.verified.length = 0;
  fake.ensured.length = 0;
  fake.rejectedDatasets.clear();
  fake.messagingDatasets.clear();
  fake.messagingDatasets.set(WABA_MAIN, MSG_MAIN);
  fake.messagingDatasets.set(WABA_MALL, MSG_MALL);
  fake.datasetName = 'Pixel de la barbería';
});

interface Branch { id: string; name: string; is_default: boolean; status: string; dataset_id: string | null; token_last4: string | null; last_error: string | null; departments: number; events: { pending: number; attention: number } }
interface Connection { id: string; name: string; provider: string; branch_id: string | null; waba_id: string | null; waba_editable: boolean; messaging_dataset_id: string | null; error: string | null }
interface View { configured: boolean; branches: Branch[]; connections: Connection[]; departments: Array<{ id: string; name: string; branch_id: string | null }> }
interface EventRow { id: string; event_id: string; status: string; target: string; department: { name: string } | null; branch: { name: string } | null; connection: { name: string } | null }

const configure = async (token = T.alice, dataset = DATASET_A, access = TOKEN_A) => {
  const r = await call('PUT', '/meta/settings', token, { dataset_id: dataset, access_token: access, grace_minutes: 0, test_event_code: null, enabled: true });
  expect(r.status).toBe(200);
};
const view = async (token = T.alice) => json<View>(await call('GET', '/meta/branches', token));
const mall = async (token = T.alice, over: Record<string, unknown> = {}) => call('POST', '/meta/branches', token, { name: 'Sucursal Mall', dataset_id: DATASET_MALL, access_token: TOKEN_MALL, ...over });
const mallId = async (): Promise<string> => (await json<View>(await mall())).branches.find((b) => !b.is_default)!.id;
const department = async (name: string, org = ORG_A): Promise<string> => (await admin.query(`INSERT INTO queues(organization_id, id, name) VALUES ($1, gen_random_uuid(), $2) RETURNING id`, [org, name])).rows[0].id as string;
async function channel(provider: 'meta_cloud' | 'waha', name: string, waba?: string, org = ORG_A): Promise<string> {
  const id = (await admin.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), $2, $3) RETURNING id`, [org, provider, name])).rows[0].id as string;
  if (waba) await admin.query(`INSERT INTO whatsapp_accounts(organization_id, channel_account_id, waba_id, phone_number_id) VALUES ($1, $2, $3, $4)`, [org, id, waba, `10${Math.floor(Math.random() * 1e12)}`]);
  return id;
}

let n = 0;
/** Un contacto que llegó por un anuncio a `channelId` (o sin anuncio) y compra en el departamento `queueId`. */
async function sale(channelId: string | null, queueId: string | null, org = ORG_A): Promise<string> {
  n += 1;
  const contactId = (await admin.query(`INSERT INTO contacts(id, organization_id, name, ctwa_cl_id, ctwa_channel_account_id) VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING id`, [org, `Comprador ${n}`, `clid-${n}-${randomUUID()}`, channelId])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contactId, `+59398000${String(n).padStart(4, '0')}`]);
  const r = await inOrg(org, () => app.get(Database).withTenant((tx) => app.get(AttributionService).onSaleTagSet(tx, { contactId, saleId: randomUUID(), amount: 50, currency: 'USD', queueId }, NOW)));
  return r.eventId;
}
/** Un registro por formulario web: es lo único que va al PIXEL. */
async function webLead(queueId: string | null, org = ORG_A): Promise<string> {
  n += 1;
  const contactId = (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id`, [org, `Registro ${n}`])).rows[0].id as string;
  const eventId = `lead:form:${randomUUID()}`;
  await inOrg(org, () => app.get(Database).withTenant((tx) => app.get(AttributionService).onFormLead(tx, { contactId, eventId, phone: `+59398100${String(n).padStart(4, '0')}`, email: null, fbc: null, fbp: null, ip: null, userAgent: null, sourceUrl: null, formName: 'Inscripción', queueId, mark: true, registration: false }, NOW)));
  return eventId;
}
const flush = () => run(ORG_A, due());
const ready = () => admin.query(`UPDATE meta_events SET send_after = $1 WHERE status = 'pending'`, [NOW]);
const sentTo = (eventId: string) => {
  const i = fake.sent.findIndex((e) => e.eventId === eventId);
  if (i < 0) return null;
  const user = (fake.sent[i]!.payload as { user_data?: Record<string, unknown> }).user_data ?? {};
  return { dataset: fake.credentials[i]!.datasetId, token: fake.credentials[i]!.accessToken, waba: (user['whatsapp_business_account_id'] as string | undefined) ?? null };
};
const eventRow = async (eventId: string) => (await admin.query(`SELECT status, attempts, branch_id, channel_account_id, queue_id, last_error FROM meta_events WHERE event_id = $1`, [eventId])).rows[0] as { status: string; attempts: number; branch_id: string | null; channel_account_id: string | null; queue_id: string | null; last_error: string | null };

describe('sucursales · permisos, aislamiento y guardado', () => {
  it('GET /v1/meta/branches: sin sesión 401, una asesora 403; cada empresa ve solo lo suyo y B no puede tocar nada de A', async () => {
    await configure();
    const branch = await mallId();
    const dept = await department('Ventas Mall');
    const ch = await channel('waha', 'QR Mall');
    expect((await call('GET', '/meta/branches')).status).toBe(401);
    expect((await call('GET', '/meta/branches', T.carol)).status).toBe(403);
    expect((await call('PUT', `/meta/departments/${dept}/branch`, T.carol, { branch_id: branch })).status).toBe(403);
    const b = await view(T.bob);
    expect(b).toMatchObject({ configured: false, branches: [], connections: [], departments: [] });
    await configure(T.bob, DATASET_B, TOKEN_B);
    for (const [method, path, body] of [
      ['PATCH', `/meta/branches/${branch}`, { name: 'Otra' }],
      ['POST', `/meta/branches/${branch}/test`, undefined],
      ['PUT', `/meta/departments/${dept}/branch`, { branch_id: null }],
      ['PUT', `/meta/connections/${ch}`, { branch_id: null, waba_id: WABA_MALL }],
      ['DELETE', `/meta/connections/${ch}`, undefined],
    ] as const) {
      expect((await call(method, path, T.bob, body)).status, `${method} ${path}`).toBe(404);
    }
    // Tampoco puede colgar un departamento suyo de una sucursal de A
    const mine = await department('Ventas Luna', ORG_B);
    expect((await call('PUT', `/meta/departments/${mine}/branch`, T.bob, { branch_id: branch })).status).toBe(404);
  });

  it('crear: exige la conexión de la empresa, comprueba con Meta, no devuelve ni guarda en claro el token y no repite nombre', async () => {
    const early = await mall();
    expect([early.status, await code(early)]).toEqual([409, 'META_NOT_CONFIGURED']);
    await configure();
    const res = await mall();
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(TOKEN_MALL);
    const v = JSON.parse(text) as View;
    expect(v.branches.map((b) => [b.name, b.is_default, b.dataset_id, b.token_last4])).toEqual([['Por omisión', true, DATASET_A, TOKEN_A.slice(-4)], ['Sucursal Mall', false, DATASET_MALL, TOKEN_MALL.slice(-4)]]);
    expect(fake.verified.at(-1)).toMatchObject({ datasetId: DATASET_MALL, accessToken: TOKEN_MALL });
    const dump = (await admin.query(`SELECT (SELECT string_agg(credentials_sealed, ' ') FROM meta_branches) AS sealed, (SELECT string_agg(coalesce(old_value::text,'') || coalesce(new_value::text,''), ' ') FROM audit_logs) AS audit`)).rows[0] as { sealed: string; audit: string };
    expect(dump.sealed).not.toContain(TOKEN_MALL);
    expect(dump.audit).not.toContain(TOKEN_MALL);
    const twin = await mall(T.alice, { name: 'sucursal mall' });
    expect([twin.status, await code(twin)]).toEqual([409, 'BRANCH_NAME_TAKEN']);
  });

  it('la sucursal por omisión solo cambia de nombre aquí; cambiar de dataset en otra exige su token', async () => {
    await configure();
    const id = await mallId();
    const def = (await view()).branches.find((b) => b.is_default)!;
    const pixel = await call('PATCH', `/meta/branches/${def.id}`, T.alice, { dataset_id: DATASET_MALL, access_token: TOKEN_MALL });
    expect([pixel.status, await code(pixel)]).toEqual([409, 'DEFAULT_BRANCH']);
    expect((await call('PATCH', `/meta/branches/${def.id}`, T.alice, { name: 'Matriz' })).status).toBe(200);
    expect((await call('PATCH', `/meta/branches/${id}`, T.alice, { dataset_id: '123456789012' })).status).toBe(400);
    expect((await call('PATCH', `/meta/branches/${id}`, T.alice, { name: 'Mall Plaza', test_event_code: 'TEST1' })).status).toBe(200);
    expect((await view()).branches.map((b) => b.name)).toEqual(['Matriz', 'Mall Plaza']);
  });
});

describe('el pixel lo decide el departamento', () => {
  it('PUT /v1/meta/departments/:id/branch: el registro web de cada departamento sale a SU pixel; sin asignar o con la sucursal desactivada, al de la empresa', async () => {
    await configure();
    const id = await mallId();
    const [matriz, plaza] = [await department('Matriz'), await department('Plaza')];
    const assigned = await json<View>(await call('PUT', `/meta/departments/${plaza}/branch`, T.alice, { branch_id: id }));
    expect(assigned.departments).toEqual([{ id: matriz, name: 'Matriz', branch_id: assigned.branches[0]!.id }, { id: plaza, name: 'Plaza', branch_id: id }]);
    expect(assigned.branches.map((b) => b.departments)).toEqual([1, 1]);

    const [a, b] = [await webLead(matriz), await webLead(plaza)];
    await ready();
    await flush();
    expect(sentTo(a)).toEqual({ dataset: DATASET_A, token: TOKEN_A, waba: null });
    expect(sentTo(b)).toEqual({ dataset: DATASET_MALL, token: TOKEN_MALL, waba: null });
    expect((await eventRow(b)).branch_id).toBe(id);

    expect((await call('PATCH', `/meta/branches/${id}`, T.alice, { status: 'inactive' })).status).toBe(200);
    const off = await call('PUT', `/meta/departments/${matriz}/branch`, T.alice, { branch_id: id });
    expect([off.status, await code(off)]).toEqual([409, 'BRANCH_INACTIVE']);
    const c = await webLead(plaza);
    await ready();
    await flush();
    expect(sentTo(c)!.dataset).toBe(DATASET_A);
  });
});

describe('la mensajería la decide el número, no el departamento', () => {
  it('PUT /v1/meta/connections/:id: dos números con cuentas distintas nunca se mezclan, aunque el departamento sea de otra sucursal', async () => {
    await configure();
    const id = await mallId();
    const official = await channel('meta_cloud', 'Oficial matriz', WABA_MAIN);
    const qr = await channel('waha', 'QR Mall');
    const dept = await department('Matriz'); // usa el pixel de la sucursal por omisión

    expect((await call('PUT', `/meta/connections/${official}`, T.alice, { branch_id: null })).status).toBe(200);
    const v = await json<View>(await call('PUT', `/meta/connections/${qr}`, T.alice, { branch_id: id, waba_id: WABA_MALL }));
    expect(v.connections.map((c) => [c.name, c.waba_id, c.waba_editable, c.messaging_dataset_id])).toEqual([['Oficial matriz', WABA_MAIN, false, MSG_MAIN], ['QR Mall', WABA_MALL, true, MSG_MALL]]);
    // Cada dataset se pidió con el token de la sucursal de ese número
    expect(fake.ensured.map((e) => [e.wabaId, e.credentials.accessToken])).toEqual([[WABA_MAIN, TOKEN_A], [WABA_MALL, TOKEN_MALL]]);

    const [a, b] = [await sale(official, dept), await sale(qr, dept)];
    await ready();
    await flush();
    expect(sentTo(a)).toEqual({ dataset: MSG_MAIN, token: TOKEN_A, waba: WABA_MAIN });
    expect(sentTo(b)).toEqual({ dataset: MSG_MALL, token: TOKEN_MALL, waba: WABA_MALL });
    expect(await eventRow(b)).toMatchObject({ branch_id: id, channel_account_id: qr, queue_id: dept });

    const rows = (await json<{ items: EventRow[] }>(await call('GET', '/meta/events', T.alice))).items;
    expect(rows.find((e) => e.event_id === b)).toMatchObject({ target: 'messaging', department: { name: 'Matriz' }, branch: { name: 'Sucursal Mall' }, connection: { name: 'QR Mall' } });
  });

  it('el clic manda sobre el último número del contacto; DELETE deja el número como antes (la mensajería de la empresa)', async () => {
    await configure();
    await admin.query(`UPDATE meta_settings SET waba_id = $1, messaging_dataset_id = $2`, [WABA_MAIN, MSG_MAIN]);
    const id = await mallId();
    const qr = await channel('waha', 'QR Mall');
    const other = await channel('waha', 'QR otro');
    await call('PUT', `/meta/connections/${qr}`, T.alice, { branch_id: id, waba_id: WABA_MALL });
    const eventId = await sale(other, null);
    const clid = (await admin.query(`SELECT payload->'user_data'->>'ctwa_clid' AS c, contact_id FROM meta_events WHERE event_id = $1`, [eventId])).rows[0] as { c: string; contact_id: string };
    await admin.query(`INSERT INTO contact_touch_events(organization_id, id, contact_id, occurred_at, kind, source, ctwa_clid, channel_account_id) VALUES ($1, gen_random_uuid(), $2, now(), 'ad_click', 'meta_ctwa', $3, $4)`, [ORG_A, clid.contact_id, clid.c, qr]);
    await ready();
    await flush();
    expect(sentTo(eventId)).toEqual({ dataset: MSG_MALL, token: TOKEN_MALL, waba: WABA_MALL });

    expect((await call('DELETE', `/meta/connections/${qr}`, T.alice)).status).toBe(200);
    const after = await sale(qr, null);
    await ready();
    await flush();
    expect(sentTo(after)).toEqual({ dataset: MSG_MAIN, token: TOKEN_A, waba: WABA_MAIN });
  });

  it('el número oficial no admite otra cuenta, a un QR hay que escribírsela, y si Meta no da el dataset no se guarda nada', async () => {
    await configure();
    const official = await channel('meta_cloud', 'Oficial', WABA_MAIN);
    const qr = await channel('waha', 'QR');
    expect((await call('PUT', `/meta/connections/${official}`, T.alice, { branch_id: null, waba_id: WABA_MALL })).status).toBe(400);
    expect((await call('PUT', `/meta/connections/${qr}`, T.alice, { branch_id: null })).status).toBe(400);
    fake.failNextEnsure(new CapiSendError('Meta no permite esa cuenta', false, true));
    const no = await call('PUT', `/meta/connections/${qr}`, T.alice, { branch_id: null, waba_id: WABA_MALL });
    expect(no.status).toBe(400);
    expect((await view()).connections.find((c) => c.id === qr)).toMatchObject({ waba_id: null, messaging_dataset_id: null });
    const ghl = (await admin.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), 'ghl', 'GoHighLevel') RETURNING id`, [ORG_A])).rows[0].id as string;
    expect((await call('PUT', `/meta/connections/${ghl}`, T.alice, { branch_id: null, waba_id: WABA_MALL })).status).toBe(404);
  });
});

describe('una sucursal mal configurada no frena a las demás', () => {
  it('POST /v1/meta/branches/:id/test y el envío: se bloquea solo su destino, sus demás eventos esperan sin gastar intentos y al corregir salen', async () => {
    await configure();
    const id = await mallId();
    const dept = await department('Plaza');
    await call('PUT', `/meta/departments/${dept}/branch`, T.alice, { branch_id: id });
    fake.rejectedDatasets.add(DATASET_MALL);
    const [m1, m2] = [await webLead(dept), await webLead(dept)];
    const ok = await webLead(null);
    await ready();
    await flush();
    expect(sentTo(ok)!.dataset).toBe(DATASET_A);
    const states = [await eventRow(m1), await eventRow(m2)];
    expect(states.map((s) => s.status).sort()).toEqual(['blocked', 'pending']);
    expect(states.find((s) => s.status === 'pending')!.attempts).toBe(0);
    const v = await view();
    expect(v.branches.map((b) => [b.name, b.last_error !== null, b.events])).toEqual([
      ['Por omisión', false, { pending: 0, attention: 0 }],
      ['Sucursal Mall', true, { pending: 1, attention: 1 }],
    ]);

    fake.rejectedDatasets.clear();
    const tested = await json<{ ok: boolean; checks: Array<{ label: string; ok: boolean }> }>(await call('POST', `/meta/branches/${id}/test`, T.alice));
    expect(tested).toMatchObject({ ok: true, checks: [{ label: 'Pixel', ok: true }] });
    expect((await view()).branches[1]!.last_error).toBeNull();
    expect((await call('POST', '/meta/events/retry-all', T.alice)).status).toBe(200);
    await ready();
    await flush();
    expect([sentTo(m1)!.dataset, sentTo(m2)!.dataset]).toEqual([DATASET_MALL, DATASET_MALL]);
  });

  it('el rechazo de la mensajería de un número queda anotado en ese número y el resto sale', async () => {
    await configure();
    const official = await channel('meta_cloud', 'Oficial', WABA_MAIN);
    const qr = await channel('waha', 'QR');
    await call('PUT', `/meta/connections/${official}`, T.alice, { branch_id: null });
    await call('PUT', `/meta/connections/${qr}`, T.alice, { branch_id: null, waba_id: WABA_MALL });
    fake.rejectedDatasets.add(MSG_MALL);
    const bad = await sale(qr, null);
    const good = await sale(official, null);
    await ready();
    await flush();
    expect((await eventRow(bad)).status).toBe('blocked');
    expect((await eventRow(good)).status).toBe('sent');
    const v = await view();
    expect(v.connections.map((c) => [c.name, c.error !== null])).toEqual([['Oficial', false], ['QR', true]]);
    expect(v.branches[0]!.last_error).toBeNull(); // el rechazo de un número no marca a toda la sucursal

    // Uno de la empresa sí se ve en la tarjeta «Por omisión»
    fake.rejectedDatasets.add(DATASET_A);
    await webLead(null);
    await ready();
    await flush();
    expect((await view()).branches[0]!.last_error).toContain('credenciales');
  });
});

describe('el Lead de quien no trae clic de anuncio (2026-12-29)', () => {
  const mk = async (token: string, body: Record<string, unknown>) => (await json<{ id: string }>(await call('POST', '/contacts', token, body))).id;
  const lead = async (token: string, id: string, method: 'PUT' | 'DELETE' = 'PUT') => (await json<{ event: string }>(await call(method, `/contacts/${id}/lead`, token))).event;
  const option = (token: string, on: boolean) => call('PUT', '/meta/settings', token, { dataset_id: DATASET_A, grace_minutes: 0, test_event_code: null, enabled: true, lead_without_click: on });

  it('apagado se omite; encendido sale al pixel como conversión de chat, con teléfono y correo con huella; encenderlo rescata a quien se omitió y la otra empresa no cambia', async () => {
    await configure();
    await configure(T.bob, DATASET_B, TOKEN_B);
    expect(await json(await call('GET', '/meta/settings', T.alice))).toMatchObject({ lead_without_click: false });
    const id = await mk(T.alice, { name: 'De la página', phones: ['+593984217731'], email: 'Ana@Example.com' });
    expect(await lead(T.alice, id)).toBe('skipped');
    expect((await option(T.carol, true)).status).toBe(403); // una asesora no cambia esto
    expect((await option(T.alice, true)).status).toBe(200);
    expect(await json(await call('GET', '/meta/settings', T.alice))).toMatchObject({ lead_without_click: true });
    await configure(); // guardar otra cosa sin nombrar la opción no la apaga
    expect(await json(await call('GET', '/meta/settings', T.alice))).toMatchObject({ lead_without_click: true });

    await lead(T.alice, id, 'DELETE');
    expect(await lead(T.alice, id)).toBe('queued');
    const row = (await admin.query(`SELECT status, last_error, payload FROM meta_events WHERE event_id = $1`, [`lead-tag:${id}`])).rows[0] as { payload: Record<string, unknown> };
    expect(row).toMatchObject({ status: 'pending', last_error: null, payload: { event_name: 'Lead', action_source: 'chat', user_data: { ph: [expect.stringMatching(/^[0-9a-f]{64}$/)], em: [expect.stringMatching(/^[0-9a-f]{64}$/)] } } });
    expect(JSON.stringify(row.payload).toLowerCase()).not.toMatch(/ana@|984217731/);
    expect(await flush()).toBe(1);
    expect(sentTo(`lead-tag:${id}`)).toMatchObject({ dataset: DATASET_A, waba: null });
    expect(fake.sent[0]!.payload).toMatchObject({ event_name: 'Lead', action_source: 'chat' });

    // Sin teléfono ni correo no hay con qué buscar a la persona
    expect(await lead(T.alice, await mk(T.alice, { name: 'Sin datos' }))).toBe('skipped');
    expect(await lead(T.bob, await mk(T.bob, { name: 'De B', phones: ['+593984217732'] }))).toBe('skipped');
  });
});
