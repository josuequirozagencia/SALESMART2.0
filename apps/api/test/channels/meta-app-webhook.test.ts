// ADR-80 (rebanada 80.2) — La dirección de aviso propia de cada empresa. Rutas públicas cubiertas (el registro de endpoints exige que exista esta suite):
//   GET /v1/channels/meta/webhook/:routeId
//   POST /v1/channels/meta/webhook/:routeId
import 'reflect-metadata';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_APP_SECRET, FAKE_WHATSAPP_TOKEN, WebhookEventsJob } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a',
  bob: 'b0000000-0000-4000-8000-00000000000b',
  root: 'f0000000-0000-4000-8000-0000000000f1',
};
const KEY = randomBytes(32).toString('base64');
const PLATFORM_SECRET = 'app-secret-de-la-plataforma-9f8e7d6c5b4a';
const PLATFORM_TOKEN = 'verify-token-de-la-plataforma-0a1b2c3d4e';
const SECRET_A = `${FAKE_APP_SECRET}-jakilu-AAAA`;
const SECRET_B = `${FAKE_APP_SECRET}-growth-BBBB`;
const PHONE_A = '1090123456789';
const PHONE_A2 = '1090123456781';
const PHONE_B = '1090123456780';
const ANA = '593984217730';
const T0 = 1_760_000_000;

interface Own { webhook_path: string; verify_token: string; verified_at: string | null }
interface Target { url: string; path: string; token: string }

let admin: Client;
let main: INestApplication;
let base = '';
let origin = '';
let hash = '';
let rootToken = '';
let aliceToken = '';
let bobToken = '';
const apps: INestApplication[] = [];
const saved = { ...process.env };

async function start(): Promise<{ app: INestApplication; origin: string }> {
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  const app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return { app, origin: await app.getUrl() };
}

const callAt = (b: string, method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${b}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const call = (method: string, path: string, token?: string, body?: unknown) => callAt(base, method, path, token, body);
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const code = async (r: Response): Promise<string> => ((await r.json()) as { error: { code: string } }).error.code;

// ── Meta: firma y cargas ─────────────────────────────────────────────────────
const sign = (raw: string, secret: string): string => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
interface Msg { phoneId?: string; id?: string; text?: string; ts?: number; statuses?: Array<Record<string, unknown>> }
const change = (o: Msg) => ({ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550006789', phone_number_id: o.phoneId ?? PHONE_A }, contacts: [{ profile: { name: 'Ana Torres' }, wa_id: ANA }], ...(o.statuses ? { statuses: o.statuses } : { messages: [{ from: ANA, id: o.id ?? 'wamid.A1', timestamp: String(o.ts ?? T0), type: 'text', text: { body: o.text ?? 'Hola, quiero una cita' } }] }) } });
const wa = (...list: Msg[]): string => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1234567890123', changes: (list.length ? list : [{}]).map(change) }] });
/** Manda un aviso firmado con `secret` (o con la firma indicada; `null` = sin cabecera). */
const postTo = (url: string, body: string, secret: string, signature?: string | null): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-hub-signature-256': signature ?? sign(body, secret) }) }, body });
const platformUrl = (): string => `${base}/channels/meta/webhook`;
const query = (token: string, over: Record<string, string> = {}): string => `?${new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '1158201444', ...over }).toString()}`;

// ── Base de datos ────────────────────────────────────────────────────────────
const events = async (org: string) => (await admin.query('SELECT phone_number_id, status FROM webhook_events WHERE organization_id = $1 ORDER BY received_at, id', [org])).rows as Array<{ phone_number_id: string; status: string }>;
const allEvents = async () => (await admin.query('SELECT count(*)::int AS n FROM webhook_events')).rows[0].n as number;
const msgs = async (org: string) => (await admin.query('SELECT external_id, body, status FROM messages WHERE organization_id = $1 ORDER BY sent_at, id', [org])).rows as Array<{ external_id: string; body: string; status: string }>;
const appRow = async (org: string) => (await admin.query('SELECT verified_at, credentials_sealed FROM meta_apps WHERE organization_id = $1 AND removed_at IS NULL', [org])).rows[0] as { verified_at: Date | null; credentials_sealed: string };
const verifiedAudits = async (org: string) => (await admin.query(`SELECT source, actor_user_id FROM audit_logs WHERE organization_id = $1 AND entity_type = 'meta_app' AND field = 'verified'`, [org])).rows as Array<{ source: string; actor_user_id: string | null }>;
const runJob = (): Promise<number> => main.get(WebhookEventsJob).run(new Date());

async function seed(): Promise<void> {
  await admin.query('TRUNCATE meta_apps, meta_app_routes, messages, conversations, webhook_events, whatsapp_accounts, channel_accounts, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, platform_audit, provider_credentials, provider_selection, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Jakilu Academy'], [ORG_B, 'client', 'Growth Consulting']] as const) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  for (const [id, email] of [[IDS.alice, 'alice@a.test'], [IDS.bob, 'bob@b.test'], [IDS.root, 'root@plat.test']] as const) await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at) VALUES ($1,$2,$3,'active',now())`, [id, email, hash]);
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
}
async function configurePlatform(): Promise<void> {
  expect((await call('PUT', '/platform/providers/whatsapp_official/meta_cloud/credentials', rootToken, { values: { app_id: '954020204445354', app_secret: PLATFORM_SECRET, verify_token: PLATFORM_TOKEN } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/whatsapp_official/active', rootToken, { provider: 'meta_cloud' })).status).toBe(200);
}
async function connect(token: string, phoneId: string, name: string): Promise<void> {
  expect((await call('POST', '/channels', token, { name, waba_id: '1234567890123', phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN })).status).toBe(201);
}
async function ownApp(token: string, appId: string, secret: string): Promise<Target> {
  const r = await call('PUT', '/channels/meta/app', token, { app_id: appId, app_secret: secret });
  expect(r.status).toBe(200);
  const v = (await r.json()) as Own;
  return { path: v.webhook_path, url: `${origin}${v.webhook_path}`, token: v.verify_token };
}
let A: Target;
let B: Target;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  const s = await start();
  main = s.app;
  origin = s.origin;
  base = `${origin}/v1`;
});
afterAll(async () => { for (const a of apps) await a.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  main.get(PlatformCredentialsReader).invalidate();
  rootToken = await login('root@plat.test');
  aliceToken = await login('alice@a.test');
  bobToken = await login('bob@b.test');
  await configurePlatform();
  await connect(aliceToken, PHONE_A, 'Ventas');
  await connect(aliceToken, PHONE_A2, 'Admisiones');
  await connect(bobToken, PHONE_B, 'Soporte');
  A = await ownApp(aliceToken, '1860900395067844', SECRET_A);
  B = await ownApp(bobToken, '1860900395067845', SECRET_B);
});

describe('verificación de la dirección propia (GET)', () => {
  it('con el token de ESA empresa devuelve el desafío como texto y deja constancia de que Meta la verificó (auditada una vez)', async () => {
    expect((await appRow(ORG_A)).verified_at).toBeNull();
    const r = await fetch(`${A.url}${query(A.token)}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.text()).toBe('1158201444');
    expect((await appRow(ORG_A)).verified_at).not.toBeNull();
    expect((await appRow(ORG_B)).verified_at).toBeNull();
    expect((await fetch(`${A.url}${query(A.token)}`)).status).toBe(200);
    expect(await verifiedAudits(ORG_A)).toEqual([{ source: 'automation', actor_user_id: null }]);
    const seen = (await (await call('GET', '/channels/meta/app', aliceToken)).json()) as { app: Own };
    expect(seen.app.verified_at).not.toBeNull();
  });

  it('un token, un modo o un desafío incorrectos o ausentes responden 403; el token de otra empresa o el de la plataforma no sirven, ni el propio en la ruta de plataforma', async () => {
    const bad = [query('otro-token'), query(A.token, { 'hub.mode': 'unsubscribe' }), `?hub.mode=subscribe&hub.verify_token=${A.token}`, '', query(B.token), query(PLATFORM_TOKEN)];
    for (const q of bad) {
      const r = await fetch(`${A.url}${q}`);
      expect(r.status, q).toBe(403);
      expect(await code(r)).toBe('WEBHOOK_REJECTED');
    }
    expect((await fetch(`${platformUrl()}${query(A.token)}`)).status).toBe(403);
    expect((await appRow(ORG_A)).verified_at).toBeNull();
  });

  it('una dirección que no existe, una que no es un identificador y la de una app quitada responden el mismo 404', async () => {
    const answers: Array<{ status: number; code: string }> = [];
    for (const path of [`/v1/channels/meta/webhook/${randomUUID()}`, '/v1/channels/meta/webhook/no-es-un-id']) {
      const r = await fetch(`${origin}${path}${query(A.token)}`);
      answers.push({ status: r.status, code: await code(r) });
      const p = await postTo(`${origin}${path}`, wa(), SECRET_A);
      answers.push({ status: p.status, code: await code(p) });
    }
    expect((await call('DELETE', '/channels/meta/app', aliceToken)).status).toBe(200);
    const g = await fetch(`${A.url}${query(A.token)}`);
    answers.push({ status: g.status, code: await code(g) });
    const p = await postTo(A.url, wa(), SECRET_A);
    answers.push({ status: p.status, code: await code(p) });
    expect(new Set(answers.map((x) => `${x.status} ${x.code}`))).toEqual(new Set(['404 NOT_FOUND']));
    expect(await allEvents()).toBe(0);
  });

  it('regenerar el token deja sin efecto el anterior', async () => {
    const next = (await (await call('POST', '/channels/meta/app/verify-token', aliceToken)).json()) as Own;
    expect((await fetch(`${A.url}${query(A.token)}`)).status).toBe(403);
    expect((await fetch(`${A.url}${query(next.verify_token)}`)).status).toBe(200);
  });
});

describe('avisos en la dirección propia (POST)', () => {
  it('con la firma del secreto de esa empresa el aviso entra: contacto, conversación y mensaje en SU empresa', async () => {
    const r = await postTo(A.url, wa(), SECRET_A);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(await events(ORG_A)).toEqual([{ phone_number_id: PHONE_A, status: 'pending' }]);
    await runJob();
    expect(await msgs(ORG_A)).toMatchObject([{ external_id: 'wamid.A1', body: 'Hola, quiero una cita' }]);
    expect(await msgs(ORG_B)).toEqual([]);
    expect((await admin.query('SELECT last_event_at FROM whatsapp_accounts WHERE phone_number_id = $1', [PHONE_A])).rows[0].last_event_at).not.toBeNull();
    expect((await admin.query('SELECT last_used_at FROM meta_app_routes WHERE organization_id = $1', [ORG_A])).rows[0].last_used_at).not.toBeNull();
  });

  it('firma equivocada, ausente, de otro secreto o sobre un cuerpo alterado: 403 y no se guarda nada', async () => {
    const body = wa();
    const cases: Array<[string, Promise<Response>]> = [
      ['sin cabecera', postTo(A.url, body, SECRET_A, null)],
      ['basura', postTo(A.url, body, SECRET_A, 'sha256=00')],
      ['secreto de otra empresa', postTo(A.url, body, SECRET_B)],
      ['secreto de la plataforma', postTo(A.url, body, PLATFORM_SECRET)],
      ['cuerpo alterado', postTo(A.url, `${body} `, SECRET_A, sign(body, SECRET_A))],
      ['el secreto de A en la ruta de la plataforma', postTo(platformUrl(), body, SECRET_A)],
      ['el secreto de A en la dirección de B', postTo(B.url, wa({ phoneId: PHONE_B }), SECRET_A)],
    ];
    for (const [label, p] of cases) {
      const r = await p;
      expect(r.status, label).toBe(403);
      const text = await r.text();
      expect(text).toContain('WEBHOOK_REJECTED');
      expect(text).not.toContain(SECRET_A);
    }
    expect(await allEvents()).toBe(0);
  });

  it('A↔B: por la dirección de A, un número de B (o uno desconocido) se ignora y no se guarda; los de A del mismo aviso sí entran', async () => {
    expect((await postTo(A.url, wa({ phoneId: PHONE_B, id: 'wamid.B1' }), SECRET_A)).status).toBe(200);
    expect((await postTo(A.url, wa({ phoneId: '1090999999999', id: 'wamid.X1' }), SECRET_A)).status).toBe(200);
    expect(await allEvents()).toBe(0);
    expect((await postTo(A.url, wa({ phoneId: PHONE_A, id: 'wamid.A1' }, { phoneId: PHONE_B, id: 'wamid.B2' }, { phoneId: PHONE_A2, id: 'wamid.A2' }), SECRET_A)).status).toBe(200);
    expect((await events(ORG_A)).map((e) => e.phone_number_id).sort()).toEqual([PHONE_A, PHONE_A2].sort());
    expect(await events(ORG_B)).toEqual([]);
    await runJob();
    expect((await msgs(ORG_A)).map((m) => m.external_id).sort()).toEqual(['wamid.A1', 'wamid.A2']);
    expect(await msgs(ORG_B)).toEqual([]);
  });

  it('el mismo aviso repetido (también por las dos puertas) cuenta una vez, y los estados fuera de orden no retroceden', async () => {
    const body = wa();
    for (const p of [postTo(A.url, body, SECRET_A), postTo(A.url, body, SECRET_A), postTo(platformUrl(), body, PLATFORM_SECRET)]) expect((await p).status).toBe(200);
    expect(await events(ORG_A)).toHaveLength(1);
    await runJob();
    expect(await msgs(ORG_A)).toHaveLength(1);
    // Un mensaje más antiguo que llega después se guarda en su sitio
    expect((await postTo(A.url, wa({ id: 'wamid.A0', text: 'antes', ts: T0 - 60 }), SECRET_A)).status).toBe(200);
    await runJob();
    expect((await msgs(ORG_A)).map((m) => m.external_id)).toEqual(['wamid.A0', 'wamid.A1']);
    // «leído» llega antes que «entregado»
    await admin.query(`UPDATE messages SET direction = 'out', sender_type = 'human', status = 'sent' WHERE organization_id = $1 AND external_id = 'wamid.A1'`, [ORG_A]);
    for (const status of ['read', 'delivered']) expect((await postTo(A.url, wa({ statuses: [{ id: 'wamid.A1', status, timestamp: String(T0 + 30), recipient_id: ANA }] }), SECRET_A)).status).toBe(200);
    await runJob();
    expect((await msgs(ORG_A)).find((m) => m.external_id === 'wamid.A1')!.status).toBe('read');
  });

  it('un cuerpo que no es JSON (bien firmado) es 400; uno de más de 1 MB, 413', async () => {
    expect((await postTo(A.url, 'esto no es json', SECRET_A)).status).toBe(400);
    expect((await postTo(A.url, JSON.stringify({ x: 'a'.repeat(1_100_000) }), SECRET_A)).status).toBe(413);
    expect(await allEvents()).toBe(0);
  });

  it('una empresa suspendida guarda sus avisos sin procesarlos (como en la ruta de la plataforma)', async () => {
    await admin.query(`UPDATE organizations SET status = 'suspended' WHERE id = $1`, [ORG_A]);
    expect((await postTo(A.url, wa(), SECRET_A)).status).toBe(200);
    await runJob();
    expect(await events(ORG_A)).toEqual([{ phone_number_id: PHONE_A, status: 'pending' }]);
  });

  it('si el sobre guardado ya no se puede abrir, 503 (Meta reintenta) y no se guarda nada', async () => {
    await admin.query(`UPDATE meta_apps SET credentials_sealed = (SELECT credentials_sealed FROM meta_apps WHERE organization_id = $2) WHERE organization_id = $1`, [ORG_A, ORG_B]);
    for (const r of [await postTo(A.url, wa(), SECRET_A), await postTo(A.url, wa(), SECRET_B), await fetch(`${A.url}${query(A.token)}`)]) {
      expect(r.status).toBe(503);
      expect(await code(r)).toBe('WEBHOOK_NOT_CONFIGURED');
    }
    expect(await allEvents()).toBe(0);
  });
});

describe('la ruta de la plataforma no cambia', () => {
  it('sigue recibiendo con el secreto de la plataforma, para quien tiene app propia y para quien no', async () => {
    expect((await postTo(platformUrl(), wa({ phoneId: PHONE_B, id: 'wamid.B1' }), PLATFORM_SECRET)).status).toBe(200);
    expect((await postTo(platformUrl(), wa(), PLATFORM_SECRET)).status).toBe(200);
    expect(await events(ORG_A)).toHaveLength(1);
    expect(await events(ORG_B)).toHaveLength(1);
    const r = await fetch(`${platformUrl()}${query(PLATFORM_TOKEN)}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('1158201444');
  });

  it('sin la app de la plataforma, la ruta de plataforma responde 503 y las direcciones propias siguen funcionando', async () => {
    await call('PUT', '/platform/providers/whatsapp_official/active', rootToken, { provider: null });
    expect((await postTo(platformUrl(), wa(), PLATFORM_SECRET)).status).toBe(503);
    expect((await postTo(A.url, wa(), SECRET_A)).status).toBe(200);
    expect((await fetch(`${A.url}${query(A.token)}`)).status).toBe(200);
  });
});

describe('límite de fallos', () => {
  it('30 fallos en la dirección de una empresa la frenan a ELLA (429); la de otra empresa y la de la plataforma siguen recibiendo', async () => {
    const s = await start();
    const at = (t: Target) => `${s.origin}${t.path}`;
    let last = await postTo(at(A), wa(), 'secreto-mal-pegado');
    for (let i = 0; i < 30; i++) last = await postTo(at(A), wa(), 'secreto-mal-pegado');
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await postTo(at(A), wa(), SECRET_A)).status).toBe(429);
    expect((await postTo(at(B), wa({ phoneId: PHONE_B, id: 'wamid.B1' }), SECRET_B)).status).toBe(200);
    expect((await postTo(`${s.origin}/v1/channels/meta/webhook`, wa(), PLATFORM_SECRET)).status).toBe(200);
  });

  it('las direcciones inventadas van a un cubo aparte: se frenan entre ellas sin tocar a ninguna empresa', async () => {
    const s = await start();
    let last: Response | null = null;
    for (let i = 0; i < 32; i++) last = await postTo(`${s.origin}/v1/channels/meta/webhook/${randomUUID()}`, wa(), SECRET_A);
    expect(last!.status).toBe(429);
    expect((await postTo(`${s.origin}${A.path}`, wa(), SECRET_A)).status).toBe(200);
    expect((await postTo(`${s.origin}/v1/channels/meta/webhook`, wa(), PLATFORM_SECRET)).status).toBe(200);
  });
});
