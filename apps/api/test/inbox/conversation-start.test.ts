// Escribirle primero a un contacto (ADR-85, fase 2). Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/contacts/:contactId/conversation/start-options
//   GET /v1/contacts/:contactId/conversation/templates
//   POST /v1/contacts/:contactId/conversation/start
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_TEMPLATES, FAKE_WHATSAPP_TOKEN, WHATSAPP_PROVIDER, type FakeWhatsAppProvider } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { startContactBlock, startRule, type StartChannelFacts } from '../../src/modules/inbox/conversation-start-rules';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, TemplatesModule, InboxModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, en «Ventas»
  eve: 'e0000000-0000-4000-8000-0000000000e5', // otra asesora de A, sin departamento
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const HOUR = 3_600_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
let official = '';
let qr = '';
let ghl = '';
let officialB = '';
let sales = '';
let support = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE response_timers, member_permissions, message_templates, message_attachments, messages, conversations, webhook_events, queue_distribution_state, queue_members, qr_accounts, whatsapp_accounts, channel_accounts, queues, channel_routes, meta_events, contact_touch_events, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.eve, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const json = async <X,>(r: Response, status = 200): Promise<X> => {
  const body = await r.text();
  expect(r.status, body).toBe(status);
  return JSON.parse(body) as X;
};
const errorOf = async (r: Response): Promise<{ code: string; message: string }> => ((await r.json()) as { error: { code: string; message: string } }).error;
async function login(email: string): Promise<string> {
  return (await json<{ access_token: string }>(await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' }))).access_token;
}
async function connect(token: string, phoneId: string, name: string, waba = '1234567890123'): Promise<string> {
  return (await json<{ id: string }>(await call('POST', '/channels', token, { name, waba_id: waba, phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN }), 201)).id;
}
const one = async <X = string,>(sqlText: string, params: unknown[] = []): Promise<X> => (await admin.query(sqlText, params)).rows[0] as X;

async function mkQueue(name: string, members: string[] = []): Promise<string> {
  const { id } = await one<{ id: string }>(`INSERT INTO queues(id, organization_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id`, [ORG_A, name]);
  for (const user of members) await admin.query(`INSERT INTO queue_members(organization_id, queue_id, user_id) VALUES ($1, $2, $3)`, [ORG_A, id, user]);
  return id;
}
async function mkChannel(provider: 'evolution' | 'ghl', name: string, queue: string | null): Promise<string> {
  const { id } = await one<{ id: string }>(`INSERT INTO channel_accounts(id, organization_id, provider, is_official, name, queue_id) VALUES (gen_random_uuid(), $1, $2, false, $3, $4) RETURNING id`, [ORG_A, provider, name, queue]);
  if (provider === 'evolution') await admin.query(`INSERT INTO qr_accounts(organization_id, channel_account_id, instance_name, state, first_connected_at) VALUES ($1, $2, $3, 'open', now())`, [ORG_A, id, `fake-open-${randomUUID().slice(0, 8)}`]);
  return id;
}

let seq = 0;
async function mkContact(o: { owner?: string | null; org?: string; consent?: string; phone?: string | null } = {}): Promise<{ id: string; digits: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const phone = o.phone === undefined ? `+59398700${String(seq).padStart(4, '0')}` : o.phone;
  const { id } = await one<{ id: string }>(`INSERT INTO contacts(id, organization_id, name, owner_id, consent, consent_updated_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, CASE WHEN $4 = 'unknown' THEN NULL ELSE now() END) RETURNING id`, [org, `Cliente ${seq}`, o.owner === undefined ? IDS.carol : o.owner, o.consent ?? 'unknown']);
  if (phone) await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, id, phone]);
  return { id, digits: (phone ?? '').slice(1) };
}

interface Conn { id: string; name: string; kind: string; mode: string | null; blocked: string | null; reason: string | null; conversation_id: string | null; department_id: string | null }
interface Options { contact: { phone: string | null; consent: string }; blocked: string | null; blocked_reason: string | null; connections: Conn[]; departments: Array<{ id: string; name: string }> }
const options = async (token: string, contact: string): Promise<Options> => json<Options>(await call('GET', `/contacts/${contact}/conversation/start-options`, token));
const of = (o: Options, id: string): Conn => o.connections.find((c) => c.id === id)!;
const start = (token: string | undefined, contact: string, body: unknown, key: string | null = `k-${randomUUID()}`) => call('POST', `/contacts/${contact}/conversation/start`, token, body, key ? { 'idempotency-key': key } : {});
interface Started { conversation_id: string; message: { id: string; kind: string; text: string | null; status: string; sender_type: string } }
const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;
const conversationRow = (id: string) => one<{ status: string; owner_id: string | null; assignment_source: string; queue_id: string | null; peer_id: string; contact_id: string; last_inbound_at: Date | null; unread_count: number }>(`SELECT * FROM conversations WHERE id = $1`, [id]);
const conversationCount = async (): Promise<number> => Number((await one<{ n: string }>(`SELECT count(*) AS n FROM conversations`)).n);
const templateId = async (channel: string, name = 'bienvenida', language = 'es'): Promise<string> => (await one<{ id: string }>(`SELECT id FROM message_templates WHERE channel_account_id = $1 AND name = $2 AND language = $3`, [channel, name, language])).id;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER', 'QR_PROVIDER', 'STORAGE_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', QR_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test') };
  sales = await mkQueue('Ventas', [IDS.carol]);
  support = await mkQueue('Soporte');
  official = await connect(T.alice, '1090123456789', 'Oficial');
  await admin.query(`UPDATE channel_accounts SET queue_id = $2 WHERE id = $1`, [official, sales]);
  qr = await mkChannel('evolution', 'Chip QR', sales);
  ghl = await mkChannel('ghl', 'GoHighLevel', null);
  officialB = await connect(T.bob, '1090123456780', 'Otra', '1234567890124');
  const f = fake();
  f.templates = [...FAKE_TEMPLATES];
  f.outbox.length = 0;
  await json(await call('POST', `/channels/${official}/templates/sync`, T.alice));
});

describe('reglas puras', () => {
  const facts: StartChannelFacts = { provider: 'evolution', network: null, active: true, sessionOpen: true, departmentId: 'd1', anyDepartment: false, myDepartments: new Set(['d1']), lastInboundAt: null, open: null };
  const now = new Date('2026-12-08T12:00:00Z');

  it('QR: texto libre · oficial: plantilla, y también texto con la ventana abierta · Zernio WhatsApp: siempre plantilla', () => {
    expect(startRule(facts, now)).toMatchObject({ kind: 'qr', mode: 'text', blocked: null });
    expect(startRule({ ...facts, provider: 'meta_cloud' }, now)).toMatchObject({ kind: 'official', mode: 'template' });
    expect(startRule({ ...facts, provider: 'meta_cloud', lastInboundAt: new Date(now.getTime() - HOUR) }, now)).toMatchObject({ mode: 'both' });
    expect(startRule({ ...facts, provider: 'zernio', network: 'whatsapp', lastInboundAt: new Date(now.getTime() - HOUR) }, now)).toMatchObject({ kind: 'whatsapp_social', mode: 'template' });
  });

  it('lo que no se puede, con su motivo; una conversación ya abierta manda sobre todo lo demás', () => {
    expect(startRule({ ...facts, provider: 'ghl' }, now)).toMatchObject({ blocked: 'unsupported' });
    expect(startRule({ ...facts, provider: 'zernio', network: 'instagram' }, now)).toMatchObject({ blocked: 'unsupported' });
    expect(startRule({ ...facts, active: false }, now)).toMatchObject({ blocked: 'disabled' });
    expect(startRule({ ...facts, departmentId: null }, now)).toMatchObject({ blocked: 'not_your_department' });
    expect(startRule({ ...facts, departmentId: null, anyDepartment: true }, now)).toMatchObject({ blocked: null });
    expect(startRule({ ...facts, sessionOpen: false }, now)).toMatchObject({ blocked: 'session_down' });
    expect(startRule({ ...facts, active: false, open: { visible: true } }, now)).toMatchObject({ blocked: 'already_open' });
    expect(startRule({ ...facts, open: { visible: false } }, now)).toMatchObject({ blocked: 'attended' });
    expect(startContactBlock({ consent: 'revoked', phone: '+593987000001' })).toBe('opted_out');
    expect(startContactBlock({ consent: 'unknown', phone: null })).toBe('no_phone');
    expect(startContactBlock({ consent: 'unknown', phone: '+593987000001' })).toBeNull();
  });
});

describe('opciones', () => {
  it('el administrador ve todas las conexiones con lo que se puede en cada una; el asesor solo usa las de sus departamentos', async () => {
    const c = await mkContact();
    const admins = await options(T.alice, c.id);
    expect(admins.blocked).toBeNull();
    expect(of(admins, official)).toMatchObject({ kind: 'official', mode: 'template', blocked: null, department_id: sales });
    expect(of(admins, qr)).toMatchObject({ kind: 'qr', mode: 'text', blocked: null });
    expect(of(admins, ghl)).toMatchObject({ kind: 'other', blocked: 'unsupported' });
    expect(admins.departments.map((d) => d.id).sort()).toEqual([sales, support].sort());
    expect(admins.connections.some((x) => x.id === officialB)).toBe(false);

    await admin.query(`UPDATE channel_accounts SET queue_id = $2 WHERE id = $1`, [qr, support]);
    const carol = await options(T.carol, c.id);
    expect(of(carol, official).blocked).toBeNull();
    expect(of(carol, qr)).toMatchObject({ blocked: 'not_your_department', reason: 'Esta conexión no es de tus departamentos' });
    expect(carol.departments).toEqual([{ id: sales, name: 'Ventas' }]);
    expect((await errorOf(await start(T.carol, c.id, { channel_id: qr, text: 'Hola' }))).code).toBe('CHANNEL_NOT_YOURS');
    expect(await conversationCount()).toBe(0);
  });

  it('sin sesión 401; el asesor ante un contacto ajeno y otra empresa: 404 en las tres rutas', async () => {
    const c = await mkContact({ owner: IDS.carol });
    const routes: Array<[string, string, unknown?]> = [['GET', `/contacts/${c.id}/conversation/start-options`], ['GET', `/contacts/${c.id}/conversation/templates?channel_id=${official}`], ['POST', `/contacts/${c.id}/conversation/start`, { channel_id: qr, text: 'Hola' }]];
    for (const [m, p, b] of routes) {
      expect((await call(m, p, undefined, b, { 'idempotency-key': 'k-12345678' })).status, `${m} ${p}`).toBe(401);
      for (const token of [T.eve, T.bob]) expect((await call(m, p, token, b, { 'idempotency-key': `k-${randomUUID()}` })).status, `${m} ${p}`).toBe(404);
    }
    expect(await conversationCount()).toBe(0);
  });

  it('una empresa no usa la conexión de otra (404) ni sus departamentos', async () => {
    const c = await mkContact({ org: ORG_B, owner: IDS.bob });
    expect((await start(T.bob, c.id, { channel_id: official, template_id: await templateId(official), params: {} })).status).toBe(404);
    expect((await start(T.bob, c.id, { channel_id: qr, text: 'Hola' })).status).toBe(404);
    const r = await start(T.bob, c.id, { channel_id: officialB, queue_id: sales, text: 'Hola' });
    expect(r.status).toBe(409); // sin ventana: antes que el departamento
    expect(await conversationCount()).toBe(0);
  });
});

describe('iniciar', () => {
  it('por QR: crea la conversación asignada a quien la inicia (a mano), con su departamento y el mensaje humano; no pone «Lead», ni toque de anuncio, ni evento a Meta', async () => {
    const c = await mkContact({ owner: null });
    const out = await json<Started>(await start(T.alice, c.id, { channel_id: qr, text: 'Hola, te escribimos de la barbería' }), 201);
    expect(out.message).toMatchObject({ kind: 'text', text: 'Hola, te escribimos de la barbería', sender_type: 'human' });
    expect(['queued', 'sent']).toContain(out.message.status);
    const conv = await conversationRow(out.conversation_id);
    expect(conv).toMatchObject({ status: 'waiting', owner_id: IDS.alice, assignment_source: 'manual', queue_id: sales, peer_id: c.digits, unread_count: 0, last_inbound_at: null });
    // Un contacto sin responsable pasa a quien le escribe
    expect((await one<{ owner_id: string }>(`SELECT owner_id FROM contacts WHERE id = $1`, [c.id])).owner_id).toBe(IDS.alice);
    for (const table of ['contact_tags', 'meta_events', 'contact_touch_events', 'response_timers']) expect(Number((await one<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).n), table).toBe(0);
    const audit = await one<{ new_value: unknown; source: string }>(`SELECT new_value, source FROM audit_logs WHERE entity_type = 'conversation' AND entity_id = $1 AND field = 'owner_id'`, [out.conversation_id]);
    expect(audit).toMatchObject({ new_value: IDS.alice, source: 'manual' });
    expect(JSON.stringify((await admin.query(`SELECT * FROM audit_logs`)).rows)).not.toContain('barbería');
  });

  it('un contacto que ya tiene responsable lo conserva aunque le escriba otra persona', async () => {
    const c = await mkContact({ owner: IDS.carol });
    const out = await json<Started>(await start(T.alice, c.id, { channel_id: qr, text: 'Hola' }), 201);
    expect((await conversationRow(out.conversation_id)).owner_id).toBe(IDS.alice);
    expect((await one<{ owner_id: string }>(`SELECT owner_id FROM contacts WHERE id = $1`, [c.id])).owner_id).toBe(IDS.carol);
  });

  it('por WhatsApp oficial: sin ventana solo plantilla; sale la plantilla con sus datos al teléfono del contacto', async () => {
    const c = await mkContact();
    const text = await start(T.carol, c.id, { channel_id: official, text: 'Hola' });
    expect(await errorOf(text)).toMatchObject({ code: 'WINDOW_CLOSED' });
    expect(await conversationCount()).toBe(0);

    const list = await json<{ items: Array<{ id: string; name: string; sendable: boolean }> }>(await call('GET', `/contacts/${c.id}/conversation/templates?channel_id=${official}`, T.carol));
    expect(list.items.some((t) => t.name === 'bienvenida' && t.sendable)).toBe(true);

    const out = await json<Started>(await start(T.carol, c.id, { channel_id: official, template_id: await templateId(official), params: {} }), 201);
    expect(out.message).toMatchObject({ kind: 'template', status: 'sent' });
    expect(fake().outbox).toHaveLength(1);
    expect(fake().outbox[0]).toMatchObject({ to: c.digits, template: { name: 'bienvenida', language: 'es' } });
  });

  it('con la ventana todavía abierta (una conversación finalizada hace poco) se puede escribir texto libre, y la nueva conserva la ventana', async () => {
    const c = await mkContact();
    const inbound = new Date(Date.now() - 2 * HOUR);
    await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, closed_at, last_inbound_at, last_message_at, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'closed', now(), $4, $4, $5)`, [ORG_A, c.id, official, inbound, c.digits]);
    expect(of(await options(T.carol, c.id), official).mode).toBe('both');
    const out = await json<Started>(await start(T.carol, c.id, { channel_id: official, text: 'Seguimos por aquí' }), 201);
    expect(out.message.status).toBe('sent');
    expect((await conversationRow(out.conversation_id)).last_inbound_at?.getTime()).toBe(inbound.getTime());
  });

  it('no duplica: repetir la misma llave devuelve lo mismo sin enviar; con otra llave dice que ya está abierta', async () => {
    const c = await mkContact();
    const key = `k-${randomUUID()}`;
    const body = { channel_id: official, template_id: await templateId(official), params: {} };
    const first = await json<Started>(await start(T.carol, c.id, body, key), 201);
    const again = await json<Started>(await start(T.carol, c.id, body, key), 200);
    expect(again).toMatchObject({ conversation_id: first.conversation_id, message: { id: first.message.id } });
    expect(await errorOf(await start(T.carol, c.id, body))).toMatchObject({ code: 'CONVERSATION_ALREADY_OPEN' });
    expect(fake().outbox).toHaveLength(1);
    expect(await conversationCount()).toBe(1);
    expect(of(await options(T.carol, c.id), official)).toMatchObject({ blocked: 'already_open', conversation_id: first.conversation_id });
  });

  it('si la conversación abierta la atiende otra persona y no la puedes ver, se explica sin revelar cuál es', async () => {
    const c = await mkContact({ owner: IDS.carol });
    await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now())`, [ORG_A, c.id, qr, IDS.alice]);
    expect(of(await options(T.carol, c.id), qr)).toMatchObject({ blocked: 'attended', conversation_id: null });
    expect(await errorOf(await start(T.carol, c.id, { channel_id: qr, text: 'Hola' }))).toMatchObject({ code: 'CONVERSATION_ATTENDED' });
    expect(await conversationCount()).toBe(1);
  });

  it('dos peticiones a la vez: una sola conversación y un solo mensaje', async () => {
    const c = await mkContact();
    const body = { channel_id: official, template_id: await templateId(official), params: {} };
    const results = await Promise.all([start(T.carol, c.id, body), start(T.carol, c.id, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await conversationCount()).toBe(1);
    expect(fake().outbox).toHaveLength(1);
  });

  it('nunca a quien pidió no ser contactado ni a quien no tiene teléfono, con su explicación', async () => {
    const revoked = await mkContact({ consent: 'revoked' });
    const noPhone = await mkContact({ phone: null });
    expect(await options(T.alice, revoked.id)).toMatchObject({ blocked: 'opted_out' });
    expect(await options(T.alice, noPhone.id)).toMatchObject({ blocked: 'no_phone' });
    expect(await errorOf(await start(T.alice, revoked.id, { channel_id: qr, text: 'Hola' }))).toMatchObject({ code: 'CONTACT_OPTED_OUT' });
    expect(await errorOf(await start(T.alice, noPhone.id, { channel_id: qr, text: 'Hola' }))).toMatchObject({ code: 'CONTACT_NO_PHONE' });
    expect(await conversationCount()).toBe(0);
  });

  it('conexión caída, desactivada o sin escritura primero: no se crea nada', async () => {
    const c = await mkContact();
    await admin.query(`UPDATE qr_accounts SET state = 'closed' WHERE channel_account_id = $1`, [qr]);
    expect(await errorOf(await start(T.alice, c.id, { channel_id: qr, text: 'Hola' }))).toMatchObject({ code: 'QR_SESSION_DOWN' });
    await admin.query(`UPDATE channel_accounts SET status = 'disabled' WHERE id = $1`, [qr]);
    expect(await errorOf(await start(T.alice, c.id, { channel_id: qr, text: 'Hola' }))).toMatchObject({ code: 'CHANNEL_DISABLED' });
    expect(await errorOf(await start(T.alice, c.id, { channel_id: ghl, text: 'Hola' }))).toMatchObject({ code: 'CHANNEL_UNSUPPORTED' });
    expect(await conversationCount()).toBe(0);
  });

  it('valida la petición: llave obligatoria, texto o plantilla (no ambos), plantilla ajena o inexistente y departamento no permitido, sin dejar nada a medias', async () => {
    const c = await mkContact();
    const id = await templateId(official);
    expect((await start(T.carol, c.id, { channel_id: qr, text: 'Hola' }, null)).status).toBe(400);
    expect((await start(T.carol, c.id, { channel_id: qr })).status).toBe(400);
    expect((await start(T.carol, c.id, { channel_id: official, text: 'Hola', template_id: id })).status).toBe(400);
    expect(await errorOf(await start(T.carol, c.id, { channel_id: qr, template_id: id }))).toMatchObject({ code: 'TEMPLATE_UNSUPPORTED' });
    expect((await start(T.carol, c.id, { channel_id: qr, text: 'Hola', queue_id: support })).status).toBe(400);
    expect((await start(T.carol, c.id, { channel_id: official, template_id: randomUUID() })).status).toBe(404);
    expect((await start(T.carol, c.id, { channel_id: official, template_id: id, params: { 'body:9': 'x' } })).status).toBe(400);
    expect(await conversationCount()).toBe(0);
  });
});
