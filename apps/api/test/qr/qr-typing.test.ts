// v34 — Indicador de escribiendo, solo WhatsApp por QR (Evolution/WAHA). No añade rutas nuevas: reutiliza `POST /v1/integrations/qr/webhook/:routeId` (ya cubierta en qr.test.ts) y el
// transporte de tiempo real en `/v1/realtime` (Socket.IO, sin ruta HTTP propia).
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
import { AdsModule } from '../../src/modules/ads';
import { AttachmentsModule } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, WebhookEventsService } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader } from '../../src/modules/platform';
import { QrModule, QR_SESSION, FAKE_QR_KEY, FakeQrSession } from '../../src/modules/qr';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({
  imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, QueuesModule, ChannelsModule, AttachmentsModule, InboxModule, QrModule, AdsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })],
})
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = { platformOrg: '00000000-0000-4000-8000-0000000000f0', alice: 'a0000000-0000-4000-8000-00000000000a', carol: 'c0000000-0000-4000-8000-0000000000c3', eve: 'e0000000-0000-4000-8000-0000000000e5', bob: 'b0000000-0000-4000-8000-00000000000b' };

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
const saved = { ...process.env };
const fake = (): FakeQrSession => app.get(QR_SESSION, { strict: false }) as FakeQrSession;
const sockets: Socket[] = [];

async function seed(): Promise<void> {
  await admin.query('TRUNCATE ad_creatives, webhook_events, message_attachments, messages, conversation_participants, conversations, contact_phones, contacts, qr_accounts, whatsapp_accounts, channel_routes, channel_accounts, queues, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query('TRUNCATE qr_routes');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.eve, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);

interface View { id: string }
const mk = async (token: string, name = 'Chip de ventas'): Promise<View> => {
  const r = await call('POST', '/qr-channels', token, { name });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  return json<View>(r);
};
const instanceOf = async (id: string): Promise<string> => (await admin.query(`SELECT instance_name FROM qr_accounts WHERE channel_account_id = $1`, [id])).rows[0].instance_name as string;
const hookOf = async (id: string): Promise<{ route: string; token: string }> => {
  const u = new URL(fake().instances.get(await instanceOf(id))!.webhookUrl);
  return { route: u.pathname.split('/').pop()!, token: u.searchParams.get('token')! };
};
const post = async (id: string, evt: unknown, over: { route?: string; token?: string | null } = {}) => {
  const h = await hookOf(id);
  const url = `/integrations/qr/webhook/${over.route ?? h.route}${over.token === null ? '' : `?token=${over.token ?? h.token}`}`;
  return call('POST', url, undefined, evt);
};
const SECRETS = { destination: 'http://x/hook?token=TOKEN-SECRETO', apikey: 'APIKEY-DE-LA-INSTANCIA', server_url: 'https://evolution.ejemplo.com', date_time: '2026-10-27T15:00:00.000Z', sender: '593990000001@s.whatsapp.net' };
const evt = (instance: string, event: string, data: unknown) => ({ event, instance, data, ...SECRETS });
const upsert = (instance: string, id: string, message: Record<string, unknown>, who = '593990000002') => evt(instance, 'messages.upsert', { key: { remoteJid: `${who}@s.whatsapp.net`, fromMe: false, id }, pushName: 'Cliente Prueba', status: 'DELIVERY_ACK', message, messageType: Object.keys(message)[0], messageTimestamp: Math.floor(Date.now() / 1000), instanceId: 'i-1', source: 'android' });
const open = async (id: string): Promise<void> => {
  const inst = await instanceOf(id);
  fake().setState(inst, 'open');
  expect((await post(id, evt(inst, 'connection.update', { instance: 'x', wuid: '593990000001@s.whatsapp.net', profileName: 'Negocio', state: 'open', statusReason: 200 }))).status).toBe(200);
};
const runEvents = () => inOrg(ORG_A, async () => app.get(WebhookEventsService).runDue(new Date(Date.now() + 1000), await app.get(OrgDirectoryService).current()));
const convOf = async (id: string) => (await admin.query(`SELECT * FROM conversations WHERE channel_account_id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;

/** Deja una conexión QR abierta con una conversación entrante ya creada (dueño Alicia, dígitos del cliente 593990000002). */
async function ready(owner: string | null = IDS.alice): Promise<{ v: View; conv: string; inst: string }> {
  const v = await mk(T.alice);
  await open(v.id);
  const inst = await instanceOf(v.id);
  await post(v.id, upsert(inst, 'IN-0000000000000001', { conversation: 'Hola' }));
  await runEvents();
  const conv = (await convOf(v.id))!['id'] as string;
  if (owner !== null) await admin.query(`UPDATE conversations SET owner_id = $1, assigned_at = now(), status = 'working' WHERE id = $2`, [owner, conv]);
  return { v, conv, inst };
}

const origin = (): string => base.replace(/\/v1$/, '');
/** Una conexión en vivo de `token`, lista para recibir avisos. */
async function connect(token: string): Promise<Socket> {
  const s = connectIo(origin(), { path: '/v1/realtime', transports: ['websocket'], reconnection: false, forceNew: true, auth: { token } });
  sockets.push(s);
  await new Promise<void>((resolve, reject) => {
    s.once('connect', () => resolve());
    s.once('connect_error', reject);
  });
  return s;
}
const wait = async (fn: () => boolean, ms = 3_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > until) throw new Error('tiempo agotado esperando la condición');
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'QR_PROVIDER', 'WHATSAPP_PROVIDER', 'PROVIDER_CREDENTIALS_KEY']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.com', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', QR_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: randomBytes(32).toString('base64') });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => {
  await app.close();
  await admin.end();
  process.env = saved;
});
beforeEach(async () => {
  await seed();
  fake().reset();
  app.get(OrgDirectoryService).invalidate();
  vi.spyOn(app.get(PlatformCredentialsReader), 'active').mockImplementation((service: string) => Promise.resolve(service === 'whatsapp_qr' ? { provider: 'evolution', values: { base_url: 'https://evolution.ejemplo.com', api_key: FAKE_QR_KEY } } : null));
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test') };
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) s.close();
});

describe('indicador de escribiendo (v34), solo WhatsApp por QR', () => {
  it('el dueño que escribe avisa a WhatsApp («composing») y al dejar de escribir avisa que paró («paused»)', async () => {
    const { conv, inst } = await ready(IDS.alice);
    const s = await connect(T.alice);
    s.emit('typing', { conversation_id: conv, composing: true });
    await wait(() => fake().presences.length >= 1);
    expect(fake().presences[0]).toEqual({ instance: inst, to: '593990000002', state: 'composing' });
    s.emit('typing', { conversation_id: conv, composing: false });
    await wait(() => fake().presences.length >= 2);
    expect(fake().presences[1]).toEqual({ instance: inst, to: '593990000002', state: 'paused' });
  });

  it('un colaborador vigente también puede avisar que escribe, pero quien no es dueño ni colaborador (y no ve todo) no mueve nada', async () => {
    const { conv, inst } = await ready(IDS.alice);
    await admin.query(`INSERT INTO conversation_participants(id, organization_id, conversation_id, user_id, permission) VALUES (gen_random_uuid(), $1, $2, $3, 'reply')`, [ORG_A, conv, IDS.carol]);
    const s1 = await connect(T.carol);
    s1.emit('typing', { conversation_id: conv, composing: true });
    await wait(() => fake().presences.length >= 1);
    expect(fake().presences[0]).toMatchObject({ instance: inst, state: 'composing' });

    const s2 = await connect(T.eve); // asesora de la misma empresa, sin ningún vínculo con la conversación
    s2.emit('typing', { conversation_id: conv, composing: true });
    await new Promise((r) => setTimeout(r, 400));
    expect(fake().presences).toHaveLength(1); // no se sumó nada por Eva
  });

  it('otra empresa (B) no puede hacer de cuenta que escribe en una conversación de A', async () => {
    const { conv } = await ready(IDS.alice);
    const s = await connect(T.bob);
    s.emit('typing', { conversation_id: conv, composing: true });
    await new Promise((r) => setTimeout(r, 400));
    expect(fake().presences).toHaveLength(0);
  });

  it('un segundo «composing» seguido (antes de 6 s) no vuelve a llamar a WhatsApp; «paused» sí sale siempre', async () => {
    const { conv } = await ready(IDS.alice);
    const s = await connect(T.alice);
    s.emit('typing', { conversation_id: conv, composing: true });
    await wait(() => fake().presences.length >= 1);
    s.emit('typing', { conversation_id: conv, composing: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake().presences).toHaveLength(1); // el segundo «sigue escribiendo» no se repitió
    s.emit('typing', { conversation_id: conv, composing: false });
    await wait(() => fake().presences.length >= 2);
    expect(fake().presences[1]!.state).toBe('paused');
  });

  it('un aviso malformado se ignora, sin tumbar el socket ni llamar a WhatsApp', async () => {
    const { conv } = await ready(IDS.alice);
    const s = await connect(T.alice);
    for (const bad of ['hola', null, { conversation_id: 'no-es-un-uuid', composing: true }, { conversation_id: conv, composing: 'si' }, { conversation_id: conv }]) s.emit('typing', bad);
    await new Promise((r) => setTimeout(r, 300));
    expect(fake().presences).toHaveLength(0);
    expect(s.connected).toBe(true);
  });

  it('el contacto escribiendo (webhook presence.update) avisa en vivo a quien puede ver la conversación, y deja de avisar cuando pausa', async () => {
    const { v, conv, inst } = await ready(IDS.alice);
    const s = await connect(T.alice);
    const events: Array<{ conversation_id: string; composing: boolean }> = [];
    s.on('conversation.typing', (body: { data: { conversation_id: string; composing: boolean } }) => events.push(body.data));
    const presence = { event: 'presence.update', instance: inst, data: { id: '593990000002@s.whatsapp.net', presences: { a: { lastKnownPresence: 'composing' } } }, ...SECRETS };
    expect((await post(v.id, presence)).status).toBe(200);
    await wait(() => events.length >= 1);
    expect(events[0]).toEqual({ conversation_id: conv, composing: true });
    const paused = { event: 'presence.update', instance: inst, data: { id: '593990000002@s.whatsapp.net', presences: { a: { lastKnownPresence: 'paused' } } }, ...SECRETS };
    expect((await post(v.id, paused)).status).toBe(200);
    await wait(() => events.length >= 2);
    expect(events[1]).toEqual({ conversation_id: conv, composing: false });
    // un aviso efímero: no queda guardado como mensaje ni como webhook pendiente
    expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_events WHERE channel_account_id = $1`, [v.id])).rows[0].n).toBe(1); // solo el `messages.upsert` de `ready()`
  });

  it('un aviso de presencia de un chat sin conversación conocida no avisa a nadie (y no falla)', async () => {
    const { v, inst } = await ready(IDS.alice);
    const presence = { event: 'presence.update', instance: inst, data: { id: '593990099999@s.whatsapp.net', presences: { a: { lastKnownPresence: 'composing' } } }, ...SECRETS };
    expect((await post(v.id, presence)).status).toBe(200);
  });
});
