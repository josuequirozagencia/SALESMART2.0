// v6 fase E — Notificaciones push del navegador (ADR-64). Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/push/config
//   POST /v1/push/status
//   POST /v1/push/subscribe
//   POST /v1/push/unsubscribe
//   POST /v1/push/test
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { io as connectIo, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN, FakeWhatsAppProvider, WHATSAPP_PROVIDER } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { FakePushSender, PUSH_SENDER, PushModule, PushService } from '../../src/modules/push';
import { RealtimeModule, RealtimeService } from '../../src/modules/realtime';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';
import { APP_LOGGER } from '../../src/tokens';
import type { AppLogger } from '../../src/logger';
import { PlatformContext } from '../../src/tenant';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, OpportunitiesModule, ChannelsModule, QueuesModule, InboxModule, RealtimeModule, PushModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // client_admin de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  eve: 'e0000000-0000-4000-8000-0000000000e5', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // client_admin de B
  root: 'f0000000-0000-4000-8000-0000000000f1',
};
const KEY = randomBytes(32).toString('base64');
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): Date => new Date(Date.now() - ms);

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob' | 'root', string>;
let channelA = '';
let channelB = '';
const saved = { ...process.env };

async function start(): Promise<void> {
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER', 'PUSH_PROVIDER', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY, PUSH_PROVIDER: 'fake', VAPID_PUBLIC_KEY: 'A'.repeat(87), VAPID_PRIVATE_KEY: 'B'.repeat(43), VAPID_SUBJECT: 'mailto:push@ejemplo.test' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
}

async function seed(): Promise<void> {
  await admin.query('TRUNCATE push_subscriptions, notifications, message_mentions, scheduled_messages, response_timers, messages, conversation_participants, conversations, webhook_events, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  const orgs: Array<[string, string, string]> = [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']];
  for (const [id, kind, name] of orgs) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  const users: Array<[string, string, string | null]> = [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', null]];
  for (const [id, email, name] of users) await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  const members: Array<[string, string, string]> = [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.eve, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']];
  for (const [u, o, r] of members) await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const ok = async <X,>(r: Response, status = 200): Promise<X> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return json<X>(r);
};
async function connect(token: string, phoneId: string, name: string, waba = '1234567890123'): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: waba, phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}


let seq = 0;
async function mkConv(o: { owner?: string | null; status?: string; org?: string; lastInbound?: Date | null } = {}): Promise<string> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const status = o.status ?? (owner ? 'working' : 'unassigned');
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  return (
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 1, $9) RETURNING id`,
      [org, contact, org === ORG_B ? channelB : channelA, status, owner, owner ? new Date() : null, ago(30 * MIN), o.lastInbound === undefined ? ago(HOUR) : o.lastInbound, phone.slice(1)],
    )
  ).rows[0].id as string;
}
const sender = (): FakePushSender => app.get(PUSH_SENDER, { strict: false }) as FakePushSender;
const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  await start();
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  channelB = await connect(T.bob, '1090123456780', 'Soporte', '1234567890124');
  fake().outbox.length = 0;
  sender().reset();
});


// ═════════════════════════════════════════════════════════════════════════════
const EP_A = 'https://fcm.googleapis.com/fcm/send/dispositivo-de-alicia';
const EP_C = 'https://updates.push.services.mozilla.com/wpush/v2/dispositivo-de-carol';
const EP_E = 'https://web.push.apple.com/dispositivo-de-eva';
const keys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
const sub = (token: string, endpoint: string, show_text = false) => call('POST', '/push/subscribe', token, { endpoint, keys, show_text });
const status = async (token: string, endpoint: string) => ok<{ subscribed: boolean; show_text: boolean }>(await call('POST', '/push/status', token, { endpoint }));
const rows = async (): Promise<Array<{ user_id: string; organization_id: string; endpoint: string; revoked_at: Date | null; show_text: boolean }>> => (await admin.query('SELECT user_id, organization_id, endpoint, revoked_at, show_text FROM push_subscriptions ORDER BY endpoint')).rows;

async function mkInbound(conv: string, o: { text?: string | null; kind?: string; direction?: 'in' | 'out' } = {}): Promise<string> {
  const direction = o.direction ?? 'in';
  return (
    await admin.query(
      `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id`,
      [ORG_A, conv, channelA, direction, direction === 'in' ? 'contact' : 'human', o.kind ?? 'text', o.text === undefined ? 'Hola, ¿tienen cita para mañana?' : o.text, direction === 'in' ? 'received' : 'sent'],
    )
  ).rows[0].id as string;
}
const wait = async (cond: () => boolean, ms = 4000): Promise<void> => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
};
/** Lo que haría el servidor al recibir un mensaje: avisar al tiempo real, que además genera el push. */
const arrives = (conv: string, msg: string): void => app.get(RealtimeService, { strict: false }).touch(ORG_A, conv, { message: { id: msg, kind: 'created' }, inbound: true });

describe('acceso, permisos y aislamiento', () => {
  it('sin sesión 401 y la plataforma 403 en todas las rutas', async () => {
    const routes: Array<[string, string, unknown?]> = [['GET', '/push/config'], ['POST', '/push/status', { endpoint: EP_A }], ['POST', '/push/subscribe', { endpoint: EP_A, keys }], ['POST', '/push/unsubscribe', { endpoint: EP_A }], ['POST', '/push/test']];
    for (const [m, p, b] of routes) {
      expect((await call(m, p, undefined, b)).status, `${m} ${p}`).toBe(401);
      expect((await call(m, p, T.root, b)).status, `${m} ${p} plataforma`).toBe(403);
    }
  });

  it('config: dice si el servidor puede mandar push y entrega la clave pública (nunca la privada)', async () => {
    const c = await ok<{ enabled: boolean; public_key: string | null }>(await call('GET', '/push/config', T.carol));
    expect(c).toEqual({ enabled: true, public_key: 'A'.repeat(87) });
    expect(JSON.stringify(c)).not.toContain('B'.repeat(43));
  });

  it('solo se aceptan direcciones de los servicios de push de los navegadores (anti-SSRF)', async () => {
    for (const endpoint of ['http://fcm.googleapis.com/fcm/send/x', 'https://169.254.169.254/latest/meta-data', 'https://localhost/x', 'https://evil.example.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.test/x', 'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'no-es-una-url']) {
      expect((await sub(T.carol, endpoint)).status, endpoint).toBe(400);
    }
    expect(await rows()).toEqual([]);
    for (const endpoint of [EP_A, EP_C, EP_E, 'https://wns2-par02p.notify.windows.com/w/?token=x']) expect((await sub(T.carol, endpoint)).status, endpoint).toBe(200);
  });

  it('claves mal formadas o campos de más: 400', async () => {
    expect((await call('POST', '/push/subscribe', T.carol, { endpoint: EP_A, keys: { p256dh: 'x!', auth: 'y' } })).status).toBe(400);
    expect((await call('POST', '/push/subscribe', T.carol, { endpoint: EP_A, keys, otra: 1 })).status).toBe(400);
  });

  it('suscribirse, ver el estado, cambiar «mostrar el texto» y darse de baja; la dirección nunca se devuelve', async () => {
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: false, show_text: false });
    const r = await ok<Record<string, unknown>>(await sub(T.carol, EP_C, true));
    expect(r).toEqual({ subscribed: true, show_text: true });
    expect(JSON.stringify(r)).not.toContain('mozilla');
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: true, show_text: true });
    await ok(await sub(T.carol, EP_C, false)); // mismo navegador: se actualiza, no se duplica
    expect((await rows()).filter((x) => x.endpoint === EP_C)).toHaveLength(1);
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: true, show_text: false });
    expect(await ok(await call('POST', '/push/unsubscribe', T.carol, { endpoint: EP_C }))).toEqual({ subscribed: false, show_text: false });
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: false, show_text: false });
    await ok(await sub(T.carol, EP_C)); // volver a activarlo reutiliza la fila
    expect((await rows()).filter((x) => x.endpoint === EP_C)).toHaveLength(1);
    expect((await rows())[0]!.revoked_at).toBeNull();
  });

  it('el navegador de otra persona no se da de baja ni se ve como propio; uno compartido pasa a quien se suscribe', async () => {
    await ok(await sub(T.carol, EP_C));
    expect(await status(T.eve, EP_C)).toEqual({ subscribed: false, show_text: false });
    await ok(await call('POST', '/push/unsubscribe', T.eve, { endpoint: EP_C }));
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: true, show_text: false });
    await ok(await sub(T.eve, EP_C)); // el mismo navegador, ahora de Eva
    expect((await rows()).find((x) => x.endpoint === EP_C)!.user_id).toBe(IDS.eve);
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: false, show_text: false });
  });

  it('A↔B: la misma dirección en otra empresa es otra suscripción; B no ve ni toca la de A', async () => {
    await ok(await sub(T.alice, EP_A, true));
    expect(await status(T.bob, EP_A)).toEqual({ subscribed: false, show_text: false });
    await ok(await call('POST', '/push/unsubscribe', T.bob, { endpoint: EP_A }));
    expect(await status(T.alice, EP_A)).toEqual({ subscribed: true, show_text: true });
    await ok(await sub(T.bob, EP_A));
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(new Set(r.map((x) => x.organization_id))).toEqual(new Set([ORG_A, ORG_B]));
  });
});

describe('aviso de un mensaje entrante', () => {
  it('va al responsable de la conversación y a nadie más; sin mostrar el texto dice solo «Mensaje nuevo»', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C, false));
    await ok(await sub(T.eve, EP_E, true)); // no es la responsable
    await ok(await sub(T.alice, EP_A, true)); // administradora: ve todo, pero hay responsable
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(sender().sent).toHaveLength(1);
    const m = sender().sent[0]!;
    expect(m.endpoint).toBe(EP_C);
    const p = JSON.parse(m.payload) as { title: string; body: string; url: string; conversation_id: string };
    expect(p).toMatchObject({ title: expect.stringMatching(/^Cliente \d+$/) as string, body: 'Mensaje nuevo', url: `/inbox/${conv}`, conversation_id: conv });
    expect(JSON.stringify(p)).not.toContain('mañana');
  });

  it('con «mostrar el texto» lleva el mensaje recortado; un archivo lleva su tipo', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C, true));
    arrives(conv, await mkInbound(conv, { text: 'x'.repeat(300) }));
    await wait(() => sender().sent.length >= 1);
    expect((JSON.parse(sender().sent[0]!.payload) as { body: string }).body).toHaveLength(90);
    arrives(conv, await mkInbound(conv, { text: null, kind: 'image' }));
    await wait(() => sender().sent.length >= 2);
    expect((JSON.parse(sender().sent[1]!.payload) as { body: string }).body).toBe('📷 Foto');
  });

  it('sin responsable avisa a quienes la pueden ver (administración), no a un asesor sin acceso', async () => {
    const conv = await mkConv({ owner: null });
    await ok(await sub(T.alice, EP_A, false));
    await ok(await sub(T.eve, EP_E, false));
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_A]);
  });

  it('un mensaje saliente no genera push, ni una suscripción dada de baja', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C));
    arrives(conv, await mkInbound(conv, { direction: 'out' }));
    await new Promise((r) => setTimeout(r, 800));
    expect(sender().sent).toHaveLength(0);
    await ok(await call('POST', '/push/unsubscribe', T.carol, { endpoint: EP_C }));
    arrives(conv, await mkInbound(conv));
    await new Promise((r) => setTimeout(r, 800));
    expect(sender().sent).toHaveLength(0);
  });

  it('si el servicio de push dice que el navegador ya no existe (410), la suscripción se da de baja', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C));
    sender().results.set(EP_C, 'gone');
    arrives(conv, await mkInbound(conv));
    await wait(() => false, 1200);
    expect((await rows()).find((x) => x.endpoint === EP_C)!.revoked_at).not.toBeNull();
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: false, show_text: false });
  });

  it('A↔B: un mensaje de la empresa A no avisa a las suscripciones de B', async () => {
    const conv = await mkConv({ owner: null });
    await ok(await sub(T.bob, EP_A));
    arrives(conv, await mkInbound(conv));
    await new Promise((r) => setTimeout(r, 800));
    expect(sender().sent).toHaveLength(0);
  });
});

describe('notificación de prueba', () => {
  // El límite (una cada 10 s) vive en memoria del servicio: cada prueba corre «11 s más tarde» que la anterior para no heredarlo
  let skew = 0;
  beforeEach(() => {
    skew += 11_000;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
  });
  afterEach(() => vi.restoreAllMocks());

  it('manda el aviso (con «force») solo a los navegadores de quien la pide, en esta empresa; sin suscripción dice 0 enviados', async () => {
    expect(await ok<{ sent: number; gone: number; failed: number }>(await call('POST', '/push/test', T.alice))).toEqual({ sent: 0, gone: 0, failed: 0 }); // sin suscripción: 0 enviados
    await ok(await sub(T.carol, EP_C));
    await ok(await sub(T.eve, EP_E)); // otra persona: no recibe la de Carolina
    await ok(await sub(T.bob, EP_A)); // otra empresa: tampoco
    expect(await ok<{ sent: number }>(await call('POST', '/push/test', T.carol))).toEqual({ sent: 1, gone: 0, failed: 0 });
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_C]);
    expect(JSON.parse(sender().sent[0]!.payload)).toMatchObject({ title: 'Notificación de prueba', force: true, url: '/settings/notifications' });
  });

  it('una prueba cada 10 s por persona (429 con espera), y otra persona no se ve afectada', async () => {
    await ok(await sub(T.carol, EP_C));
    await ok(await call('POST', '/push/test', T.carol));
    const r = await call('POST', '/push/test', T.carol);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await call('POST', '/push/test', T.eve)).status).toBe(200);
  });

  it('un navegador que ya no existe (410) se da de baja y se cuenta', async () => {
    await ok(await sub(T.carol, EP_C));
    sender().results.set(EP_C, 'gone');
    expect(await ok<{ gone: number }>(await call('POST', '/push/test', T.carol))).toMatchObject({ sent: 0, gone: 1 });
    expect(await status(T.carol, EP_C)).toEqual({ subscribed: false, show_text: false });
  });
});

// ═════════════════════════════════════════════════════════════════════════════ v13 S4.1 — presencia y destinatarios
describe('una notificación por mensaje, solo si no la estás mirando (v13 S4.1)', () => {
  const sockets: Socket[] = [];
  afterEach(() => { for (const s of sockets.splice(0)) s.close(); });
  const origin = (): string => base.replace(/\/v1$/, '');

  /** Una conexión en vivo de `token` que dice qué mira; resuelve cuando el servidor ya la registró. */
  async function watch(token: string, conversationId: string | null, visible = true): Promise<Socket> {
    const s = connectIo(origin(), { path: '/v1/realtime', transports: ['websocket'], reconnection: false, forceNew: true, auth: { token } });
    sockets.push(s);
    await new Promise<void>((resolve, reject) => { s.once('connect', () => resolve()); s.once('connect_error', reject); });
    s.emit('presence', { conversation_id: conversationId, visible });
    await new Promise((r) => setTimeout(r, 150));
    return s;
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 700));

  it('quien la está mirando (pestaña a la vista) no recibe nada; al ocultarla, al abrir otra conversación o con el latido vencido, sí', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    const other = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C, false));
    const s = await watch(T.carol, conv);
    arrives(conv, await mkInbound(conv));
    await settle();
    expect(sender().sent).toHaveLength(0); // la está mirando
    s.emit('presence', { conversation_id: conv, visible: false }); // cambió de pestaña
    await new Promise((r) => setTimeout(r, 150));
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 1);
    expect(sender().sent).toHaveLength(1);
    s.emit('presence', { conversation_id: other, visible: true }); // mira OTRA conversación
    await new Promise((r) => setTimeout(r, 150));
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 2);
    expect(sender().sent).toHaveLength(2);
    s.emit('presence', { conversation_id: conv, visible: true });
    await new Promise((r) => setTimeout(r, 150));
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 25_000); // el último latido ya tiene más de 20 s: ante la duda, se avisa
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 3);
    expect(sender().sent).toHaveLength(3);
  });

  it('un latido mal formado se ignora (no apaga los avisos) y la presencia en otra empresa no cuenta', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C, false));
    const s = await watch(T.carol, null, false);
    for (const bad of [{ conversation_id: 'no-es-un-uuid', visible: true }, { conversation_id: conv, visible: 'si' }, 'hola', null, [conv], { visible: true }]) s.emit('presence', bad);
    await new Promise((r) => setTimeout(r, 200));
    await watch(T.bob, conv); // la de B (otra empresa) mirando el mismo id
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 1);
    expect(sender().sent).toHaveLength(1);
  });

  it('cada mensaje lleva su propia etiqueta (no se reemplazan) y el aviso trae el id del mensaje y ningún teléfono', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.carol, EP_C, true));
    const m1 = await mkInbound(conv, { text: 'Primero' });
    const m2 = await mkInbound(conv, { text: 'Segundo' });
    arrives(conv, m1);
    arrives(conv, m2);
    await wait(() => sender().sent.length >= 2);
    const payloads = sender().sent.map((x) => JSON.parse(x.payload) as { tag: string; message_id: string; title: string; body: string });
    expect(new Set(payloads.map((p) => p.tag))).toEqual(new Set([`msg-${m1}`, `msg-${m2}`]));
    expect(new Set(payloads.map((p) => p.message_id))).toEqual(new Set([m1, m2]));
    expect(JSON.stringify(payloads)).not.toMatch(/\+?5939\d{8}/);
  });

  it('con responsable avisa a él y a los colaboradores vigentes (también los que solo ven), no a un colaborador retirado ni a la administración', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await admin.query(`INSERT INTO conversation_participants(id, organization_id, conversation_id, user_id, permission) VALUES (gen_random_uuid(), $1, $2, $3, 'view')`, [ORG_A, conv, IDS.eve]);
    await ok(await sub(T.carol, EP_C, false));
    await ok(await sub(T.eve, EP_E, false));
    await ok(await sub(T.alice, EP_A, false)); // ve todo, pero hay responsable
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 2);
    await settle();
    expect(sender().sent.map((x) => x.endpoint).sort()).toEqual([EP_C, EP_E].sort());
    sender().sent.length = 0;
    await admin.query(`UPDATE conversation_participants SET revoked_at = now(), revoked_by = $2 WHERE conversation_id = $1`, [conv, IDS.alice]);
    arrives(conv, await mkInbound(conv));
    await wait(() => sender().sent.length >= 1);
    await settle();
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_C]);
  });

  it('sin responsable: los miembros activos del departamento que pueden verla; si ninguno puede, quienes la ven; nunca a quien no puede abrirla', async () => {
    const queue = (await admin.query(`INSERT INTO queues(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
    await admin.query(`INSERT INTO queue_members(organization_id, queue_id, user_id, active) VALUES ($1, $2, $3, true), ($1, $2, $4, false)`, [ORG_A, queue, IDS.eve, IDS.carol]);
    const conv = await mkConv({ owner: null });
    await admin.query(`UPDATE conversations SET queue_id = $2 WHERE id = $1`, [conv, queue]);
    await ok(await sub(T.carol, EP_C, false));
    await ok(await sub(T.eve, EP_E, false));
    await ok(await sub(T.alice, EP_A, false));
    const msg = await mkInbound(conv);
    const push = app.get(PushService, { strict: false });
    // Eva es del departamento y la ve (se le compartió); Carolina está inactiva en él; Alicia (administración) no es del departamento
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.eve, IDS.alice]));
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_E]);
    sender().sent.length = 0;
    // Nadie del departamento puede verla: se avisa a quienes sí la ven
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.alice]));
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_A]);
    sender().sent.length = 0;
    // Un miembro del departamento que la está mirando no recibe el aviso
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.eve, IDS.alice]), new Set([IDS.eve]));
    expect(sender().sent).toHaveLength(0);
  });

  it('A↔B: la presencia, los destinatarios y los avisos no cruzan de empresa', async () => {
    const conv = await mkConv({ owner: IDS.carol });
    await ok(await sub(T.bob, EP_A));
    arrives(conv, await mkInbound(conv));
    await settle();
    expect(sender().sent).toHaveLength(0);
    expect(app.get(RealtimeService, { strict: false }).isWatching(ORG_B, IDS.carol, conv)).toBe(false);
  });
});

describe('aviso de una venta nueva por push (v13 S4.2)', () => {
  it('va solo a las personas indicadas, con vendedor, monto y contacto si eligieron ver el texto; si no, un aviso genérico; con su propia etiqueta', async () => {
    await ok(await sub(T.alice, EP_A, true));
    await ok(await sub(T.carol, EP_C, true)); // asesora: no es destinataria
    await ok(await sub(T.eve, EP_E, false));
    const push = app.get(PushService, { strict: false });
    const run = (recipients: string[]) => TenantContext.run({ organizationId: ORG_A, requestId: 'r' }, () => push.notifySale(recipients.map((userId) => ({ userId, notificationId: 'n-' + userId })), { saleId: 'sale-1', authorId: IDS.alice, seller: 'Carolina Vera', amount: '$120.00', contact: 'Ana Torres' }));
    await run([IDS.alice, IDS.eve]);
    const sent = sender().sent.map((x) => ({ endpoint: x.endpoint, ...(JSON.parse(x.payload) as { title: string; body: string; url: string; tag: string }) }));
    expect(sent.map((x) => x.endpoint).sort()).toEqual([EP_A, EP_E].sort());
    expect(sent.find((x) => x.endpoint === EP_A)).toMatchObject({ title: 'Nueva venta', body: 'Carolina Vera · $120.00 · Ana Torres', url: '/sales', tag: 'sale-sale-1' });
    expect(sent.find((x) => x.endpoint === EP_E)!.body).toBe('Se registró una venta nueva'); // sin «mostrar el texto»: nada de nombres ni montos
    // V27: identificadores para sonar una sola vez, y «propia» solo para quien la registró
    expect(sent.find((x) => x.endpoint === EP_A)).toMatchObject({ kind: 'sale', organization_id: ORG_A, notification_id: 'n-' + IDS.alice, own: true });
    expect(sent.find((x) => x.endpoint === EP_E)).toMatchObject({ notification_id: 'n-' + IDS.eve, own: false });
    sender().sent.length = 0;
    await run([]);
    expect(sender().sent).toHaveLength(0);
  });

  it('A↔B: el aviso de la empresa A no llega a las suscripciones de B ni se da de baja nada ajeno; un navegador que ya no existe (410) se da de baja', async () => {
    await ok(await sub(T.bob, EP_A, true)); // la misma dirección, en la empresa B
    await ok(await sub(T.alice, EP_A, true));
    await ok(await sub(T.alice, EP_E, true));
    sender().results.set(EP_E, 'gone');
    const push = app.get(PushService, { strict: false });
    await TenantContext.run({ organizationId: ORG_A, requestId: 'r' }, () => push.notifySale([{ userId: IDS.alice, notificationId: 'n1' }, { userId: IDS.bob, notificationId: 'n2' }], { saleId: 's', authorId: IDS.carol, seller: 'x', amount: '1', contact: 'y' }));
    expect(sender().sent.map((x) => x.endpoint)).toEqual([EP_A]); // una sola vez: la de Alicia (la de Beto es de la empresa B y no se toca)
    expect((await rows()).find((x) => x.endpoint === EP_E)!.revoked_at).not.toBeNull();
    expect((await rows()).find((x) => x.organization_id === ORG_B)!.revoked_at).toBeNull();
  });
});

describe('registro de cada aviso, sin datos personales (V27)', () => {
  afterEach(() => vi.restoreAllMocks());
  const lines = (spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> => spy.mock.calls.filter((c) => String(c[1]).startsWith('push: aviso')).map((c) => c[0] as Record<string, unknown>);

  it('una línea por mensaje con los conteos y, si no sale nada, el motivo', async () => {
    const info = vi.spyOn(app.get<AppLogger>(APP_LOGGER, { strict: false }), 'info');
    const push = app.get(PushService, { strict: false });
    const conv = await mkConv({ owner: IDS.carol });
    const msg = await mkInbound(conv);
    await push.notifyInbound(ORG_A, conv, msg, new Set());
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.carol]), new Set([IDS.carol]));
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.carol]));
    await ok(await sub(T.carol, EP_C, true));
    await push.notifyInbound(ORG_A, conv, msg, new Set([IDS.carol]));
    expect(lines(info)).toEqual([
      { org_id: ORG_A, conversation_id: conv, message_id: msg, recipients: 0, subscriptions: 0, sent: 0, gone: 0, failed: 0, reason: 'no_recipients' },
      { org_id: ORG_A, conversation_id: conv, message_id: msg, recipients: 0, subscriptions: 0, sent: 0, gone: 0, failed: 0, reason: 'all_watching' },
      { org_id: ORG_A, conversation_id: conv, message_id: msg, recipients: 1, subscriptions: 0, sent: 0, gone: 0, failed: 0, reason: 'no_subscriptions' },
      { org_id: ORG_A, conversation_id: conv, message_id: msg, recipients: 1, subscriptions: 1, sent: 1, gone: 0, failed: 0 },
    ]);
    expect(JSON.stringify(lines(info))).not.toMatch(/Cliente|mañana|mozilla|5939/);
  });

  it('el aviso de venta deja la suya, con los fallos contados y sin vendedor, monto ni cliente', async () => {
    const info = vi.spyOn(app.get<AppLogger>(APP_LOGGER, { strict: false }), 'info');
    await ok(await sub(T.alice, EP_A, true));
    await ok(await sub(T.alice, EP_E, true));
    sender().results.set(EP_E, 'failed');
    await TenantContext.run({ organizationId: ORG_A, requestId: 'r' }, () => app.get(PushService, { strict: false }).notifySale([{ userId: IDS.alice, notificationId: 'n' }], { saleId: 's1', authorId: IDS.carol, seller: 'Carolina Vera', amount: '$9.00', contact: 'Ana Torres' }));
    expect(lines(info)).toEqual([{ org_id: ORG_A, sale_id: 's1', recipients: 1, subscriptions: 2, sent: 1, gone: 0, failed: 1 }]);
    expect(JSON.stringify(lines(info))).not.toMatch(/Carolina|Torres|9\.00|googleapis/);
  });
});

describe('bajas desde fuera de la empresa (V27)', () => {
  it('desde el contexto de otra empresa o de la plataforma, cada empresa da de baja solo lo de esa persona', async () => {
    await ok(await sub(T.alice, EP_A));
    await ok(await sub(T.bob, EP_A));
    await ok(await sub(T.carol, EP_C));
    const push = app.get(PushService, { strict: false });
    await TenantContext.run({ organizationId: ORG_B, requestId: 'r' }, () => push.revokeUserIn(IDS.alice, [ORG_A]));
    expect((await rows()).filter((r) => r.revoked_at === null).map((r) => [r.user_id, r.organization_id]).sort()).toEqual([[IDS.bob, ORG_B], [IDS.carol, ORG_A]].sort());
    await PlatformContext.run({ actorUserId: IDS.root }, () => push.revokeUserIn(IDS.carol, [ORG_A, ORG_B]));
    expect((await rows()).filter((r) => r.revoked_at === null).map((r) => r.user_id)).toEqual([IDS.bob]);
  });
});
