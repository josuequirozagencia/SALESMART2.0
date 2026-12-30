// M9.6 — WhatsApp por QR (ADR-54/ADR-31): conexiones, webhook de Evolution, medios, envío con pausa mínima y sesión caída, latido. Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/qr-channels
//   POST /v1/qr-channels
//   GET /v1/qr-channels/:id
//   POST /v1/qr-channels/:id/qr
//   POST /v1/qr-channels/:id/disconnect
//   PATCH /v1/qr-channels/:id
//   DELETE /v1/qr-channels/:id
//   POST /v1/qr-channels/:id/catch-up
//   POST /v1/qr-channels/:id/switch-provider
//   GET /v1/ads/creatives
//   POST /v1/integrations/qr/webhook/:routeId
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AdsModule } from '../../src/modules/ads';
import { AttachmentsModule, AttachmentsService, InboundMediaService, StorageGateway } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, WebhookEventsService } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, OutboundDispatcher } from '../../src/modules/inbox';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader } from '../../src/modules/platform';
import { AdBackfillJob, AdBackfillService, QrCatchUpJob, QrCatchUpService, QrHeartbeatJob, QrModule, QR_SESSION, FAKE_QR_KEY, FakeQrSession, MAX_QR_CHANNELS, QrSessionError, autoWindowStart, withKnownPhones } from '../../src/modules/qr';
import { DomainEventBus } from '../../src/modules/events';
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
const IDS = { platformOrg: '00000000-0000-4000-8000-0000000000f0', alice: 'a0000000-0000-4000-8000-00000000000a', carol: 'c0000000-0000-4000-8000-0000000000c3', bob: 'b0000000-0000-4000-8000-00000000000b' };
const HOUR = 3_600_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob', string>;
const saved = { ...process.env };
const fake = (): FakeQrSession => app.get(QR_SESSION, { strict: false }) as FakeQrSession;

async function seed(): Promise<void> {
  await admin.query('TRUNCATE ad_creatives, webhook_events, message_attachments, messages, conversations, contact_phones, contacts, qr_accounts, whatsapp_accounts, channel_routes, channel_accounts, queues, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query('TRUNCATE qr_routes');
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
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);

interface View { id: string; provider: string; is_official: boolean; name: string; state: string; phone: string | null; profile_name: string | null; down_since: string | null; last_error: string | null }
const mk = async (token: string, name = 'Chip de ventas'): Promise<View> => {
  const r = await call('POST', '/qr-channels', token, { name });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  return json<View>(r);
};
const instanceOf = async (id: string): Promise<string> => (await admin.query(`SELECT instance_name FROM qr_accounts WHERE channel_account_id = $1`, [id])).rows[0].instance_name as string;
/** La dirección del webhook que se le dio a Evolution (la única vez que existe el token en claro). */
const hookOf = async (id: string): Promise<{ route: string; token: string }> => {
  const u = new URL(fake().instances.get(await instanceOf(id))!.webhookUrl);
  return { route: u.pathname.split('/').pop()!, token: u.searchParams.get('token')! };
};
const post = async (id: string, evt: Record<string, unknown>, over: { route?: string; token?: string | null } = {}): Promise<Response> => {
  const h = await hookOf(id);
  const url = `/integrations/qr/webhook/${over.route ?? h.route}${over.token === null ? '' : `?token=${over.token ?? h.token}`}`;
  return call('POST', url, undefined, evt);
};
const SECRETS = { destination: 'http://x/hook?token=TOKEN-SECRETO', apikey: 'APIKEY-DE-LA-INSTANCIA', server_url: 'https://evolution.ejemplo.com', date_time: '2026-10-27T15:00:00.000Z', sender: '593990000001@s.whatsapp.net' };
const evt = (instance: string, event: string, data: unknown) => ({ event, instance, data, ...SECRETS });
const upsert = (instance: string, id: string, message: Record<string, unknown>, who = '593990000002') => evt(instance, 'messages.upsert', { key: { remoteJid: `${who}@s.whatsapp.net`, remoteJidAlt: `${who}@s.whatsapp.net`, fromMe: false, id, participant: '', addressingMode: 'lid' }, pushName: 'Cliente Prueba', status: 'DELIVERY_ACK', message, messageType: Object.keys(message)[0], messageTimestamp: Math.floor(Date.now() / 1000), instanceId: 'i-1', source: 'android' });
const open = async (id: string): Promise<void> => {
  const inst = await instanceOf(id);
  fake().setState(inst, 'open'); // en WhatsApp la sesión quedó abierta: Evolution responde «open» cuando se le pregunta
  expect((await post(id, evt(inst, 'connection.update', { instance: 'x', wuid: '593990000001@s.whatsapp.net', profileName: 'Negocio', state: 'open', statusReason: 200 }))).status).toBe(200);
};
/** Procesa los avisos como si hubieran pasado `ms` milisegundos (los reintentos de espera y la ventana del eco dependen de la hora). */
const runEventsAt = (ms: number, org = ORG_A) => inOrg(org, async () => app.get(WebhookEventsService).runDue(new Date(Date.now() + ms), await app.get(OrgDirectoryService).current()));
const runEvents = (org = ORG_A) => inOrg(org, async () => app.get(WebhookEventsService).runDue(new Date(Date.now() + 1000), await app.get(OrgDirectoryService).current()));
const qrRow = async (id: string) => (await admin.query(`SELECT * FROM qr_accounts WHERE channel_account_id = $1`, [id])).rows[0] as Record<string, unknown>;
const convOf = async (id: string) => (await admin.query(`SELECT * FROM conversations WHERE channel_account_id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;

/** Un mensaje saliente en cola en la conversación (como lo deja el Inbox). */
async function queueOut(conv: string, channel: string, body: string | null, over: { kind?: string; sentAt?: Date } = {}): Promise<string> {
  const r = await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, attempts, next_attempt_at) VALUES (gen_random_uuid(), $1, $2, $3, 'out', 'human', $4, $5, 'queued', $6, 0, $6) RETURNING id`, [ORG_A, conv, channel, over.kind ?? 'text', body, over.sentAt ?? new Date()]);
  return r.rows[0].id as string;
}
const dispatch = (id: string, now = new Date()) => inOrg(ORG_A, () => app.get(OutboundDispatcher).dispatchOne(id, now));
const msg = async (id: string) => (await admin.query(`SELECT * FROM messages WHERE id = $1`, [id])).rows[0] as Record<string, unknown>;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER', 'QR_PROVIDER', 'WHATSAPP_PROVIDER', 'PROVIDER_CREDENTIALS_KEY']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: process.env['TEST_LOG'] ?? 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.com', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', QR_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: randomBytes(32).toString('base64') });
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
  // La plataforma tiene Evolution configurado (la URL y la clave las guarda el Súper Admin en Proveedores)
  vi.spyOn(app.get(PlatformCredentialsReader), 'active').mockImplementation((service: string) => Promise.resolve(service === 'whatsapp_qr' ? { provider: 'evolution', values: { base_url: 'https://evolution.ejemplo.com', api_key: FAKE_QR_KEY } } : null));
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
});
afterEach(() => vi.restoreAllMocks());

// ═══════════════════════════════════════════════════════════════════════════ conexiones

describe('conexiones por QR', () => {
  it('sin sesión 401; el asesor 403; lo de A no se ve ni se toca desde B (404) y la lista de B está vacía', async () => {
    const v = await mk(T.alice);
    const routes: Array<[string, string, unknown?]> = [['GET', '/qr-channels'], ['POST', '/qr-channels', { name: 'X' }], ['GET', `/qr-channels/${v.id}`], ['POST', `/qr-channels/${v.id}/qr`], ['POST', `/qr-channels/${v.id}/disconnect`], ['PATCH', `/qr-channels/${v.id}`, { name: 'Y' }], ['DELETE', `/qr-channels/${v.id}`], ['POST', `/qr-channels/${v.id}/switch-provider`, { provider: 'waha' }]];
    for (const [m, p, b] of routes) {
      expect((await call(m, p, undefined, b)).status, `${m} ${p} sin sesión`).toBe(401);
      expect((await call(m, p, T.carol, b)).status, `${m} ${p} asesor`).toBe(403);
    }
    for (const [m, p, b] of routes.filter(([, p]) => p.includes(v.id))) expect((await call(m, p, T.bob, b)).status, `${m} ${p} de otra empresa`).toBe(404);
    expect((await json<{ items: View[] }>(await call('GET', '/qr-channels', T.bob))).items).toEqual([]);
    expect((await json<{ items: View[] }>(await call('GET', '/qr-channels', T.alice))).items.map((x) => x.name)).toEqual(['Chip de ventas']);
    expect((await call('GET', '/qr-channels/no-es-uuid', T.alice)).status).toBe(400);
  });

  it('crea la conexión: canal NO oficial, instancia aleatoria en Evolution con su webhook; el token solo existe como hash y nada secreto vuelve al navegador', async () => {
    const v = await mk(T.alice);
    expect(v).toMatchObject({ provider: 'evolution', is_official: false, name: 'Chip de ventas', state: 'connecting', phone: null });
    const inst = await instanceOf(v.id);
    expect(inst).toMatch(/^ss-[0-9a-f]{24}$/);
    expect(inst).not.toMatch(/barber|norte/i);
    const h = await hookOf(v.id);
    expect(h.token).toMatch(/^qrw_/);
    const route = (await admin.query(`SELECT * FROM qr_routes WHERE channel_account_id = $1`, [v.id])).rows[0];
    expect(route.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(route)).not.toContain(h.token);
    const ch = (await admin.query(`SELECT provider, is_official, credentials_sealed FROM channel_accounts WHERE id = $1`, [v.id])).rows[0];
    expect(ch).toEqual({ provider: 'evolution', is_official: false, credentials_sealed: null });
    expect(JSON.stringify(v)).not.toMatch(new RegExp(`${inst}|qrw_|apikey|${FAKE_QR_KEY}|base_url`));
    expect((await admin.query(`SELECT source FROM audit_logs WHERE entity_type = 'channel' AND entity_id = $1`, [v.id])).rows).toEqual([{ source: 'manual' }]);
  });

  it('sin Evolution configurado en la plataforma → 503 con el motivo; con el servidor caído → 503 y no queda nada a medias', async () => {
    vi.spyOn(app.get(PlatformCredentialsReader), 'active').mockResolvedValue(null);
    const off = await call('POST', '/qr-channels', T.alice, { name: 'X' });
    expect(off.status).toBe(503);
    expect(JSON.stringify(await off.json())).toContain('QR_NOT_CONFIGURED');
    expect((await json<{ available: boolean }>(await call('GET', '/qr-channels', T.alice))).available).toBe(false);
    vi.restoreAllMocks();
    vi.spyOn(app.get(PlatformCredentialsReader), 'active').mockResolvedValue({ provider: 'evolution', values: { base_url: 'https://evolution.ejemplo.com', api_key: FAKE_QR_KEY } });
    vi.spyOn(fake(), 'createInstance').mockRejectedValue(new QrSessionError('unavailable', 'x'));
    const down = await call('POST', '/qr-channels', T.alice, { name: 'Y' });
    expect(down.status).toBe(503);
    expect((await admin.query(`SELECT count(*)::int AS n FROM channel_accounts`)).rows[0].n).toBe(0);
    expect((await admin.query(`SELECT count(*)::int AS n FROM qr_accounts`)).rows[0].n).toBe(0);
  });

  it('nombre único, máximo de conexiones y cola válida', async () => {
    await mk(T.alice, 'Uno');
    expect((await call('POST', '/qr-channels', T.alice, { name: 'uno' })).status).toBe(409);
    expect((await call('POST', '/qr-channels', T.alice, { name: 'Otro', queue_id: '00000000-0000-4000-8000-00000000dead' })).status).toBe(404);
    expect((await call('POST', '/qr-channels', T.alice, { name: '', extra: 1 })).status).toBe(400);
    for (let i = 2; i <= MAX_QR_CHANNELS; i++) await mk(T.alice, `Chip ${i}`);
    expect((await call('POST', '/qr-channels', T.alice, { name: 'De más' })).status).toBe(409);
  });

  it('pide un QR (con imagen) y, cuando el teléfono lo escanea, el estado pasa a «open» con el teléfono y el perfil', async () => {
    const v = await mk(T.alice);
    const qr = await json<{ qr: string | null; state: string; expires_in: number }>(await call('POST', `/qr-channels/${v.id}/qr`, T.alice));
    expect(qr).toMatchObject({ state: 'connecting', expires_in: 30 });
    expect(qr.qr).toMatch(/^data:image\/png;base64,/);
    await open(v.id); // Evolution avisa por el webhook
    const got = await json<View>(await call('GET', `/qr-channels/${v.id}`, T.alice));
    expect(got).toMatchObject({ state: 'open', phone: '+593990000001', profile_name: 'Negocio', down_since: null });
    expect(await json(await call('POST', `/qr-channels/${v.id}/qr`, T.alice))).toMatchObject({ qr: null, state: 'open' });
    expect((await admin.query(`SELECT source, new_value FROM audit_logs WHERE field = 'qr_session' AND entity_id = $1`, [v.id])).rows).toEqual([{ source: 'automation', new_value: 'open' }]);
  });

  it('si Evolution perdió la instancia, pedir un QR la vuelve a crear con un token nuevo (el anterior deja de servir)', async () => {
    const v = await mk(T.alice);
    const before = await hookOf(v.id);
    fake().instances.delete(await instanceOf(v.id));
    const qr = await json<{ qr: string | null }>(await call('POST', `/qr-channels/${v.id}/qr`, T.alice));
    expect(qr.qr).toBeTruthy();
    const after = await hookOf(v.id);
    expect(after.route).toBe(before.route);
    expect(after.token).not.toBe(before.token);
    expect((await post(v.id, evt(await instanceOf(v.id), 'qrcode.updated', {}), { token: before.token })).status).toBe(404);
  });

  it('cerrar la sesión la deja «logged_out»; renombrar y borrar (cierra la sesión, borra la instancia, corta el webhook y conserva las conversaciones)', async () => {
    const v = await mk(T.alice);
    await open(v.id);
    await post(v.id, upsert(await instanceOf(v.id), 'IN-0000000000000001', { conversation: 'Hola' }));
    await runEvents();
    const h = await hookOf(v.id);
    const inst = await instanceOf(v.id);
    expect(await json(await call('POST', `/qr-channels/${v.id}/disconnect`, T.alice))).toMatchObject({ state: 'logged_out' });
    expect(fake().instances.get(inst)!.state).toBe('logged_out');
    expect(await json(await call('PATCH', `/qr-channels/${v.id}`, T.alice, { name: 'Renombrado' }))).toMatchObject({ name: 'Renombrado' });
    expect((await call('DELETE', `/qr-channels/${v.id}`, T.alice)).status).toBe(409); // tiene un chat abierto: hay que elegir qué pasa con él
    expect(await json(await call('DELETE', `/qr-channels/${v.id}?abandon_chats=true`, T.alice))).toEqual({ id: v.id, deleted: true });
    expect(fake().instances.has(inst)).toBe(false);
    expect((await json<{ items: View[] }>(await call('GET', '/qr-channels', T.alice))).items).toEqual([]);
    expect((await call('GET', `/qr-channels/${v.id}`, T.alice)).status).toBe(404);
    expect((await call('POST', `/integrations/qr/webhook/${h.route}?token=${h.token}`, undefined, upsert(inst, 'IN-0000000000000002', { conversation: 'Otra' }))).status).toBe(404);
    expect((await admin.query(`SELECT count(*)::int AS n FROM conversations WHERE channel_account_id = $1`, [v.id])).rows[0].n).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════ webhook

describe('webhook de Evolution', () => {
  it('es público pero cerrado: identificador o token desconocido, sin token o de otra conexión → 404 uniforme', async () => {
    const v = await mk(T.alice, 'Uno');
    const w = await mk(T.alice, 'Dos');
    const inst = await instanceOf(v.id);
    const body = upsert(inst, 'X-0000000000000001', { conversation: 'hola' });
    expect((await post(v.id, body, { token: 'otro-token' })).status).toBe(404);
    expect((await post(v.id, body, { token: null })).status).toBe(404);
    expect((await post(v.id, body, { route: '00000000-0000-4000-8000-00000000dead' })).status).toBe(404);
    expect((await call('POST', '/integrations/qr/webhook/no-es-uuid?token=x', undefined, body)).status).toBe(404);
    const other = await hookOf(w.id);
    expect((await call('POST', `/integrations/qr/webhook/${(await hookOf(v.id)).route}?token=${other.token}`, undefined, body)).status).toBe(404); // el token de otra conexión no sirve
    expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_events`)).rows[0].n).toBe(0);
  });

  it('un mensaje llega, se guarda SIN la apikey ni la dirección del webhook, se procesa y crea el contacto, la conversación y el mensaje; repetido no duplica', async () => {
    const v = await mk(T.alice);
    await open(v.id);
    const inst = await instanceOf(v.id);
    const e = upsert(inst, '3A5DDA30C62991A6C847', { conversation: 'Hola, ¿tienen turno?' });
    expect((await post(v.id, e)).status).toBe(200);
    expect((await post(v.id, e)).status).toBe(200); // reintento idéntico
    const rows = (await admin.query(`SELECT payload FROM webhook_events`)).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/APIKEY-DE-LA-INSTANCIA|TOKEN-SECRETO|evolution\.ejemplo|"apikey"|"destination"/);
    await runEvents();
    const conv = (await convOf(v.id))!;
    expect(conv).toMatchObject({ status: 'unassigned', peer_id: '593990000002@s.whatsapp.net' });
    expect((await admin.query(`SELECT e164, c.name FROM contact_phones p JOIN contacts c ON c.id = p.contact_id`)).rows).toEqual([{ e164: '+593990000002', name: 'Cliente Prueba' }]);
    expect((await admin.query(`SELECT direction, kind, body, external_id FROM messages WHERE direction = 'in'`)).rows).toEqual([{ direction: 'in', kind: 'text', body: 'Hola, ¿tienen turno?', external_id: '3A5DDA30C62991A6C847' }]);
    await post(v.id, e);
    await runEvents();
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n).toBe(1);
  });

  it('los avisos de grupos y de otra instancia no crean nada', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'G-0000000000000001', { conversation: 'grupo' }, '120363424375113025'));
    await post(v.id, { ...upsert(inst, 'G-0000000000000002', { conversation: 'grupo' }), data: { key: { remoteJid: '120363424375113025@g.us', fromMe: false, id: 'G-0000000000000002' }, message: { conversation: 'x' } } });
    await post(v.id, upsert('ss-otra-instancia-0000', 'O-0000000000000001', { conversation: 'ajeno' }));
    await runEvents();
    expect((await admin.query(`SELECT count(*)::int AS n FROM contacts`)).rows[0].n).toBe(0);
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n).toBe(0);
  });

  it('lo que se ignora se CUENTA por motivo y hora (solo un contador: nada del contenido), por conexión y empresa (v19 B1)', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, { ...upsert(inst, 'G-0000000000000003', { conversation: 'grupo' }), data: { key: { remoteJid: '120363424375113025@g.us', fromMe: false, id: 'G-0000000000000003' }, message: { conversation: 'x' } } });
    await post(v.id, { ...upsert(inst, 'G-0000000000000004', { conversation: 'grupo' }), data: { key: { remoteJid: '120363424375113026@g.us', fromMe: false, id: 'G-0000000000000004' }, message: { conversation: 'x' } } });
    await post(v.id, evt(inst, 'messages.update', { keyId: 'ACK-0000000000000001', status: 'READ', fromMe: false }));
    await post(v.id, evt(inst, 'chats.update', { id: 'x' }));
    await post(v.id, upsert('ss-otra-instancia-0000', 'O-0000000000000009', { conversation: 'ajeno' })); // otra instancia: no es de esta conexión, no cuenta
    const rows = (await admin.query(`SELECT reason, sum(n)::int AS n FROM webhook_ignored WHERE channel_account_id = $1 GROUP BY reason ORDER BY reason`, [v.id])).rows as Array<{ reason: string; n: number }>;
    expect(rows).toEqual([{ reason: 'group', n: 2 }, { reason: 'receipt', n: 1 }, { reason: 'unsupported', n: 1 }]);
    // nunca el contenido
    expect(JSON.stringify((await admin.query(`SELECT * FROM webhook_ignored`)).rows)).not.toMatch(/grupo|ajeno|x@/);
    // la empresa B no ve nada de esto (RLS)
    expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_ignored WHERE organization_id = $1`, [ORG_B])).rows[0].n).toBe(0);
  });

  it('un archivo que llega en base64 NO se guarda en el aviso: va al almacenamiento y el adjunto queda listo (con su revisión) y sin rastro temporal', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082', 'hex');
    await post(v.id, upsert(inst, 'IMG-0000000000000001', { imageMessage: { mimetype: 'image/png', caption: 'mira' }, base64: png.toString('base64') } as never));
    const payload = JSON.stringify((await admin.query(`SELECT payload FROM webhook_events`)).rows);
    expect(payload).not.toContain(png.toString('base64'));
    expect(payload).toContain('[archivo:');
    await runEvents();
    const att0 = (await admin.query(`SELECT state, source_media_id FROM message_attachments`)).rows[0];
    expect(att0.state).toBe('pending');
    expect(att0.source_media_id).toMatch(new RegExp(`^org/${ORG_A}/qr-inbound/`));
    await inOrg(ORG_A, () => app.get(InboundMediaService).runDue(new Date(Date.now() + 1000)));
    const att = (await admin.query(`SELECT state, mime_type, size_bytes, storage_key FROM message_attachments`)).rows[0];
    expect(att).toMatchObject({ state: 'ready', mime_type: 'image/png', size_bytes: png.length });
    expect(att.storage_key).toMatch(new RegExp(`^org/${ORG_A}/attachments/`));
    expect((await admin.query(`SELECT body FROM messages WHERE direction = 'in'`)).rows).toEqual([{ body: 'mira' }]);
  });

  it('la sesión: cerrar desde el teléfono (close + 401) la deja «logged_out» con la hora de la caída y una sola auditoría; «connecting» no es una caída', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    await post(v.id, evt(inst, 'connection.update', { instance: inst, state: 'connecting', statusReason: 200 }));
    expect((await qrRow(v.id))['down_since']).toBeNull();
    await post(v.id, evt(inst, 'connection.update', { instance: inst, state: 'close', statusReason: 401 }));
    await post(v.id, evt(inst, 'connection.update', { instance: inst, state: 'close', statusReason: 401 }));
    const row = await qrRow(v.id);
    expect(row).toMatchObject({ state: 'logged_out' });
    expect(row['down_since']).toBeInstanceOf(Date);
    expect(String(row['last_error'])).toContain('escanea un QR nuevo');
    expect((await admin.query(`SELECT new_value FROM audit_logs WHERE field = 'qr_session' ORDER BY id`)).rows.map((r) => r.new_value)).toEqual(['open', 'logged_out']);
    await open(v.id);
    expect(await qrRow(v.id)).toMatchObject({ state: 'open', down_since: null, last_error: null });
  });
});

// ═══════════════════════════════════════════════════════════════════════════ envío

describe('cambiar de Evolution a WAHA conservando la conexión', () => {
  // La plataforma tiene además WAHA configurado (el falso atiende a los dos)
  const withWaha = () => vi.spyOn(app.get(PlatformCredentialsReader), 'forProvider').mockImplementation((_service: string, provider: string) => Promise.resolve({ provider, values: { base_url: `https://${provider}.ejemplo.com`, api_key: FAKE_QR_KEY } }));
  async function withChat(): Promise<{ v: View; conv: string; inst: string; hook: { route: string; token: string } }> {
    const v = await mk(T.alice);
    await open(v.id);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'SW-IN-000000000001', { conversation: 'Le pago el viernes' }));
    await runEvents();
    return { v, conv: (await convOf(v.id))!['id'] as string, inst, hook: await hookOf(v.id) };
  }
  const change = (id: string, provider: string, token = T.alice) => call('POST', `/qr-channels/${id}/switch-provider`, token, { provider });

  it('mantiene la conexión y sus chats: sesión nueva por escanear, la anterior borrada y sus avisos rechazados; al escanear, sigue en la misma conversación', async () => {
    withWaha();
    const { v, conv, inst, hook } = await withChat();
    const r = await change(v.id, 'waha');
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
    expect(await json<Record<string, unknown>>(r)).toMatchObject({ id: v.id, provider: 'waha', state: 'connecting', phone: '+593990000001', old_session_removed: true });
    const next = await instanceOf(v.id);
    expect(next).not.toBe(inst);
    expect(fake().instances.has(inst)).toBe(false);
    expect((await post(v.id, upsert(inst, 'SW-IN-000000000002', { conversation: 'de la sesión vieja' }), { token: hook.token })).status).toBe(404);
    // La conexión ya es de WAHA: sus avisos llegan con la forma de WAHA
    fake().setState(next, 'open');
    expect((await post(v.id, { event: 'session.status', session: next, payload: { status: 'WORKING' } })).status).toBe(200);
    await post(v.id, { event: 'message', session: next, payload: { id: 'SW-IN-000000000003', from: '593990000002@c.us', fromMe: false, body: 'Sigo aquí', timestamp: Math.floor(Date.now() / 1000) } });
    await runEvents();
    expect((await convOf(v.id))!['id']).toBe(conv);
    expect(await countOf('conversations')).toBe(1);
    expect(await countOf('messages')).toBe(2);
    const id = await queueOut(conv, v.id, 'Perfecto, quedamos así');
    expect(await dispatch(id)).toEqual({ outcome: 'sent' });
    expect(fake().sent.at(-1)).toMatchObject({ instance: next, to: '593990000002' });
    const audit = (await admin.query(`SELECT old_value, new_value FROM audit_logs WHERE entity_id = $1 AND field = 'provider'`, [v.id])).rows;
    expect(audit).toEqual([{ old_value: 'evolution', new_value: 'waha' }]);
  });

  it('si el otro servidor no puede crear la sesión, no cambia nada y la conexión sigue recibiendo', async () => {
    withWaha();
    const { v, inst } = await withChat();
    vi.spyOn(fake(), 'createInstance').mockRejectedValueOnce(new QrSessionError('unavailable', 'caído'));
    expect((await change(v.id, 'waha')).status).toBe(503);
    expect(await instanceOf(v.id)).toBe(inst);
    expect((await json<View>(await call('GET', `/qr-channels/${v.id}`, T.alice))).provider).toBe('evolution');
    expect((await post(v.id, upsert(inst, 'SW-IN-000000000004', { conversation: 'sigo llegando' }))).status).toBe(200);
  });

  it('el mismo servidor da 409, sin WAHA configurado 503 y desde otra empresa 404', async () => {
    const { v } = await withChat();
    expect((await change(v.id, 'evolution')).status).toBe(409);
    vi.spyOn(app.get(PlatformCredentialsReader), 'forProvider').mockResolvedValue(null);
    expect((await change(v.id, 'waha')).status).toBe(503);
    vi.restoreAllMocks();
    expect((await change(v.id, 'waha', T.bob)).status).toBe(404);
  });
});

describe('borrar una conexión que tiene chats', () => {
  const PHONES = { x: '593990000002', y: '593990000003', z: '593990000004' };
  /** «Vieja» con tres chats abiertos y «Nueva» donde Y ya tiene uno abierto; Z tiene un chat cerrado en la vieja cuyo mensaje también existe en la nueva. */
  async function setup(): Promise<{ a: View; b: View; instA: string; instB: string }> {
    const a = await mk(T.alice, 'Vieja');
    await open(a.id);
    const b = await mk(T.alice, 'Nueva');
    await open(b.id);
    const instA = await instanceOf(a.id);
    const instB = await instanceOf(b.id);
    await post(a.id, upsert(instA, 'OLD-IN-000000000001', { conversation: 'Le pago el viernes' }, PHONES.x));
    await post(a.id, upsert(instA, 'OLD-IN-000000000002', { conversation: 'Sigo esperando' }, PHONES.x));
    await post(a.id, upsert(instA, 'OLD-IN-000000000003', { conversation: 'Hola desde la vieja' }, PHONES.y));
    await post(a.id, upsert(instA, 'OLD-IN-000000000004', { conversation: 'Mensaje repetido' }, PHONES.z));
    await runEvents();
    await admin.query(`UPDATE conversations SET status = 'closed' WHERE channel_account_id = $1 AND peer_id LIKE $2`, [a.id, `${PHONES.z}%`]);
    await post(b.id, upsert(instB, 'NEW-IN-000000000001', { conversation: 'Hola desde la nueva' }, PHONES.y));
    await post(b.id, upsert(instB, 'OLD-IN-000000000004', { conversation: 'Mensaje repetido' }, PHONES.z));
    await runEvents();
    return { a, b, instA, instB };
  }
  const del = (id: string, qs = '', token = T.alice) => call('DELETE', `/qr-channels/${id}${qs}`, token);
  const onChannel = async (id: string) => (await admin.query(`SELECT count(*)::int AS n FROM conversations WHERE channel_account_id = $1`, [id])).rows[0].n as number;

  it('sin elegir qué hacer con los chats abiertos responde 409 y no toca nada; la lista dice cuántos son', async () => {
    const { a, instA } = await setup();
    const r = await del(a.id);
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toContain('CHATS_WOULD_BE_ORPHANED');
    expect(fake().instances.has(instA)).toBe(true);
    expect((await call('GET', `/qr-channels/${a.id}`, T.alice)).status).toBe(200);
    expect((await post(a.id, upsert(instA, 'OLD-IN-000000000009', { conversation: 'sigue entrando' }, PHONES.x))).status).toBe(200);
    const list = (await json<{ items: Array<View & { chats: { open: number; total: number } }> }>(await call('GET', '/qr-channels', T.alice))).items;
    expect(list.find((x) => x.id === a.id)!.chats).toEqual({ open: 2, total: 3 });
    expect(list.find((x) => x.id === a.id)!.chats.open).toBe(2);
  });

  it('opciones inválidas: las dos a la vez, la misma conexión, una de otra empresa o inexistente', async () => {
    const { a, b } = await setup();
    const otra = await mk(T.bob, 'De B');
    expect((await del(a.id, `?move_to=${b.id}&abandon_chats=true`)).status).toBe(409);
    expect((await del(a.id, `?move_to=${a.id}`)).status).toBe(409);
    expect((await del(a.id, `?move_to=${otra.id}`)).status).toBe(404);
    expect((await del(a.id, '?move_to=00000000-0000-4000-8000-00000000dead')).status).toBe(404);
    expect((await del(a.id, '?move_to=no-es-uuid')).status).toBe(400);
    expect((await del(a.id, '?otra=1')).status).toBe(400);
    expect((await call('GET', `/qr-channels/${a.id}`, T.alice)).status).toBe(200);
    expect(await onChannel(a.id)).toBe(3);
  });

  it('mover: pasa a la otra conexión los chats con sus mensajes, deja los que chocarían, borra la conexión y lo audita; desde la nueva se puede responder', async () => {
    const { a, b, instA, instB } = await setup();
    const convX = (await admin.query(`SELECT id FROM conversations WHERE channel_account_id = $1 AND peer_id LIKE $2`, [a.id, `${PHONES.x}%`])).rows[0].id as string;
    const r = await del(a.id, `?move_to=${b.id}`);
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
    expect(await json(r)).toEqual({ id: a.id, deleted: true, moved: { conversations: 1, messages: 2, left_behind: 2 } });
    expect(fake().instances.has(instA)).toBe(false);
    expect((await call('GET', `/qr-channels/${a.id}`, T.alice)).status).toBe(404);
    // X pasó a la nueva con sus dos mensajes; Y (ya tenía uno abierto allá) y Z (mensaje repetido) quedaron
    expect((await admin.query(`SELECT channel_account_id FROM conversations WHERE id = $1`, [convX])).rows[0].channel_account_id).toBe(b.id);
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND channel_account_id = $2`, [convX, b.id])).rows[0].n).toBe(2);
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1`, [convX])).rows[0].n).toBe(2);
    expect(await onChannel(a.id)).toBe(2);
    // en la nueva: X (movido), Y (el suyo de siempre) y Z (el de allá, abierto: el de la vieja estaba cerrado)
    expect((await admin.query(`SELECT count(*)::int AS n FROM conversations WHERE channel_account_id = $1 AND status <> 'closed'`, [b.id])).rows[0].n).toBe(3);
    const audit = (await admin.query(`SELECT entity_id, old_value, new_value FROM audit_logs WHERE field = 'conversations_moved'`)).rows;
    expect(audit).toEqual([{ entity_id: b.id, old_value: { from_channel: a.id }, new_value: { conversations: 1, messages: 2, left_behind: 2 } }]);
    // desde la conexión nueva ya se le puede responder al chat que se movió
    const out = await queueOut(convX, b.id, 'Perfecto, quedamos así');
    expect(await dispatch(out)).toEqual({ outcome: 'sent' });
    expect(fake().sent.at(-1)).toMatchObject({ instance: instB, to: PHONES.x });
  });

  it('abandonar: se borra sin mover y los chats se conservan en la conexión borrada; solo la lista de la empresa propia', async () => {
    const { a, b } = await setup();
    expect(await json(await del(a.id, '?abandon_chats=true'))).toEqual({ id: a.id, deleted: true });
    expect(await onChannel(a.id)).toBe(3);
    expect(await onChannel(b.id)).toBe(2);
    expect((await json<{ items: View[] }>(await call('GET', '/qr-channels', T.bob))).items).toEqual([]);
  });

  it('una conexión sin chats abiertos se borra sin pedir nada; otra empresa no puede mover ni borrar (404)', async () => {
    const solo = await mk(T.alice, 'Sin chats');
    expect((await del(solo.id, '', T.bob)).status).toBe(404);
    expect((await del(solo.id, '?move_to=00000000-0000-4000-8000-00000000dead', T.bob)).status).toBe(404);
    expect(await json(await del(solo.id))).toEqual({ id: solo.id, deleted: true });
  });
});

describe('envío por la sesión', () => {
  async function ready(): Promise<{ v: View; conv: string }> {
    const v = await mk(T.alice);
    await open(v.id);
    await post(v.id, upsert(await instanceOf(v.id), 'IN-0000000000000001', { conversation: 'Hola' }));
    await runEvents();
    return { v, conv: (await convOf(v.id))!['id'] as string };
  }

  it('un texto sale por la instancia al teléfono del cliente; los estados (enviado, entregado, leído) llegan por el webhook y NUNCA retroceden aunque lleguen fuera de orden', async () => {
    const { v, conv } = await ready();
    const id = await queueOut(conv, v.id, 'Claro, te espero a las 3');
    expect(await dispatch(id)).toEqual({ outcome: 'sent' });
    expect(fake().sent).toHaveLength(1);
    expect(fake().sent[0]).toMatchObject({ instance: await instanceOf(v.id), to: '593990000002', text: 'Claro, te espero a las 3' });
    const m = await msg(id);
    expect(m).toMatchObject({ status: 'sent', error: null });
    const ext = String(m['external_id']);
    const inst = await instanceOf(v.id);
    const upd = (status: string) => evt(inst, 'messages.update', { keyId: ext, remoteJid: '257720267587711@lid', fromMe: true, status, instanceId: 'i-1' });
    await post(v.id, upd('READ'));
    await post(v.id, upd('DELIVERY_ACK')); // llega después y es anterior: no baja de «leído»
    await post(v.id, upd('SERVER_ACK'));
    await runEvents();
    expect((await msg(id))['status']).toBe('read');
  });

  it('el Inbox sabe que el canal es por QR (no oficial) y si su sesión está abierta o caída; no tiene ventana de 24 h', async () => {
    const { v, conv } = await ready();
    const detail = async () => json<{ channel: { kind: string; session?: string }; window: { open: boolean } }>(await call('GET', `/conversations/${conv}`, T.alice));
    expect(await detail()).toMatchObject({ channel: { kind: 'qr', session: 'open' }, window: { open: true } });
    await admin.query(`UPDATE conversations SET last_inbound_at = now() - interval '5 days' WHERE id = $1`, [conv]);
    expect((await detail()).window.open).toBe(true); // sin ventana de 24 h: se puede escribir aunque el cliente no haya escrito en días
    await post(v.id, evt(await instanceOf(v.id), 'connection.update', { state: 'close', statusReason: 401 }));
    expect((await detail()).channel).toMatchObject({ kind: 'qr', session: 'down' });
  });

  it('un archivo se puede subir y enviar por QR (no es «solo texto» como GoHighLevel) y sin ventana de 24 h; sale por la instancia con su pie', async () => {
    const { v, conv } = await ready();
    // Asignada a Alice y en curso (por la API nadie responde una conversación sin asignar); el cliente escribió por última vez hace 5 días
    await admin.query(`UPDATE conversations SET status = 'working', owner_id = $2, assigned_at = now(), last_inbound_at = now() - interval '5 days' WHERE id = $1`, [conv, IDS.alice]);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082', 'hex');
    const up = await fetch(`${base}/conversations/${conv}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${T.alice}`, 'content-type': 'image/png', 'x-filename': 'a.png' }, body: new Uint8Array(png) });
    expect(up.status, JSON.stringify(await up.clone().json().catch(() => null))).toBe(201);
    const att = await json<{ id: string }>(up);
    const sent = await call('POST', `/conversations/${conv}/media`, T.alice, { attachment_id: att.id, caption: 'Mira' });
    expect(sent.status, JSON.stringify(await sent.clone().json().catch(() => null))).toBe(201);
    const id = (await json<{ id: string }>(sent)).id;
    expect(await msg(id)).toMatchObject({ status: 'sent', kind: 'image' });
    expect(fake().sent).toHaveLength(1);
    expect(fake().sent[0]).toMatchObject({ instance: await instanceOf(v.id), to: '593990000002', text: 'Mira' });
    expect(fake().sent[0]!.media).toBeTruthy();
  });

  it('por WAHA un audio sale reescrito como nota de voz nativa (lo guardado no cambia); si no se puede reescribir, sale el original; por Evolution no se toca', async () => {
    const { v, conv } = await ready();
    await admin.query(`UPDATE conversations SET status = 'working', owner_id = $2, assigned_at = now() WHERE id = $1`, [conv, IDS.alice]);
    const original = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('4f707573486561640101000080bb0000000000', 'hex'), Buffer.alloc(200)]);
    const native = Buffer.from('nota-de-voz-nativa');
    const voice = vi.spyOn(app.get(AttachmentsService), 'whatsAppVoice').mockResolvedValueOnce(native).mockResolvedValueOnce(null);
    vi.spyOn(app.get(PlatformCredentialsReader), 'forProvider').mockImplementation((_s: string, provider: string) => Promise.resolve({ provider, values: { base_url: `https://${provider}.ejemplo.com`, api_key: FAKE_QR_KEY } }));
    const media = vi.spyOn(fake(), 'sendMedia');
    const sendAudio = async (): Promise<string> => {
      const up = await fetch(`${base}/conversations/${conv}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${T.alice}`, 'content-type': 'audio/ogg', 'x-filename': 'nota.ogg' }, body: new Uint8Array(original) });
      expect(up.status, JSON.stringify(await up.clone().json().catch(() => null))).toBe(201);
      const att = await json<{ id: string }>(up);
      const sent = await call('POST', `/conversations/${conv}/media`, T.alice, { attachment_id: att.id });
      expect(sent.status).toBe(201);
      const id = (await json<{ id: string }>(sent)).id;
      if ((await msg(id))['status'] !== 'sent') await dispatch(id, new Date(Date.now() + 60_000));
      expect(await msg(id)).toMatchObject({ status: 'sent', kind: 'audio' });
      return id;
    };
    await sendAudio(); // Evolution
    expect(voice).not.toHaveBeenCalled();
    expect(media.mock.calls[0]![2].bytes.equals(original)).toBe(true);
    await admin.query(`UPDATE channel_accounts SET provider = 'waha' WHERE id = $1`, [v.id]);
    const id = await sendAudio();
    expect(media.mock.calls[1]![2]).toMatchObject({ kind: 'audio', mimeType: 'audio/ogg' });
    expect(media.mock.calls[1]![2].bytes.equals(native)).toBe(true);
    expect((await admin.query(`SELECT size_bytes FROM message_attachments WHERE message_id = $1`, [id])).rows[0].size_bytes).toBe(original.length);
    await sendAudio(); // la conversión falla: sale lo de siempre
    expect(media.mock.calls[2]![2].bytes.equals(original)).toBe(true);
  });

  it('un PNG «como archivo» (?as=file) se guarda como documento y sale por la sesión como documento; otra empresa recibe 404', async () => {
    const { v, conv } = await ready();
    await admin.query(`UPDATE conversations SET status = 'working', owner_id = $2, assigned_at = now() WHERE id = $1`, [conv, IDS.alice]);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082', 'hex');
    const upload = (token: string, query: string) => fetch(`${base}/conversations/${conv}/attachments${query}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'image/png', 'x-filename': 'logo.png' }, body: new Uint8Array(png) });
    expect((await upload(T.bob, '?as=file')).status).toBe(404);
    expect((await upload(T.alice, '?as=otra')).status).toBe(400);
    const up = await upload(T.alice, '?as=file');
    expect(up.status, JSON.stringify(await up.clone().json().catch(() => null))).toBe(201);
    const att = await json<{ id: string; kind: string; mime_type: string }>(up);
    expect(att).toMatchObject({ kind: 'document', mime_type: 'image/png' });
    const sent = await call('POST', `/conversations/${conv}/media`, T.alice, { attachment_id: att.id });
    expect(sent.status).toBe(201);
    expect(await msg((await json<{ id: string }>(sent)).id)).toMatchObject({ status: 'sent', kind: 'document' });
    expect(fake().sent[0]).toMatchObject({ instance: await instanceOf(v.id), media: { kind: 'document', mimeType: 'image/png', filename: 'logo.png', bytes: png.length } });
  });

  it('con la sesión caída el mensaje ESPERA (no falla ni gasta intentos) y sale cuando se vuelve a vincular; pasadas 24 h se da por fallido', async () => {
    const { v, conv } = await ready();
    const inst = await instanceOf(v.id);
    await post(v.id, evt(inst, 'connection.update', { state: 'close', statusReason: 401 }));
    const id = await queueOut(conv, v.id, 'Mensaje mientras estás caído');
    const r = await dispatch(id);
    expect(r).toEqual({ outcome: 'retry', code: 'session_down' });
    expect(await msg(id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(fake().sent).toHaveLength(0);
    for (let i = 0; i < 3; i++) await dispatch(id, new Date(Date.now() + (i + 1) * 70_000));
    expect(await msg(id)).toMatchObject({ status: 'queued', attempts: 0 });
    await open(v.id);
    expect(await dispatch(id, new Date(Date.now() + 10 * 60_000))).toEqual({ outcome: 'sent' });
    expect(fake().sent.map((s) => s.text)).toEqual(['Mensaje mientras estás caído']);
    // un mensaje que lleva más de 24 h esperando una sesión caída se da por fallido
    await post(v.id, evt(inst, 'connection.update', { state: 'close', statusReason: 401 }));
    const old = await queueOut(conv, v.id, 'Muy viejo', { sentAt: new Date(Date.now() - 25 * HOUR) });
    expect(await dispatch(old, new Date(Date.now() + 20 * 60_000))).toEqual({ outcome: 'failed', code: 'qr_session_down' });
    expect(String((await msg(old))['error'])).toContain('24 horas');
    expect(String((await msg(old))['error'])).toMatch(/por QR «.+»/); // dice qué conexión
  });

  it('si Evolution responde que la sesión no está abierta aunque se creyera abierta, el mensaje espera y la conexión queda marcada como caída', async () => {
    const { v, conv } = await ready();
    fake().setState(await instanceOf(v.id), 'closed');
    const id = await queueOut(conv, v.id, 'Hola');
    expect(await dispatch(id)).toEqual({ outcome: 'retry', code: 'session_down' });
    expect(await msg(id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await qrRow(v.id)).toMatchObject({ state: 'closed' });
  });

  it('no hay tope diario: un chip recién conectado envía en frío aunque ya hayan salido 300 hoy; solo la pausa mínima hace esperar, sin gastar intentos', async () => {
    const { v, conv } = await ready();
    // un envío «en frío»: el cliente no escribió en las últimas 24 h
    await admin.query(`UPDATE conversations SET last_inbound_at = now() - interval '3 days' WHERE id = $1`, [conv]);
    for (let i = 0; i < 300; i++) await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, external_id) VALUES (gen_random_uuid(), $1, $2, $3, 'out', 'human', 'text', 'previo', 'sent', now() - interval '2 hours', $4)`, [ORG_A, conv, v.id, `PREV${i}`]);
    const id = await queueOut(conv, v.id, 'El número 301');
    expect(await dispatch(id)).toEqual({ outcome: 'sent' });
    // pausa mínima: otro mensaje justo después espera unos segundos
    const next = await queueOut(conv, v.id, 'Enseguida');
    expect(await dispatch(next, new Date())).toEqual({ outcome: 'retry', code: 'rate_limited' });
    expect(await msg(next)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await dispatch(next, new Date(Date.now() + 10_000))).toEqual({ outcome: 'sent' });
  });

  it('lo escrito desde el teléfono no cuenta para la pausa mínima: 200 mensajes del teléfono recién escritos no frenan un envío de la plataforma (v19)', async () => {
    const { v, conv } = await ready();
    await admin.query(`UPDATE conversations SET last_inbound_at = now() - interval '3 days' WHERE id = $1`, [conv]);
    for (let i = 0; i < 200; i++) {
      await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, external_id, meta) VALUES (gen_random_uuid(), $1, $2, $3, 'out', 'human', 'text', 'del teléfono', 'sent', now() - interval '1 second', $4, '{"origin":"device"}'::jsonb)`, [ORG_A, conv, v.id, `DEV${i}`]);
    }
    const id = await queueOut(conv, v.id, 'enviado por la plataforma');
    expect(await dispatch(id)).toEqual({ outcome: 'sent' });
  });

  it('la pausa mínima se mide desde el ENVÍO real: varios mensajes escritos a la vez no salen seguidos (V26 · 26.0)', async () => {
    const { v, conv } = await ready();
    const old = Date.now() - 60_000; // escritos los tres hace un minuto (como un texto y sus fotos creados en el mismo instante)
    const a = await queueOut(conv, v.id, 'texto', { sentAt: new Date(old) });
    const b = await queueOut(conv, v.id, 'foto 1', { sentAt: new Date(old + 1) });
    expect(await dispatch(a)).toEqual({ outcome: 'sent' });
    expect((await msg(a))['dispatched_at']).toBeInstanceOf(Date);
    expect(await dispatch(b)).toEqual({ outcome: 'retry', code: 'rate_limited' });
    expect(fake().sent).toHaveLength(1);
    expect(await dispatch(b, new Date(Date.now() + 5_000))).toEqual({ outcome: 'sent' });
  });

  it('si el mensaje del que depende falló, el que lo sigue no sale: nunca fotos sin su texto (V26 · 26.0)', async () => {
    const { v, conv } = await ready();
    const text = await queueOut(conv, v.id, 'texto', { sentAt: new Date(Date.now() - 2000) });
    const photo = await queueOut(conv, v.id, 'foto', { sentAt: new Date(Date.now() - 1000) });
    await admin.query(`UPDATE messages SET meta = jsonb_build_object('after_message_ids', jsonb_build_array($2::text)) WHERE id = $1`, [photo, text]);
    fake().failNext('recipient_invalid');
    expect(await dispatch(text)).toEqual({ outcome: 'failed', code: 'recipient_invalid' });
    expect(await dispatch(photo, new Date(Date.now() + 10_000))).toEqual({ outcome: 'failed', code: 'previous_failed' });
    expect(fake().sent).toHaveLength(0);
    expect(String((await msg(photo))['error'])).toMatch(/mensaje anterior/);
  });

  it('no se pueden enviar plantillas ni stickers por QR (falla con su motivo); un error del servidor se reintenta y un número inválido falla', async () => {
    const { v, conv } = await ready();
    const tpl = await queueOut(conv, v.id, 'plantilla', { kind: 'template' });
    expect(await dispatch(tpl)).toEqual({ outcome: 'failed', code: 'qr_unsupported' });
    fake().failNext('unavailable');
    const a = await queueOut(conv, v.id, 'reintento');
    expect(await dispatch(a)).toEqual({ outcome: 'retry', code: 'unavailable' });
    expect(await msg(a)).toMatchObject({ status: 'queued', attempts: 1 });
    // el que ya falló (a) sigue en cola, pero NO retiene al siguiente
    const b = await queueOut(conv, v.id, 'a un número sin WhatsApp');
    await admin.query(`UPDATE messages SET sent_at = now() - interval '1 minute' WHERE id = $1`, [a]);
    fake().failNext('recipient_invalid');
    expect(await dispatch(b, new Date(Date.now() + 30_000))).toEqual({ outcome: 'failed', code: 'recipient_invalid' });
    expect(String((await msg(b))['error'])).not.toMatch(/593990000002|número sin WhatsApp/);
    expect(await dispatch(a, new Date(Date.now() + 60_000))).toEqual({ outcome: 'sent' });
  });

  it('un texto que está por salir retiene al siguiente; un archivo o un texto que espera horas, no (nada se traba)', async () => {
    const { v, conv } = await ready();
    const first = await queueOut(conv, v.id, 'primero', { sentAt: new Date(Date.now() - 3000) });
    const second = await queueOut(conv, v.id, 'segundo', { sentAt: new Date(Date.now() - 2000) });
    expect(await dispatch(second)).toEqual({ outcome: 'skipped' });
    // el primero queda esperando horas (límite del día): deja de retener
    await admin.query(`UPDATE messages SET next_attempt_at = now() + interval '3 hours' WHERE id = $1`, [first]);
    expect(await dispatch(second)).toEqual({ outcome: 'sent' });
    // un archivo atascado en cola tampoco retiene
    const photo = await queueOut(conv, v.id, 'foto', { sentAt: new Date(Date.now() - 1000), kind: 'image' });
    const after = await queueOut(conv, v.id, 'texto detrás de la foto');
    expect(await dispatch(after, new Date(Date.now() + 10_000))).toEqual({ outcome: 'sent' });
    expect(await msg(photo)).toMatchObject({ status: 'queued' });
  });

  it('las fotos que dependen de un texto esperan mientras ese texto siga en cola, aunque ya haya fallado una vez', async () => {
    const { v, conv } = await ready();
    const text = await queueOut(conv, v.id, 'texto', { sentAt: new Date(Date.now() - 2000) });
    const photo = await queueOut(conv, v.id, 'foto', { sentAt: new Date(Date.now() - 1000) });
    await admin.query(`UPDATE messages SET meta = jsonb_build_object('after_message_ids', jsonb_build_array($2::text)) WHERE id = $1`, [photo, text]);
    fake().failNext('unavailable');
    expect(await dispatch(text)).toEqual({ outcome: 'retry', code: 'unavailable' });
    expect(await dispatch(photo, new Date(Date.now() + 5_000))).toEqual({ outcome: 'skipped' });
    expect(await msg(photo)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await dispatch(text, new Date(Date.now() + 30_000))).toEqual({ outcome: 'sent' });
    expect(await dispatch(photo, new Date(Date.now() + 60_000))).toEqual({ outcome: 'sent' });
  });
});

// ═══════════════════════════════════════════════════════════════════════════ latido

describe('latido de la sesión', () => {
  const beat = (now = new Date()) => app.get(QrHeartbeatJob).run(now);

  it('corrige el estado cuando se perdió el aviso: una sesión caída se marca, una recuperada se limpia, y la auditoría deja cada paso', async () => {
    const v = await mk(T.alice);
    await open(v.id);
    const inst = await instanceOf(v.id);
    fake().setState(inst, 'closed'); // se cayó y el aviso se perdió
    expect(await beat()).toBe(1);
    expect(await qrRow(v.id)).toMatchObject({ state: 'closed' });
    expect((await qrRow(v.id))['down_since']).toBeInstanceOf(Date);
    expect((await qrRow(v.id))['last_heartbeat_at']).toBeInstanceOf(Date);
    fake().setState(inst, 'open');
    await beat();
    expect(await qrRow(v.id)).toMatchObject({ state: 'open', down_since: null });
    expect((await admin.query(`SELECT new_value FROM audit_logs WHERE field = 'qr_session' ORDER BY id`)).rows.map((r) => r.new_value)).toEqual(['open', 'closed', 'open']);
  });

  it('si Evolution no responde no se marca la sesión como caída (se conserva lo último); si ya no tiene la instancia, está caída', async () => {
    const v = await mk(T.alice);
    await open(v.id);
    vi.spyOn(fake(), 'state').mockRejectedValueOnce(new QrSessionError('unavailable', 'x'));
    await beat();
    expect(await qrRow(v.id)).toMatchObject({ state: 'open' });
    fake().instances.delete(await instanceOf(v.id));
    await beat();
    expect(await qrRow(v.id)).toMatchObject({ state: 'closed' });
  });

  it('una sesión abierta sin número guardado lo aprende del servidor (WAHA no lo trae en su aviso); con número ya guardado no se pregunta', async () => {
    const v = await mk(T.alice, 'Sin número');
    const inst = await instanceOf(v.id);
    fake().setState(inst, 'open');
    fake().identities.set(inst, { phone: '+593990000009', profileName: 'Línea de ventas' });
    await beat();
    expect(await qrRow(v.id)).toMatchObject({ state: 'open', phone_e164: '+593990000009', profile_name: 'Línea de ventas' });
    const spy = vi.spyOn(fake(), 'identity');
    await beat();
    expect(spy).not.toHaveBeenCalled();
    // una conexión sin identidad conocida sigue sin número y no falla
    const w = await mk(T.alice, 'Sin identidad');
    fake().setState(await instanceOf(w.id), 'open');
    await beat();
    expect(await qrRow(w.id)).toMatchObject({ state: 'open', phone_e164: null });
  });

  it('solo mira las conexiones vinculadas y activas (una sin vincular o borrada no se consulta)', async () => {
    const a = await mk(T.alice, 'Sin vincular');
    await admin.query(`UPDATE qr_accounts SET state = 'created' WHERE channel_account_id = $1`, [a.id]);
    const spy = vi.spyOn(fake(), 'state');
    expect(await beat()).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════ mensajes escritos desde el teléfono (v9)

/** Un aviso de Evolution de un mensaje que escribió la PERSONA desde el teléfono de la línea (`fromMe: true`); el cliente es el destinatario. */
const sent = (instance: string, id: string, message: Record<string, unknown>, who = '593990000002', key: Record<string, unknown> = {}) =>
  evt(instance, 'messages.upsert', { key: { remoteJid: `${who}@s.whatsapp.net`, remoteJidAlt: `${who}@s.whatsapp.net`, fromMe: true, id, participant: '', ...key }, pushName: 'Negocio', status: 'SERVER_ACK', message, messageType: Object.keys(message)[0], messageTimestamp: Math.floor(Date.now() / 1000), instanceId: 'i-1', source: 'android' });
const countOf = async (table: string, where = 'true'): Promise<number> => (await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n as number;

describe('mensajes escritos desde el teléfono (v9)', () => {
  it('un aviso nuevo crea un mensaje de salida humano sin autor, con su origen; no es del cliente (sin no leídos, ventana, reparto, Lead ni saludo)', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, sent(inst, 'PH-0000000000000001', { conversation: 'Te espero mañana' }));
    await runEvents();
    const rows = (await admin.query(`SELECT direction, sender_type, kind, body, status, created_by, meta, external_id FROM messages`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ direction: 'out', sender_type: 'human', kind: 'text', body: 'Te espero mañana', status: 'sent', created_by: null, external_id: 'PH-0000000000000001' });
    expect(rows[0].meta).toMatchObject({ origin: 'device' });
    expect(await convOf(v.id)).toMatchObject({ status: 'unassigned', unread_count: 0, last_inbound_at: null, owner_id: null });
    expect(await countOf('contacts')).toBe(1);
    expect(await countOf('contact_tags')).toBe(0);
    expect(await countOf('messages', `sender_type = 'automation'`)).toBe(0);
  });

  it('repetir el aviso, o recibirlo otra vez con otro cuerpo pero el mismo id, no duplica', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    const e = sent(inst, 'PH-0000000000000002', { conversation: 'Hola' });
    await post(v.id, e);
    await post(v.id, e);
    await runEvents();
    await post(v.id, { ...sent(inst, 'PH-0000000000000002', { conversation: 'Hola' }), data: { ...(e.data as object), status: 'DELIVERY_ACK', messageTimestamp: Math.floor(Date.now() / 1000) + 1 } });
    await runEvents();
    expect(await countOf('messages')).toBe(1);
    expect(await countOf('conversations')).toBe(1);
  });

  it('el eco de un mensaje que envió la plataforma (mismo id) no se duplica', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    await post(v.id, upsert(inst, 'IN-0000000000000001', { conversation: 'Hola' }));
    await runEvents();
    const conv = (await convOf(v.id))!.id as string;
    const id = await queueOut(conv, v.id, 'Te atiendo ahora');
    expect(await dispatch(id)).toMatchObject({ outcome: 'sent' });
    const ext = (await msg(id))['external_id'] as string;
    await post(v.id, sent(inst, ext, { conversation: 'Te atiendo ahora' }));
    await runEvents();
    expect(await countOf('messages')).toBe(2);
    expect((await msg(id))['meta']).not.toMatchObject({ origin: 'device' });
  });

  it('el eco que llega ANTES de que se anote el id del envío espera y, cuando el id queda anotado, no duplica', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'IN-0000000000000002', { conversation: 'Hola' }));
    await runEvents();
    const conv = (await convOf(v.id))!.id as string;
    const id = await queueOut(conv, v.id, 'Respuesta en vuelo');
    await admin.query(`UPDATE messages SET attempts = 1 WHERE id = $1`, [id]); // el envío está en curso: Evolution aún no respondió
    await post(v.id, sent(inst, 'RACE-0000000000000001', { conversation: 'Respuesta en vuelo' }));
    await runEvents();
    expect(await countOf('messages')).toBe(2); // no se creó nada: el aviso espera
    expect((await admin.query(`SELECT status FROM webhook_events ORDER BY received_at DESC LIMIT 1`)).rows[0].status).toBe('pending');
    await admin.query(`UPDATE messages SET status = 'sent', external_id = 'RACE-0000000000000001', next_attempt_at = NULL WHERE id = $1`, [id]); // llegó la respuesta de Evolution
    await runEventsAt(30_000);
    expect(await countOf('messages')).toBe(2);
    expect((await admin.query(`SELECT status FROM webhook_events ORDER BY received_at DESC LIMIT 1`)).rows[0].status).toBe('done');
  });

  it('si el envío en vuelo nunca anota su id, pasada la ventana el aviso se registra como del teléfono', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'IN-0000000000000003', { conversation: 'Hola' }));
    await runEvents();
    const conv = (await convOf(v.id))!.id as string;
    const id = await queueOut(conv, v.id, 'Nunca sale');
    await admin.query(`UPDATE messages SET attempts = 1 WHERE id = $1`, [id]);
    await post(v.id, sent(inst, 'LATE-0000000000000001', { conversation: 'Lo escribí en el teléfono' }));
    await runEvents();
    expect(await countOf('messages', `external_id = 'LATE-0000000000000001'`)).toBe(0);
    await runEventsAt(3 * 60_000);
    expect(await countOf('messages', `external_id = 'LATE-0000000000000001'`)).toBe(1);
  });

  it('es una respuesta humana: detiene el cronómetro de SLA y NO cambia el dueño, el estado ni los no leídos; reutiliza al contacto y la conversación', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'IN-0000000000000004', { conversation: 'Hola' }));
    await runEvents();
    const conv = (await convOf(v.id))!.id as string;
    await admin.query(`UPDATE conversations SET owner_id = $1, status = 'working', assigned_at = now() WHERE id = $2`, [IDS.alice, conv]);
    await admin.query(`INSERT INTO response_timers(id, organization_id, conversation_id, kind, owner_id, started_at, due_at) VALUES (gen_random_uuid(), $1, $2, 'followup', $3, now() - interval '5 minutes', now() + interval '10 minutes')`, [ORG_A, conv, IDS.alice]);
    const before = (await convOf(v.id))!;
    await post(v.id, sent(inst, 'PH-0000000000000003', { conversation: 'Ya te escribo' }));
    await runEvents();
    const after = (await convOf(v.id))!;
    expect(after).toMatchObject({ id: conv, owner_id: IDS.alice, status: 'working', unread_count: before['unread_count'], queue_id: before['queue_id'] });
    expect(after['last_inbound_at']).toEqual(before['last_inbound_at']);
    const timer = (await admin.query(`SELECT stop_reason, replied_message_id, stopped_at FROM response_timers WHERE conversation_id = $1`, [conv])).rows[0];
    expect(timer.stop_reason).toBe('human_reply');
    expect(timer.replied_message_id).toBe((await admin.query(`SELECT id FROM messages WHERE external_id = 'PH-0000000000000003'`)).rows[0].id);
    expect(await countOf('contacts')).toBe(1);
    expect(await countOf('conversations')).toBe(1);
  });

  it('una imagen escrita desde el teléfono queda como mensaje de salida con su adjunto por descargar', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082', 'hex');
    await post(v.id, sent(inst, 'PH-IMG-0000000001', { imageMessage: { mimetype: 'image/png', caption: 'tu cotización' }, base64: png.toString('base64') } as never));
    await runEvents();
    expect((await admin.query(`SELECT direction, sender_type, kind, body FROM messages`)).rows).toEqual([{ direction: 'out', sender_type: 'human', kind: 'image', body: 'tu cotización' }]);
    expect((await admin.query(`SELECT state, source_media_id FROM message_attachments`)).rows[0]).toMatchObject({ state: 'pending' });
  });

  it('grupos, estados de WhatsApp y reacciones escritos desde el teléfono siguen sin entrar', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, sent(inst, 'G-PH-0000000000001', { conversation: 'grupo' }, '120363424375113025', { remoteJid: '120363424375113025@g.us' }));
    await post(v.id, evt(inst, 'messages.upsert', { key: { remoteJid: 'status@broadcast', fromMe: true, id: 'S-PH-000000000001' }, message: { conversation: 'estado' }, messageTimestamp: Math.floor(Date.now() / 1000) }));
    await post(v.id, sent(inst, 'R-PH-0000000000001', { reactionMessage: { key: { remoteJid: '593990000002@s.whatsapp.net', fromMe: false, id: 'X' }, text: '👍' } }));
    await runEvents();
    expect(await countOf('messages')).toBe(0);
    expect(await countOf('contacts')).toBe(0);
  });

  it('aislamiento A↔B: el mensaje de una empresa no entra en otra, ni siquiera con el mismo id ni por la dirección de la otra', async () => {
    const a = await mk(T.alice);
    const b = await mk(T.bob, 'Chip de Luna');
    const instA = await instanceOf(a.id);
    const instB = await instanceOf(b.id);
    await post(a.id, sent(instA, 'SAME-0000000000001', { conversation: 'de A' }));
    await post(b.id, sent(instA, 'CROSS-000000000001', { conversation: 'a la dirección de B con la instancia de A' })); // la instancia no es de esta conexión
    await runEvents(ORG_A);
    await runEvents(ORG_B);
    expect(await countOf('messages', `organization_id = '${ORG_B}'`)).toBe(0);
    expect(await countOf('contacts', `organization_id = '${ORG_B}'`)).toBe(0);
    await post(b.id, sent(instB, 'SAME-0000000000001', { conversation: 'de B' })); // el mismo id en otra empresa es otro mensaje
    await runEvents(ORG_B);
    expect(await countOf('messages', `organization_id = '${ORG_A}'`)).toBe(1);
    expect(await countOf('messages', `organization_id = '${ORG_B}'`)).toBe(1);
    expect((await admin.query(`SELECT body FROM messages WHERE organization_id = $1`, [ORG_A])).rows[0].body).toBe('de A');
  });
});

describe('ponerse al día con Evolution (v19 B3)', () => {
  const rec = (id: string, ageH: number, body: string, over: { who?: string; fromMe?: boolean; message?: Record<string, unknown> } = {}): Record<string, unknown> => {
    const who = over.who ?? '593990000002';
    return { key: { remoteJid: `${who}@s.whatsapp.net`, remoteJidAlt: `${who}@s.whatsapp.net`, fromMe: over.fromMe ?? false, id, participant: '' }, pushName: 'Cliente Prueba', status: 'DELIVERY_ACK', message: over.message ?? { conversation: body }, messageType: 'conversation', messageTimestamp: Math.floor(Date.now() / 1000 - ageH * 3600), instanceId: 'i-1', source: 'android' };
  };
  const give = (instance: string, records: Array<Record<string, unknown>>): void => void fake().stored.set(instance, records);
  const catchUp = async (token: string, id: string, hours?: number) => call('POST', `/qr-channels/${id}/catch-up`, token, hours === undefined ? {} : { hours });
  interface Result { found: number; recovered: number; existing: number; truncated: boolean; hours: number }

  it('lo que Evolution tiene y la plataforma no, entra a la bandeja por el mismo camino (contacto, conversación, mensaje con su hora real); repetir no duplica; es histórico', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    give(inst, [rec('REC-0000000000001', 60, 'Hola, ¿precio?'), rec('REC-0000000000002', 59, 'Quedo atento'), rec('REC-0000000000003', 3, 'Buenas')]);
    const r = await catchUp(T.alice, v.id, 96);
    expect(r.status).toBe(200);
    expect(await json<Result>(r)).toMatchObject({ found: 3, recovered: 3, existing: 0, truncated: false, hours: 96 });
    await runEvents();
    await runEvents();
    expect(await countOf('messages')).toBe(3);
    const rows = (await admin.query(`SELECT body, direction, meta, sent_at FROM messages ORDER BY sent_at`)).rows as Array<{ body: string; direction: string; meta: Record<string, unknown>; sent_at: Date }>;
    expect(rows.map((x) => x.body)).toEqual(['Hola, ¿precio?', 'Quedo atento', 'Buenas']);
    expect(rows.every((x) => x.direction === 'in' && x.meta['recovered'] === true)).toBe(true);
    expect(Date.now() - rows[0]!.sent_at.getTime()).toBeGreaterThan(59 * HOUR); // conserva la hora REAL de WhatsApp, no la de hoy
    const conv = await convOf(v.id);
    expect(conv?.['unread_count']).toBe(3);
    expect(await countOf('contacts')).toBe(1);
    // repetir la pasada: ya existen, no se pone nada en cola ni se duplica
    expect(await json<Result>(await catchUp(T.alice, v.id, 96))).toMatchObject({ found: 3, recovered: 0, existing: 3 });
    await runEvents();
    expect(await countOf('messages')).toBe(3);
    const q = await qrRow(v.id);
    expect(q['last_catch_up_found']).toBe(3);
    expect(q['last_catch_up_recovered']).toBe(0);
    expect(q['last_catch_up_error']).toBeNull();
    // la lista de conexiones muestra el resultado, sin teléfonos ni textos
    const list = await json<{ items: Array<{ id: string; catch_up: { found: number; recovered: number; truncated: boolean; error: string | null } | null }> }>(await call('GET', '/qr-channels', T.alice));
    expect(list.items.find((i) => i.id === v.id)?.catch_up).toMatchObject({ found: 3, recovered: 0, truncated: false, error: null });
  });

  it('lo que ya recibió el webhook no se vuelve a traer; un mensaje escrito desde el teléfono entra como de salida; los grupos no', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    await post(v.id, upsert(inst, 'LIVE-000000000001', { conversation: 'ya llegó por el webhook' }));
    await runEvents();
    const group = rec('GRP-0000000000001', 18, 'grupo');
    (group['key'] as Record<string, unknown>)['remoteJid'] = '120363424375113025@g.us';
    give(inst, [rec('LIVE-000000000001', 0.1, 'ya llegó por el webhook'), rec('OLD-0000000000001', 20, 'se perdió'), rec('PH-00000000000001', 19, 'respuesta desde el teléfono', { fromMe: true }), group]);
    expect(await json<Result>(await catchUp(T.alice, v.id, 48))).toMatchObject({ found: 3, recovered: 2, existing: 1 });
    await runEvents();
    expect(await countOf('messages')).toBe(3);
    const phone = (await admin.query(`SELECT direction, sender_type, meta FROM messages WHERE external_id = 'PH-00000000000001'`)).rows[0] as { direction: string; sender_type: string; meta: Record<string, unknown> };
    expect(phone).toMatchObject({ direction: 'out', sender_type: 'human' });
    expect(phone.meta['origin']).toBe('device');
  });

  it('un mensaje recuperado de días atrás no dispara reglas ni cronómetros ni saludos; el hecho se emite marcado como histórico', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    const seen: Array<{ type: string; historical: boolean }> = [];
    const off = app.get(DomainEventBus).subscribe((_tx, e) => {
      seen.push({ type: e.type, historical: e.type === 'message_received' && e.historical === true });
      return Promise.resolve();
    });
    give(inst, [rec('HIS-0000000000001', 30, 'mensaje viejo')]);
    await catchUp(T.alice, v.id, 48);
    await runEvents();
    off();
    expect(seen.filter((e) => e.type === 'message_received')).toEqual([{ type: 'message_received', historical: true }]);
    expect(await countOf('messages', `sender_type = 'automation'`)).toBe(0);
  });

  it('hours se valida (1 a 168); una asesora no puede; otra empresa no la ve (404); una instancia que ya no existe da 409', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    expect((await catchUp(T.alice, v.id, 0)).status).toBe(400);
    expect((await catchUp(T.alice, v.id, 169)).status).toBe(400);
    expect((await call('POST', `/qr-channels/${v.id}/catch-up`, T.alice, { hours: 24, otro: 1 })).status).toBe(400);
    expect((await catchUp(T.carol, v.id, 24)).status).toBe(403);
    expect((await catchUp(T.bob, v.id, 24)).status).toBe(404);
    expect((await call('POST', `/qr-channels/${v.id}/catch-up`, undefined, { hours: 24 })).status).toBe(401);
    expect((await catchUp(T.alice, v.id)).status).toBe(200); // sin hours: 48 por omisión
    fake().instances.delete(inst);
    const gone = await catchUp(T.alice, v.id, 24);
    expect(gone.status).toBe(409);
    expect((await json<{ error: { code: string } }>(gone)).error.code).toBe('QR_INSTANCE_MISSING');
  });

  it('si hay más mensajes que el tope de lectura se dice (truncated) y los recientes sí entran', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await open(v.id);
    app.get(QrCatchUpService).maxRecords = 1000;
    give(inst, Array.from({ length: 1005 }, (_x, i) => rec(`BIG-${String(i).padStart(12, '0')}`, 40 - i / 100, `m${i}`, { who: `59399${String(1000 + (i % 7)).padStart(7, '0')}` })));
    const r = await json<Result>(await catchUp(T.alice, v.id, 48));
    expect(r.truncated).toBe(true);
    expect(r.found).toBe(1000);
    expect((await qrRow(v.id))['last_catch_up_truncated']).toBe(true);
  });

  it('la tarea automática: solo sesiones abiertas, y un fallo de Evolution deja constancia sin tumbar la tarea', async () => {
    const open1 = await mk(T.alice, 'Abierta');
    const closed = await mk(T.alice, 'Caída');
    await open(open1.id);
    const i1 = await instanceOf(open1.id);
    give(i1, [rec('JOB-0000000000001', 10, 'desde la tarea')]);
    const job = app.get(QrCatchUpJob);
    const now = new Date();
    expect(await job.run(now)).toBe(1);
    await runEvents();
    expect(await countOf('messages')).toBe(1);
    expect((await qrRow(closed.id))['last_catch_up_at']).toBeNull();
    expect(((await qrRow(open1.id))['last_catch_up_at'] as Date).getTime()).toBe(now.getTime());
    // Evolution ya no tiene la instancia: la tarea no lanza y anota el motivo
    fake().instances.delete(i1);
    expect(await job.run(new Date(now.getTime() + 10 * 60_000))).toBe(0);
    expect((await qrRow(open1.id))['last_catch_up_error']).toMatch(/No se pudo leer del servidor de WhatsApp por QR/);
  });
});

describe('ventana de la pasada automática (v19 B3)', () => {
  it('sin pasada previa mira 7 días; con una previa, desde ella menos 15 min, y nunca más atrás de 48 h', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    expect(autoWindowStart(null, now).toISOString()).toBe('2026-11-10T12:00:00.000Z');
    expect(autoWindowStart(new Date('2026-11-17T11:50:00Z'), now).toISOString()).toBe('2026-11-17T11:35:00.000Z');
    expect(autoWindowStart(new Date('2026-11-10T00:00:00Z'), now).toISOString()).toBe('2026-11-15T12:00:00.000Z');
  });
});

describe('contactos por su código @lid cuando WhatsApp no entrega el teléfono (ADR-73)', () => {
  const LID = '257720267587711@lid';
  const lidMsg = (instance: string, id: string, text: string, over: { lid?: string; alt?: string; name?: string } = {}) =>
    evt(instance, 'messages.upsert', { key: { remoteJid: over.lid ?? LID, ...(over.alt ? { remoteJidAlt: over.alt } : {}), fromMe: false, id, participant: '' }, pushName: over.name ?? 'Cliente Lid', status: 'DELIVERY_ACK', message: { conversation: text }, messageType: 'conversation', messageTimestamp: Math.floor(Date.now() / 1000), instanceId: 'i-1', source: 'ios' });
  const contactsOf = async (org = ORG_A) => (await admin.query(`SELECT c.id, c.name, c.source, (SELECT count(*)::int FROM contact_phones p WHERE p.contact_id = c.id AND p.deleted_at IS NULL) AS phones FROM contacts c WHERE c.organization_id = $1 AND c.deleted_at IS NULL ORDER BY c.created_at`, [org])).rows as Array<{ id: string; name: string; source: string; phones: number }>;
  const idsOf = async (org = ORG_A) => (await admin.query(`SELECT contact_id, kind, value FROM contact_identities WHERE organization_id = $1`, [org])).rows as Array<{ contact_id: string; kind: string; value: string }>;
  const setup = async () => {
    const v = await mk(T.alice);
    await open(v.id);
    return { v, inst: await instanceOf(v.id) };
  };

  it('un mensaje solo con @lid crea un contacto SIN teléfono con el nombre de su perfil, su identidad y su conversación; el siguiente mensaje del mismo código es el mismo contacto', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID1-0000000000001', 'Hola, ¿precio?'));
    await runEvents();
    const [c] = await contactsOf();
    expect(c).toMatchObject({ name: 'Cliente Lid', source: 'whatsapp', phones: 0 });
    expect(await idsOf()).toEqual([{ contact_id: c!.id, kind: 'wa_lid', value: LID }]);
    expect((await convOf(v.id))?.['peer_id']).toBe(LID);
    expect(await countOf('messages')).toBe(1);
    expect(await countOf('contact_tags', `contact_id = '${c!.id}'`)).toBe(0); // la etiqueta Lead ya no se pone sola: la coloca el asesor
    await post(v.id, lidMsg(inst, 'LID1-0000000000002', 'Sigo aquí'));
    await runEvents();
    expect(await contactsOf()).toHaveLength(1);
    expect(await countOf('messages')).toBe(2);
    expect(await countOf('conversations')).toBe(1);
  });

  it('sin nombre de perfil se llama «Contacto sin teléfono»', async () => {
    const { v, inst } = await setup();
    const body = lidMsg(inst, 'LID2-0000000000001', 'hola');
    (body.data as Record<string, unknown>)['pushName'] = '';
    await post(v.id, body);
    await runEvents();
    expect((await contactsOf())[0]!.name).toBe('Contacto sin teléfono');
  });

  it('un contacto con nombre automático toma el del perfil cuando llega, y un nombre ya puesto no se pisa', async () => {
    const { v, inst } = await setup();
    const sinNombre = lidMsg(inst, 'LIDN-0000000000001', 'hola');
    (sinNombre.data as Record<string, unknown>)['pushName'] = '';
    await post(v.id, sinNombre);
    await runEvents();
    await post(v.id, lidMsg(inst, 'LIDN-0000000000002', 'soy Ana', { name: 'Ana Ruiz' }));
    await runEvents();
    expect((await contactsOf())[0]!.name).toBe('Ana Ruiz');
    await post(v.id, lidMsg(inst, 'LIDN-0000000000003', 'otra vez', { name: 'Otro Nombre' }));
    await runEvents();
    expect((await contactsOf())[0]!.name).toBe('Ana Ruiz');
  });

  it('cuando después llega el teléfono (remoteJidAlt) el MISMO contacto lo aprende: no se duplica y el teléfono queda como principal', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID3-0000000000001', 'primero sin teléfono'));
    await runEvents();
    await post(v.id, lidMsg(inst, 'LID3-0000000000002', 'ahora con teléfono', { alt: '593991230001@s.whatsapp.net' }));
    await runEvents();
    const cs = await contactsOf();
    expect(cs).toHaveLength(1);
    expect(cs[0]!.phones).toBe(1);
    expect((await admin.query(`SELECT e164, is_primary FROM contact_phones WHERE contact_id = $1`, [cs[0]!.id])).rows[0]).toEqual({ e164: '+593991230001', is_primary: true });
    expect(await countOf('conversations')).toBe(1);
  });

  it('con teléfono y código desde el primer mensaje se guarda el par; un mensaje posterior solo con el código es la misma persona', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID4-0000000000001', 'con teléfono', { alt: '593991230002@s.whatsapp.net' }));
    await runEvents();
    const [c] = await contactsOf();
    expect(c!.phones).toBe(1);
    expect(await idsOf()).toEqual([{ contact_id: c!.id, kind: 'wa_lid', value: LID }]);
    await post(v.id, lidMsg(inst, 'LID4-0000000000002', 'esta vez sin teléfono'));
    await runEvents();
    expect(await contactsOf()).toHaveLength(1);
    expect(await countOf('messages')).toBe(2);
  });

  it('si el teléfono que llega ya era de OTRO contacto NO se fusionan: queda constancia en la auditoría y cada contacto sigue como estaba', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID5-0000000000001', 'sin teléfono')); // contacto A, solo con código
    await post(v.id, upsert(inst, 'PH5-0000000000001', { conversation: 'desde su teléfono' }, '593991230003')); // contacto B, con teléfono
    await runEvents();
    expect(await contactsOf()).toHaveLength(2);
    await post(v.id, lidMsg(inst, 'LID5-0000000000002', 'ahora trae el teléfono de B', { alt: '593991230003@s.whatsapp.net' }));
    await runEvents();
    const cs = await contactsOf();
    expect(cs).toHaveLength(2); // sin fusión automática
    expect(cs.map((c) => c.phones).sort()).toEqual([0, 1]);
    const conflict = (await admin.query(`SELECT entity_id, new_value FROM audit_logs WHERE organization_id = $1 AND field = 'wa_lid_conflict'`, [ORG_A])).rows as Array<{ entity_id: string; new_value: { other_contact_id: string } }>;
    expect(conflict).toHaveLength(1);
    const withPhone = cs.find((c) => c.phones === 1)!;
    expect(conflict[0]!.entity_id).toBe(withPhone.id);
    expect(conflict[0]!.new_value.other_contact_id).toBe(cs.find((c) => c.phones === 0)!.id);
  });

  it('responder a un contacto sin teléfono falla con su motivo (lid_no_phone) y NO manda nada a los dígitos del código; con el teléfono ya conocido sale al teléfono', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID6-0000000000001', 'hola'));
    await runEvents();
    const conv = (await convOf(v.id))!['id'] as string;
    const id = await queueOut(conv, v.id, 'te respondo');
    expect(await dispatch(id)).toMatchObject({ outcome: 'failed' });
    expect(fake().sent).toHaveLength(0);
    expect((await msg(id))['meta']).toMatchObject({ error_code: 'lid_no_phone' });
    expect(String((await msg(id))['error'])).toMatch(/no nos entregó el teléfono/);
    // llega el teléfono: ahora se responde a ESE teléfono, no a los dígitos del código
    await post(v.id, lidMsg(inst, 'LID6-0000000000002', 'ahora sí', { alt: '593991230004@s.whatsapp.net' }));
    await runEvents();
    const id2 = await queueOut(conv, v.id, 'ya te veo');
    expect(await dispatch(id2)).toEqual({ outcome: 'sent' });
    expect(fake().sent).toHaveLength(1);
    expect(fake().sent[0]!.to).toBe('593991230004');
  });

  it('un contacto con teléfono cuya conversación quedó con el código como destino también recibe al teléfono (antes habría ido a los dígitos del código)', async () => {
    const { v, inst } = await setup();
    await post(v.id, lidMsg(inst, 'LID7-0000000000001', 'hola', { alt: '593991230005@s.whatsapp.net' }));
    await runEvents();
    expect((await convOf(v.id))?.['peer_id']).toBe(LID);
    const id = await queueOut((await convOf(v.id))!['id'] as string, v.id, 'respuesta');
    expect(await dispatch(id)).toEqual({ outcome: 'sent' });
    expect(fake().sent[0]!.to).toBe('593991230005');
  });

  it('aislamiento A↔B: el mismo código en otra empresa es otro contacto y su identidad no se ve desde la primera', async () => {
    const a = await mk(T.alice);
    const b = await mk(T.bob, 'Chip de Luna');
    await open(a.id);
    const instA = await instanceOf(a.id);
    const instB = await instanceOf(b.id);
    fake().setState(instB, 'open');
    await post(a.id, lidMsg(instA, 'ISO-0000000000001', 'en A'));
    await post(b.id, lidMsg(instB, 'ISO-0000000000001', 'en B', { name: 'Otra persona' }));
    await runEvents(ORG_A);
    await runEvents(ORG_B);
    expect((await contactsOf(ORG_A)).map((c) => c.name)).toEqual(['Cliente Lid']);
    expect((await contactsOf(ORG_B)).map((c) => c.name)).toEqual(['Otra persona']);
    expect(await idsOf(ORG_A)).toHaveLength(1);
    expect(await idsOf(ORG_B)).toHaveLength(1);
    expect((await idsOf(ORG_A))[0]!.contact_id).not.toBe((await idsOf(ORG_B))[0]!.contact_id);
  });

  it('«ponerse al día»: un @lid con teléfono en OTRO registro del mismo código se resuelve por ese teléfono; sin ninguno entra como contacto sin teléfono', async () => {
    const { v, inst } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const rec = (id: string, lid: string, ageH: number, alt?: string): Record<string, unknown> => ({ key: { remoteJid: lid, ...(alt ? { remoteJidAlt: alt } : {}), fromMe: false, id }, pushName: 'Desde historial', message: { conversation: `m-${id}` }, messageType: 'conversation', messageTimestamp: now - ageH * 3600 });
    const A = '111111111111@lid';
    const B = '222222222222@lid';
    fake().stored.set(inst, [rec('H-A-00000000001', A, 30), rec('H-A-00000000002', A, 20, '593991230006@s.whatsapp.net'), rec('H-B-00000000001', B, 10)]);
    const r = await call('POST', `/qr-channels/${v.id}/catch-up`, T.alice, { hours: 48 });
    expect(r.status).toBe(200);
    expect(await json<{ found: number; recovered: number }>(r)).toMatchObject({ found: 3, recovered: 3 });
    await runEvents();
    const cs = await contactsOf();
    expect(cs).toHaveLength(2);
    expect(cs.map((c) => c.phones).sort()).toEqual([0, 1]); // A: con teléfono (por el registro hermano); B: sin teléfono
    expect(await countOf('messages')).toBe(3);
    expect((await idsOf()).map((i) => i.value).sort()).toEqual([A, B]);
  });
});

describe('teléfonos que Evolution entrega en algunos registros (withKnownPhones, ADR-73)', () => {
  const R = (lid: string, id: string, alt?: string): Record<string, unknown> => ({ key: { remoteJid: lid, ...(alt ? { remoteJidAlt: alt } : {}), fromMe: false, id } });
  it('copia el teléfono a los registros del mismo código que no lo traen, sin tocar los originales ni los de otros códigos', () => {
    const a = R('100000@lid', 'a');
    const b = R('100000@lid', 'b', '593990000009@s.whatsapp.net');
    const c = R('200000@lid', 'c');
    const d = { key: { remoteJid: '593990000010@s.whatsapp.net', id: 'd' } };
    const out = withKnownPhones([a, b, c, d]);
    expect((out[0]!['key'] as Record<string, unknown>)['remoteJidAlt']).toBe('593990000009@s.whatsapp.net');
    expect((out[2]!['key'] as Record<string, unknown>)['remoteJidAlt']).toBeUndefined();
    expect(out[3]).toBe(d);
    expect((a['key'] as Record<string, unknown>)['remoteJidAlt']).toBeUndefined(); // el original no cambió
  });
});

describe('volumen enviado por conexión QR (informativo, sin tope)', () => {
  it('la lista y el detalle dicen cuántos mensajes envió la plataforma en 24 h; lo escrito desde el teléfono no cuenta', async () => {
    const v = await mk(T.alice);
    await open(v.id);
    type V = { volume: { sent_24h: number } };
    const listed = async () => (await json<{ items: Array<V & { id: string }> }>(await call('GET', '/qr-channels', T.alice))).items.find((i) => i.id === v.id)?.volume;
    expect(await listed()).toEqual({ sent_24h: 0 });
    // hace falta una conversación: la abre un cliente
    await post(v.id, upsert(await instanceOf(v.id), 'VOL-IN-0000000001', { conversation: 'hola' }));
    await runEvents();
    const insert = (n: number, origin: string | null) =>
      admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, external_id, meta) SELECT gen_random_uuid(), $1, c.id, $2, 'out', 'human', 'text', 'x', 'sent', now() - interval '1 hour', $3 || g::text, $4::jsonb FROM generate_series(1, $5) g CROSS JOIN LATERAL (SELECT id FROM conversations WHERE channel_account_id = $2 LIMIT 1) c`, [ORG_A, v.id, `VOL-${origin ?? 'p'}-${randomBytes(4).toString('hex')}-`, origin ? JSON.stringify({ origin }) : '{}', n]);
    await insert(27, null);
    await insert(50, 'device'); // del teléfono: no cuenta
    expect(await listed()).toEqual({ sent_24h: 27 });
    expect((await json<V>(await call('GET', `/qr-channels/${v.id}`, T.alice))).volume).toEqual({ sent_24h: 27 });
    // a otra empresa no le sale nada de esta conexión
    expect((await call('GET', `/qr-channels/${v.id}`, T.bob)).status).toBe(404);
  });
});

describe('clics de anuncio por WhatsApp QR (v20 · ADR-55)', () => {
  const adMsg = (instance: string, id: string, o: { clid?: string | null; ad?: string; title?: string; app?: string; who?: string; lid?: string; ageH?: number } = {}) =>
    evt(instance, 'messages.upsert', {
      key: { remoteJid: o.lid ?? `${o.who ?? '593990000002'}@s.whatsapp.net`, ...(o.lid ? {} : { remoteJidAlt: `${o.who ?? '593990000002'}@s.whatsapp.net` }), fromMe: false, id, participant: '' },
      pushName: 'Cliente Anuncio',
      status: 'DELIVERY_ACK',
      message: { conversation: 'Hola, vengo del anuncio' },
      messageType: 'conversation',
      messageTimestamp: Math.floor(Date.now() / 1000 - (o.ageH ?? 0) * 3600),
      instanceId: 'i-1',
      source: 'android',
      contextInfo: { externalAdReply: { title: o.title ?? 'Cupos abiertos', body: 'Escríbenos', ...(o.clid === null ? {} : { ctwaClid: o.clid ?? 'CLID-PRUEBA-0001' }), sourceId: o.ad ?? '120210000000000001', sourceUrl: 'https://fb.me/ejemplo', sourceApp: o.app ?? 'instagram', mediaType: 1, thumbnail: { '0': 255, '1': 216 } } },
    });
  const setup = async () => {
    const v = await mk(T.alice);
    await open(v.id);
    return { v, inst: await instanceOf(v.id) };
  };
  const contact = async (org = ORG_A) => (await admin.query(`SELECT id, channel, ctwa_cl_id, first_touch_ad_id, last_touch_ad_id, first_touch_ad, last_touch_ad, first_touch_source FROM contacts WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY created_at`, [org])).rows as Array<Record<string, string | null>>;
  const metaEvents = async (org = ORG_A) => (await admin.query(`SELECT type, status, payload FROM meta_events WHERE organization_id = $1 ORDER BY created_at`, [org])).rows as Array<{ type: string; status: string; payload: { event_id: string; user_data: Record<string, unknown>; custom_data: Record<string, unknown> } }>;

  it('un mensaje con anuncio deja en el contacto el click id, el id del anuncio y el titular (primer y último toque), el canal de la red y el historial, y NO deja ningún evento hacia Meta (el Lead de los chats se quitó el 2026-11-23)', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000001'));
    await runEvents();
    const [c] = await contact();
    expect(c).toMatchObject({ channel: 'instagram', ctwa_cl_id: 'CLID-PRUEBA-0001', first_touch_ad_id: '120210000000000001', last_touch_ad_id: '120210000000000001', first_touch_source: 'meta_ctwa' });
    expect(c!['first_touch_ad']).toBeNull(); // el titular NO es el nombre del anuncio (v20): vive en el historial y en el anuncio, no en el nombre
    // ADR-90: queda anotada la conexión por la que entró el clic; decide a qué cuenta de WhatsApp Business se mandan sus eventos
    const route = (await admin.query(`SELECT c.ctwa_channel_account_id AS contact, t.channel_account_id AS touch FROM contacts c JOIN contact_touch_events t ON t.contact_id = c.id WHERE c.id = $1`, [c!['id']])).rows[0];
    expect(route).toEqual({ contact: v.id, touch: v.id });
    const touches = (await admin.query(`SELECT kind, ad_id, ctwa_clid, headline, source_url FROM contact_touch_events WHERE contact_id = $1`, [c!['id']])).rows;
    expect(touches).toEqual([{ kind: 'ad_click', ad_id: '120210000000000001', ctwa_clid: 'CLID-PRUEBA-0001', headline: 'Cupos abiertos', source_url: 'https://fb.me/ejemplo' }]);
    expect(await metaEvents()).toHaveLength(0);
    expect(await countOf('contact_tags', `contact_id = '${c!['id']}'`)).toBe(0); // la etiqueta Lead no se pone sola: la coloca el asesor
  });

  it('Facebook como red: el contacto nuevo queda con canal «facebook»; sin red reconocible, también facebook (regla de siempre)', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000002', { app: 'facebook', who: '593990000011' }));
    await post(v.id, adMsg(inst, 'ADI-0000000000003', { app: 'whatsapp', who: '593990000012', clid: 'CLID-PRUEBA-0002' }));
    await runEvents();
    const rows = await contact();
    expect(rows.map((r) => r['channel']).sort()).toEqual(['facebook', 'facebook']);
  });

  it('el mismo clic repetido no duplica (ni contacto, ni toque, ni evento); un clic de OTRO anuncio cambia el último toque y conserva el primero', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000004'));
    await runEvents();
    await post(v.id, adMsg(inst, 'ADI-0000000000005')); // otro mensaje con el MISMO clic
    await runEvents();
    expect(await contact()).toHaveLength(1);
    expect(await countOf('contact_touch_events', `kind = 'ad_click'`)).toBe(1);
    expect(await metaEvents()).toHaveLength(0);
    await post(v.id, adMsg(inst, 'ADI-0000000000006', { clid: 'CLID-PRUEBA-0003', ad: '120210000000000002', title: 'Otro anuncio' }));
    await runEvents();
    const [c] = await contact();
    expect(c).toMatchObject({ first_touch_ad_id: '120210000000000001', last_touch_ad_id: '120210000000000002', ctwa_cl_id: 'CLID-PRUEBA-0003' });
    expect(await countOf('contact_touch_events', `kind = 'ad_click'`)).toBe(2);
    expect(await metaEvents()).toHaveLength(0);
  });

  it('sin click id no se registra atribución (el contacto entra normal, con su toque de primer mensaje y sin evento)', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000007', { clid: null }));
    await runEvents();
    const [c] = await contact();
    expect(c).toMatchObject({ channel: 'whatsapp', ctwa_cl_id: null, first_touch_ad_id: null });
    expect(await metaEvents()).toHaveLength(0);
    expect(await countOf('contact_touch_events', `kind = 'message_in'`)).toBe(1);
  });

  it('un clic de hace más de 7 días se guarda en el contacto y el historial pero NO genera evento hacia Meta (Meta no lo aceptaría)', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000008', { ageH: 9 * 24 }));
    await runEvents();
    expect((await contact())[0]).toMatchObject({ ctwa_cl_id: 'CLID-PRUEBA-0001', first_touch_ad_id: '120210000000000001' });
    expect(await countOf('contact_touch_events', `kind = 'ad_click'`)).toBe(1);
    expect(await metaEvents()).toHaveLength(0);
    expect(await countOf('contact_tags', `true`)).toBe(0);
  });

  it('un clic que llega de un contacto con solo su código @lid (sin teléfono) también se atribuye (sin teléfono) y no deja evento hacia Meta', async () => {
    const { v, inst } = await setup();
    await post(v.id, adMsg(inst, 'ADI-0000000000009', { lid: '257720267587799@lid' }));
    await runEvents();
    const [c] = await contact();
    expect(c).toMatchObject({ ctwa_cl_id: 'CLID-PRUEBA-0001', last_touch_ad_id: '120210000000000001' });
    expect(await countOf('contact_phones')).toBe(0);
    expect(await metaEvents()).toHaveLength(0);
  });

  it('lo que llega por «ponerse al día» también atribuye (histórico) y repetir la pasada no duplica', async () => {
    const { v, inst } = await setup();
    const rec = { key: { remoteJid: '593990000021@s.whatsapp.net', remoteJidAlt: '593990000021@s.whatsapp.net', fromMe: false, id: 'ADI-HIST-0000001' }, pushName: 'Desde historial', message: { conversation: 'hola' }, messageType: 'conversation', messageTimestamp: Math.floor(Date.now() / 1000 - 5 * 3600), contextInfo: { externalAdReply: { title: 'Cupos', ctwaClid: 'CLID-HIST-0001', sourceId: '120210000000000003', sourceApp: 'facebook', sourceUrl: 'https://fb.me/h' } } };
    fake().stored.set(inst, [rec]);
    expect((await call('POST', `/qr-channels/${v.id}/catch-up`, T.alice, { hours: 24 })).status).toBe(200);
    await runEvents();
    await call('POST', `/qr-channels/${v.id}/catch-up`, T.alice, { hours: 24 });
    await runEvents();
    expect(await contact()).toHaveLength(1);
    expect((await contact())[0]).toMatchObject({ channel: 'facebook', ctwa_cl_id: 'CLID-HIST-0001', last_touch_ad_id: '120210000000000003' });
    expect(await metaEvents()).toHaveLength(0);
  });

  it('aislamiento A↔B: el clic de la empresa A nunca aparece en la B (ni contacto, ni toque, ni evento)', async () => {
    const a = await mk(T.alice);
    const b = await mk(T.bob, 'Chip de Luna');
    await open(a.id);
    fake().setState(await instanceOf(b.id), 'open');
    await post(a.id, adMsg(await instanceOf(a.id), 'ADI-ISO-000000001'));
    await runEvents(ORG_A);
    await runEvents(ORG_B);
    expect(await contact(ORG_A)).toHaveLength(1);
    expect(await contact(ORG_B)).toHaveLength(0);
    expect(await countOf('contact_touch_events', `organization_id = '${ORG_B}'`)).toBe(0);
    expect(await metaEvents(ORG_B)).toHaveLength(0);
  });
});

describe('recuperación de anuncios de avisos guardados (v20 · ADR-55)', () => {
  const JPEG = { '0': 255, '1': 216, '2': 255, '3': 224, '4': 1, '5': 2, '6': 3, '7': 4 };
  const dataOf = (id: string, o: { clid?: string; ad?: string; title?: string; who?: string; ageH?: number; thumb?: boolean } = {}) => ({
    key: { remoteJid: `${o.who ?? '593990000002'}@s.whatsapp.net`, remoteJidAlt: `${o.who ?? '593990000002'}@s.whatsapp.net`, fromMe: false, id, participant: '' },
    pushName: 'Cliente Anuncio',
    message: { conversation: 'Hola, vengo del anuncio' },
    messageType: 'conversation',
    messageTimestamp: Math.floor(Date.now() / 1000 - (o.ageH ?? 2) * 3600),
    contextInfo: { externalAdReply: { title: o.title ?? 'Cupos abiertos', body: 'Escríbenos', ctwaClid: o.clid ?? 'CLID-BF-0001', sourceId: o.ad ?? '120210000000000001', sourceUrl: 'https://fb.me/ejemplo', sourceApp: 'instagram', ...(o.thumb === false ? {} : { thumbnail: JPEG }) } },
  });
  /** Un aviso ya guardado (como los de antes de leer los anuncios), con el mensaje ya ingerido SIN atribución. */
  const stored = async (v: View, inst: string, id: string, o: Parameters<typeof dataOf>[1] = {}, withMessage = true): Promise<void> => {
    if (withMessage) {
      await post(v.id, upsert(inst, id, { conversation: 'Hola, vengo del anuncio' }, o.who ?? '593990000002'));
      await runEvents();
    }
    const payload = { __qr: 1, instance: inst, event: 'messages.upsert', data: dataOf(id, o), media_keys: {} };
    await admin.query(`INSERT INTO webhook_events(id, organization_id, channel_account_id, phone_number_id, payload, payload_hash, status, received_at, processed_at) VALUES (gen_random_uuid(), $1, $2, $3, $4::jsonb, $5, 'done', now() - interval '2 days', now() - interval '2 days')`, [ORG_A, v.id, inst, JSON.stringify(payload), randomBytes(32).toString('hex')]);
  };
  const run = (org = ORG_A) => inOrg(org, () => app.get(AdBackfillService).run(new Date()));
  const contactAds = async (org = ORG_A) => (await admin.query(`SELECT ctwa_cl_id, first_touch_ad_id, last_touch_ad_id, first_touch_ad FROM contacts WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY created_at`, [org])).rows as Array<Record<string, string | null>>;
  const creatives = async (org = ORG_A) => (await admin.query(`SELECT source_id, headline, body, source_url, platform, thumbnail_key, thumbnail_mime FROM ad_creatives WHERE organization_id = $1 ORDER BY source_id`, [org])).rows as Array<Record<string, string | null>>;
  const events = async () => (await admin.query(`SELECT payload, ad_scanned_at FROM webhook_events WHERE payload @> '{"__qr":1}'::jsonb AND payload->'data'->'contextInfo' IS NOT NULL`)).rows as Array<{ payload: Record<string, unknown>; ad_scanned_at: Date | null }>;
  const setup = async () => {
    const v = await mk(T.alice);
    await open(v.id);
    return { v, inst: await instanceOf(v.id) };
  };

  it('aplica el clic al contacto del mensaje con su hora real, recuerda el anuncio con su miniatura UNA vez (los bytes quedan en el almacenamiento) y quita los bytes del aviso; repetir no cambia nada', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-0000000000001');
    const r = await run();
    expect(r).toMatchObject({ scanned: 1, applied: 1, withoutMessage: 0, ads: 1 });
    expect((await contactAds())[0]).toMatchObject({ ctwa_cl_id: 'CLID-BF-0001', first_touch_ad_id: '120210000000000001', last_touch_ad_id: '120210000000000001' });
    const [ad] = await creatives();
    expect(ad).toMatchObject({ source_id: '120210000000000001', headline: 'Cupos abiertos', body: 'Escríbenos', source_url: 'https://fb.me/ejemplo', platform: 'instagram', thumbnail_mime: 'image/jpeg' });
    expect((await app.get(AttachmentsService).read(ad!['thumbnail_key']!)).equals(Buffer.from([255, 216, 255, 224, 1, 2, 3, 4]))).toBe(true);
    const [ev] = await events();
    expect(ev!.ad_scanned_at).not.toBeNull();
    expect(JSON.stringify(ev!.payload)).toContain('[miniatura]');
    expect(JSON.stringify(ev!.payload)).not.toContain('"thumbnail":{');
    // repetir: nada que revisar, nada que cambiar
    expect(await run()).toMatchObject({ scanned: 0, applied: 0 });
    expect(await countOf('contact_touch_events', `kind = 'ad_click'`)).toBe(1);
    expect(await creatives()).toHaveLength(1);
  });

  it('dos avisos del MISMO anuncio: una sola fila de anuncio y una sola miniatura guardada; cada clic distinto queda en el historial', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-0000000000002', { clid: 'CLID-BF-A', who: '593990000031' });
    await stored(v, inst, 'BF-0000000000003', { clid: 'CLID-BF-B', who: '593990000032' });
    expect(await run()).toMatchObject({ scanned: 2, applied: 2, ads: 1 });
    expect(await creatives()).toHaveLength(1);
    expect(await countOf('contact_touch_events', `kind = 'ad_click'`)).toBe(2);
    expect((await creatives())[0]!['thumbnail_key']).not.toBeNull();
  });

  it('un aviso cuyo mensaje nunca se guardó se marca como revisado y no atribuye a nadie; el anuncio sí se recuerda', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-0000000000004', {}, false);
    expect(await run()).toMatchObject({ scanned: 1, applied: 0, withoutMessage: 1, ads: 1 });
    expect(await contactAds()).toHaveLength(0);
    expect((await events())[0]!.ad_scanned_at).not.toBeNull();
  });

  it('ningún clic recuperado genera evento hacia Meta (el Lead de los chats se quitó), ni el viejo ni el reciente', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-0000000000005', { ageH: 9 * 24, clid: 'CLID-BF-VIEJO', who: '593990000041' });
    await stored(v, inst, 'BF-0000000000006', { ageH: 3, clid: 'CLID-BF-NUEVO', who: '593990000042' });
    await run();
    expect(await contactAds()).toHaveLength(2);
    expect((await admin.query(`SELECT count(*)::int AS n FROM meta_events WHERE organization_id = $1`, [ORG_A])).rows[0].n).toBe(0);
  });

  it('camino en vivo: un mensaje con anuncio recuerda el anuncio con su miniatura y el aviso se guarda SIN los bytes', async () => {
    const { v, inst } = await setup();
    await post(v.id, evt(inst, 'messages.upsert', { ...dataOf('BF-LIVE-000000001', { clid: 'CLID-LIVE-1' }), status: 'DELIVERY_ACK', instanceId: 'i-1', source: 'android' }));
    await runEvents();
    const [ad] = await creatives();
    expect(ad).toMatchObject({ source_id: '120210000000000001', thumbnail_mime: 'image/jpeg' });
    expect(ad!['thumbnail_key']).not.toBeNull();
    expect(JSON.stringify((await events())[0]!.payload)).not.toContain('"thumbnail":{');
    expect((await contactAds())[0]).toMatchObject({ ctwa_cl_id: 'CLID-LIVE-1' });
    // el mismo anuncio en otro mensaje no sube otra miniatura
    const key = ad!['thumbnail_key'];
    await post(v.id, evt(inst, 'messages.upsert', { ...dataOf('BF-LIVE-000000002', { clid: 'CLID-LIVE-2', who: '593990000051' }), status: 'DELIVERY_ACK', instanceId: 'i-1', source: 'android' }));
    await runEvents();
    expect((await creatives())).toHaveLength(1);
    expect((await creatives())[0]!['thumbnail_key']).toBe(key);
  });

  it('aislamiento A↔B: la tarea de una empresa no ve los avisos de otra, y un anuncio con el mismo id en otra empresa es otra fila', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-ISO-000000001');
    expect(await run(ORG_B)).toMatchObject({ scanned: 0, applied: 0 });
    expect((await events())[0]!.ad_scanned_at).toBeNull();
    expect(await creatives(ORG_B)).toHaveLength(0);
    await run(ORG_A);
    expect(await creatives(ORG_A)).toHaveLength(1);
    expect(await creatives(ORG_B)).toHaveLength(0);
    expect(await contactAds(ORG_B)).toHaveLength(0);
  });

  it('la tarea recorre las empresas con WhatsApp por QR', async () => {
    const { v, inst } = await setup();
    await stored(v, inst, 'BF-JOB-000000001');
    expect(await app.get(AdBackfillJob).run(new Date())).toBe(1);
    expect(await app.get(AdBackfillJob).run(new Date())).toBe(0);
  });
});

describe('anuncios de la empresa: GET /v1/ads/creatives (v20 · ADR-55)', () => {
  const JPEG = { '0': 255, '1': 216, '2': 255, '3': 224, '4': 1, '5': 2, '6': 3, '7': 4 };
  const adEvent = (instance: string, id: string, ad: string, title: string, app: string) =>
    evt(instance, 'messages.upsert', {
      key: { remoteJid: '593990000002@s.whatsapp.net', remoteJidAlt: '593990000002@s.whatsapp.net', fromMe: false, id, participant: '' },
      pushName: 'Cliente Anuncio',
      status: 'DELIVERY_ACK',
      message: { conversation: 'Hola' },
      messageType: 'conversation',
      messageTimestamp: Math.floor(Date.now() / 1000),
      instanceId: 'i-1',
      source: 'android',
      contextInfo: { externalAdReply: { title, body: 'Escríbenos', ctwaClid: `CLID-${id}`, sourceId: ad, sourceUrl: 'https://fb.me/ejemplo', sourceApp: app, thumbnail: JPEG } },
    });
  const get = (token: string | undefined, query: string) => call('GET', `/ads/creatives${query}`, token);
  const seedAds = async () => {
    const v = await mk(T.alice);
    await open(v.id);
    const inst = await instanceOf(v.id);
    await post(v.id, adEvent(inst, 'ADS-0000000000001', '120210000000000011', 'Define Tu Abdomen', 'instagram'));
    await post(v.id, adEvent(inst, 'ADS-0000000000002', '120210000000000012', 'Spaencasa.Ec', 'facebook'));
    await runEvents();
  };

  it('da el titular, el texto, la dirección, la red y la dirección firmada de la miniatura de cada anuncio pedido; un id que no existe no sale', async () => {
    await seedAds();
    const r = await get(T.alice, '?ids=120210000000000011,120210000000000012,999');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const { items } = await json<{ items: Record<string, { headline: string; body: string; source_url: string; platform: string; thumbnail_url: string | null }> }>(r);
    expect(Object.keys(items).sort()).toEqual(['120210000000000011', '120210000000000012']);
    expect(items['120210000000000011']).toMatchObject({ headline: 'Define Tu Abdomen', body: 'Escríbenos', source_url: 'https://fb.me/ejemplo', platform: 'instagram' });
    expect(items['120210000000000012']).toMatchObject({ headline: 'Spaencasa.Ec', platform: 'facebook' });
    expect(items['120210000000000011']!.thumbnail_url).toMatch(/^https?:\/\//);
  });

  it('incluye los nombres reales de anuncio, conjunto y campaña cuando ya se consultaron, y null mientras no', async () => {
    await seedAds();
    await admin.query(`UPDATE ad_creatives SET ad_name = 'Prefiero sufrir así', adset_name = 'SERVICIOS PASIEL RMKT', campaign_name = 'SERVICIOS PASIEL - RMKT NOV 2026', names_status = 'ok' WHERE source_id = '120210000000000011'`);
    const { items } = await json<{ items: Record<string, { ad_name: string | null; adset_name: string | null; campaign_name: string | null; names_status: string | null }> }>(await get(T.alice, '?ids=120210000000000011,120210000000000012'));
    expect(items['120210000000000011']).toMatchObject({ ad_name: 'Prefiero sufrir así', adset_name: 'SERVICIOS PASIEL RMKT', campaign_name: 'SERVICIOS PASIEL - RMKT NOV 2026', names_status: 'ok' });
    expect(items['120210000000000012']).toMatchObject({ ad_name: null, adset_name: null, campaign_name: null, names_status: null });
  });

  it('también lo ve el asesor (puede ver contactos); sin sesión 401', async () => {
    await seedAds();
    expect((await get(T.carol, '?ids=120210000000000011')).status).toBe(200);
    expect((await get(undefined, '?ids=120210000000000011')).status).toBe(401);
  });

  it('aislamiento A↔B: otra empresa pidiendo el mismo id no obtiene nada del anuncio de la primera', async () => {
    await seedAds();
    const r = await get(T.bob, '?ids=120210000000000011,120210000000000012');
    expect(r.status).toBe(200);
    expect(await json<{ items: Record<string, unknown> }>(r)).toEqual({ items: {} });
  });

  it('valida lo que se pide: sin ids, demasiados (más de 50), caracteres que no son de un id y parámetros de más son 400', async () => {
    expect((await get(T.alice, '')).status).toBe(400);
    expect((await get(T.alice, '?ids=')).status).toBe(400);
    expect((await get(T.alice, `?ids=${Array.from({ length: 51 }, (_x, i) => `a${i}`).join(',')}`)).status).toBe(400);
    expect((await get(T.alice, '?ids=a%27%3B--')).status).toBe(400);
    expect((await get(T.alice, '?ids=abc&otro=1')).status).toBe(400);
    expect((await get(T.alice, `?ids=${'a,'.repeat(10)}b`)).status).toBe(200); // los repetidos se juntan
  });

  it('con el almacenamiento caído el anuncio se responde sin imagen (no rompe la pantalla)', async () => {
    await seedAds();
    const storage = app.get(StorageGateway);
    const spy = vi.spyOn(storage, 'signedUrl').mockRejectedValue(new Error('almacenamiento caído'));
    const r = await json<{ items: Record<string, { headline: string; thumbnail_url: string | null }> }>(await get(T.alice, '?ids=120210000000000011'));
    spy.mockRestore();
    expect(r.items['120210000000000011']).toMatchObject({ headline: 'Define Tu Abdomen', thumbnail_url: null });
  });
});

// ═══════════════════════════════════════════════════════════════════════════ avisos internos y correcciones (ADR-54, enmienda)

describe('avisos internos y correcciones de mensajes por QR', () => {
  const edit = (target: string, text: string) => ({ protocolMessage: { type: 14, key: { id: target }, editedMessage: { conversation: text } } });
  const secretEdit = (target: string) => ({ secretEncryptedMessage: { secretEncType: 2, targetMessageKey: { id: target }, encPayload: 'x' } });
  const later = (e: ReturnType<typeof evt>, s: number) => ({ ...e, data: { ...(e.data as Record<string, unknown>), messageTimestamp: Math.floor(Date.now() / 1000) + s } });
  async function withMessage(): Promise<{ v: View; inst: string; conv: string }> {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, upsert(inst, 'ED-IN-000000000001', { conversation: 'Soy d gu' }));
    await runEvents();
    return { v, inst, conv: (await convOf(v.id))!.id as string };
  }
  const row = async (ext: string) => (await admin.query(`SELECT body, kind, meta FROM messages WHERE external_id = $1`, [ext])).rows[0] as { body: string | null; kind: string; meta: Record<string, unknown> };
  const view = async (conv: string) => (await json<{ items: Array<{ text: string | null; edited: unknown }> }>(await call('GET', `/conversations/${conv}/messages`, T.alice))).items;

  it('un álbum o una señal técnica no crean contacto, conversación ni mensaje; quedan contados como ignorados', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    for (const [id, message] of [['NT-0000000000000001', { albumMessage: { expectedImageCount: 2 } }], ['NT-0000000000000002', { protocolMessage: { type: 18 } }]] as const) {
      expect((await post(v.id, upsert(inst, id, message))).status).toBe(200);
    }
    await runEvents();
    expect(await countOf('messages')).toBe(0);
    expect(await countOf('conversations')).toBe(0);
    expect(await countOf('contacts')).toBe(0);
    expect((await admin.query(`SELECT sum(n)::int AS n FROM webhook_ignored WHERE reason = 'unsupported'`)).rows[0].n).toBe(2);
  });

  it('una corrección con texto reemplaza el mensaje, guarda el original y no suma no leídos ni crea otro mensaje', async () => {
    const { v, inst, conv } = await withMessage();
    const before = (await convOf(v.id))!;
    await post(v.id, later(upsert(inst, 'ED-AV-000000000001', edit('ED-IN-000000000001', 'Soy de Guayaquil')), 5));
    await runEvents();
    await post(v.id, later(upsert(inst, 'ED-AV-000000000002', edit('ED-IN-000000000001', 'Soy de Guayaquil, norte')), 9));
    await runEvents();
    expect(await countOf('messages')).toBe(1);
    expect(await row('ED-IN-000000000001')).toMatchObject({ body: 'Soy de Guayaquil, norte', meta: { edited: { hidden: false, previous: 'Soy d gu' } } });
    expect(await convOf(v.id)).toMatchObject({ unread_count: before['unread_count'], last_inbound_at: before['last_inbound_at'] });
    const [m] = await view(conv);
    expect(m).toMatchObject({ text: 'Soy de Guayaquil, norte', edited: { hidden: false } });
    // el texto anterior es interno: no sale en la API
    expect(JSON.stringify(m)).not.toContain('Soy d gu');
    // una corrección más vieja que la aplicada no la pisa
    await post(v.id, later(upsert(inst, 'ED-AV-000000000003', edit('ED-IN-000000000001', 'vieja')), 2));
    await runEvents();
    expect((await row('ED-IN-000000000001')).body).toBe('Soy de Guayaquil, norte');
  });

  it('una corrección cifrada solo marca el original: el texto se conserva', async () => {
    const { v, inst, conv } = await withMessage();
    await post(v.id, later(upsert(inst, 'ED-AV-000000000004', secretEdit('ED-IN-000000000001')), 5));
    await runEvents();
    expect(await countOf('messages')).toBe(1);
    expect((await row('ED-IN-000000000001')).body).toBe('Soy d gu');
    expect((await view(conv))[0]).toMatchObject({ text: 'Soy d gu', edited: { hidden: true } });
  });

  it('nadie corrige lo ajeno: otro chat, el sentido contrario o una conexión de otra empresa no cambian nada', async () => {
    const { v, inst } = await withMessage();
    // otro cliente de la misma conexión
    await post(v.id, later(upsert(inst, 'ED-AV-000000000005', edit('ED-IN-000000000001', 'de otro chat'), '593990000009'), 5));
    // la línea no corrige lo que escribió el cliente
    await post(v.id, later(sent(inst, 'ED-AV-000000000006', edit('ED-IN-000000000001', 'desde la línea')), 6));
    // la empresa B con el mismo identificador
    const b = await mk(T.bob, 'Chip B');
    await post(b.id, later(upsert(await instanceOf(b.id), 'ED-AV-000000000007', edit('ED-IN-000000000001', 'desde B')), 7));
    await runEvents();
    await runEvents(ORG_B);
    expect((await row('ED-IN-000000000001')).body).toBe('Soy d gu');
    expect((await row('ED-IN-000000000001')).meta['edited']).toBeUndefined();
    expect(await countOf('messages')).toBe(1);
  });

  it('el cliente borra un mensaje suyo: se conserva el texto y solo se marca; otro chat u otra empresa no marcan nada', async () => {
    const { v, inst, conv } = await withMessage();
    const revoke = (target: string) => ({ protocolMessage: { type: 0, key: { id: target } } });
    await post(v.id, later(upsert(inst, 'ED-DEL-00000000001', revoke('ED-IN-000000000001'), '593990000009'), 5));
    const b = await mk(T.bob, 'Chip B');
    await post(b.id, later(upsert(await instanceOf(b.id), 'ED-DEL-00000000002', revoke('ED-IN-000000000001')), 6));
    await runEvents();
    await runEvents(ORG_B);
    expect((await row('ED-IN-000000000001')).meta['client_deleted']).toBeUndefined();
    await post(v.id, later(upsert(inst, 'ED-DEL-00000000003', revoke('ED-IN-000000000001')), 7));
    await runEvents();
    expect(await row('ED-IN-000000000001')).toMatchObject({ body: 'Soy d gu', meta: { client_deleted: { at: expect.any(String) } } });
    expect(await countOf('messages')).toBe(1);
    const items = (await json<{ items: Array<{ text: string | null; client_deleted_at: string | null; deleted_at: string | null }> }>(await call('GET', `/conversations/${conv}/messages`, T.alice))).items;
    expect(items[0]).toMatchObject({ text: 'Soy d gu', deleted_at: null, client_deleted_at: expect.any(String) });
  });

  it('la corrección que llega antes que su mensaje espera y se aplica; la de un mensaje que nunca llega se da por terminada', async () => {
    const v = await mk(T.alice);
    const inst = await instanceOf(v.id);
    await post(v.id, later(upsert(inst, 'ED-AV-000000000008', edit('ED-IN-000000000002', 'corregido')), 5));
    await runEvents();
    expect(await countOf('webhook_events', `status = 'pending'`)).toBe(1);
    await post(v.id, upsert(inst, 'ED-IN-000000000002', { conversation: 'original' }));
    await runEventsAt(15_000);
    await runEventsAt(30_000);
    expect((await row('ED-IN-000000000002')).body).toBe('corregido');
    await post(v.id, later(upsert(inst, 'ED-AV-000000000009', edit('NO-EXISTE', 'x')), 5));
    await runEventsAt(3 * 60_000);
    expect(await countOf('webhook_events', `status = 'pending'`)).toBe(0);
    expect(await countOf('messages')).toBe(1);
  });
});
