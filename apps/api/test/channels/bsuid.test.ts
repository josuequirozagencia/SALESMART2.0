// Rutas de 81.2 que esta suite ejercita (también con A↔B):
//   GET /v1/channels/meta/phone-request
//   PUT /v1/channels/meta/phone-request
//   POST /v1/conversations/:id/request-phone
// ADR-81 · 81.1 — WhatsApp oficial sin teléfono (nombres de usuario): guardar el BSUID de todos, no descartar ningún mensaje, reconocer a la persona, seguir los cambios de número y recuperar lo que ya se había descartado.
import 'reflect-metadata';
import { createHmac, randomBytes, createHash } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { BSUID_RECOVERY_QUIET_RUNS, BsuidRecoveryJob, BsuidRecoveryService, ChannelsModule, FAKE_WHATSAPP_TOKEN, FakeWhatsAppProvider, WebhookEventsJob, WHATSAPP_PROVIDER } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, OutboundDispatcher } from '../../src/modules/inbox';
import { OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader } from '../../src/modules/platform';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = { platformOrg: '00000000-0000-4000-8000-0000000000f0', alice: 'a0000000-0000-4000-8000-00000000000a', bob: 'b0000000-0000-4000-8000-00000000000b', root: 'f0000000-0000-4000-8000-0000000000f1' };
const KEY = randomBytes(32).toString('base64');
const APP_SECRET = 'app-secret-de-prueba-9f8e7d6c5b4a3210';
const PHONE_A = '1090123456789';
const PHONE_B = '1090123456780';
const ANA = '593984217730';
const ANA_NEW = '593987776655';
const BSUID = 'EC.13491208655302741918';
const BSUID_NEW = 'EC.99990000111122223333';
const NOW_S = Math.floor(Date.now() / 1000);

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let aliceToken = '';
let bobToken = '';
let channelA = '';
const saved = { ...process.env };

const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}

interface Value { phoneId?: string; contacts?: unknown[]; messages?: unknown[]; statuses?: unknown[] }
const value = (v: Value): Record<string, unknown> => ({ messaging_product: 'whatsapp', metadata: { display_phone_number: '15550006789', phone_number_id: v.phoneId ?? PHONE_A }, ...(v.contacts ? { contacts: v.contacts } : {}), ...(v.messages ? { messages: v.messages } : {}), ...(v.statuses ? { statuses: v.statuses } : {}) });
/** Aviso firmado de Meta y, enseguida, la tarea que lo procesa. */
async function deliver(v: Value): Promise<void> {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1234567890123', changes: [{ field: 'messages', value: value(v) }] }] });
  const r = await fetch(`${base}/channels/meta/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` }, body });
  expect(r.status).toBe(200);
  await app.get(WebhookEventsJob).run(new Date(Date.now() + 1000));
}
const person = (o: { wa?: string; bsuid?: string; name?: string } = {}) => ({ profile: { name: o.name ?? 'Ana Torres', username: 'anita' }, ...(o.wa ? { wa_id: o.wa } : {}), ...(o.bsuid ? { user_id: o.bsuid } : {}) });
const text = (o: { id: string; from?: string; bsuid?: string; body?: string; ts?: number }) => ({ ...(o.from ? { from: o.from } : {}), ...(o.bsuid ? { from_user_id: o.bsuid } : {}), id: o.id, timestamp: String(o.ts ?? NOW_S), type: 'text', text: { body: o.body ?? 'Hola' } });
/** Mensaje de alguien con nombre de usuario: sin teléfono en ningún sitio. */
const anonymous = (id: string, o: { bsuid?: string; phoneId?: string; body?: string } = {}) => deliver({ phoneId: o.phoneId, contacts: [person({ bsuid: o.bsuid ?? BSUID })], messages: [text({ id, bsuid: o.bsuid ?? BSUID, body: o.body })] });
const withPhone = (id: string, o: { wa?: string; bsuid?: string } = {}) => deliver({ contacts: [person({ wa: o.wa ?? ANA, bsuid: o.bsuid ?? BSUID })], messages: [text({ id, from: o.wa ?? ANA, bsuid: o.bsuid ?? BSUID })] });

interface ContactRow { id: string; name: string; phones: string[]; identities: string[] }
const contactsOf = async (org = ORG_A): Promise<ContactRow[]> =>
  (await admin.query(
    `SELECT c.id, c.name,
       COALESCE((SELECT array_agg(p.e164 ORDER BY p.e164) FROM contact_phones p WHERE p.contact_id = c.id AND p.deleted_at IS NULL), '{}') AS phones,
       COALESCE((SELECT array_agg(i.value ORDER BY i.value) FROM contact_identities i WHERE i.contact_id = c.id AND i.kind = 'wa_bsuid'), '{}') AS identities
     FROM contacts c WHERE c.organization_id = $1 AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
    [org],
  )).rows as ContactRow[];
interface ConvRow { id: string; contact_id: string; peer_id: string }
const convs = async (org = ORG_A): Promise<ConvRow[]> => (await admin.query('SELECT id, contact_id, peer_id FROM conversations WHERE organization_id = $1 ORDER BY created_at, id', [org])).rows as ConvRow[];
interface MsgRow { id: string; conversation_id: string; external_id: string | null; direction: string; kind: string; body: string | null; status: string; error: string | null; meta: Record<string, unknown> }
/** Los mensajes de la conversación SIN los pedidos de teléfono (81.2), que se miran aparte en `requests()`. */
const msgs = async (org = ORG_A): Promise<MsgRow[]> => (await admin.query("SELECT * FROM messages WHERE organization_id = $1 AND NOT (meta ? 'contact_request') ORDER BY sent_at, id", [org])).rows as MsgRow[];
/** Los pedidos de teléfono («Compartir contacto») que se guardaron para enviar. */
const requests = async (org = ORG_A): Promise<MsgRow[]> => (await admin.query("SELECT * FROM messages WHERE organization_id = $1 AND meta ? 'contact_request' ORDER BY sent_at, id", [org])).rows as MsgRow[];
/** Envía lo que esté en cola (la tarea periódica lo hace sola en producción). */
const flush = (org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(OutboundDispatcher).runDue(new Date(Date.now() + 5_000)));
const fake = () => app.get(WHATSAPP_PROVIDER) as FakeWhatsAppProvider;
const audits = async (field: string): Promise<Array<{ entity_id: string; new_value: unknown }>> => (await admin.query('SELECT entity_id, new_value FROM audit_logs WHERE organization_id = $1 AND field = $2', [ORG_A, field])).rows;

/** Toma la conversación y responde; devuelve el mensaje tal como quedó. */
async function replyTo(conversationId: string, body: string): Promise<MsgRow> {
  await flush();
  await call('POST', `/conversations/${conversationId}/take`, aliceToken);
  const r = await call('POST', `/conversations/${conversationId}/messages`, aliceToken, { text: body });
  expect(r.status, await r.clone().text()).toBeLessThan(300);
  return (await msgs()).find((m) => m.direction === 'out' && m.body === body)!;
}
const outbox = () => (app.get(WHATSAPP_PROVIDER) as FakeWhatsAppProvider).outbox;

async function seed(): Promise<void> {
  await admin.query('TRUNCATE contact_request_settings, messages, conversations, webhook_events, whatsapp_accounts, channel_accounts, channel_routes, contact_tags, contact_identities, contact_phones, contacts, tags, audit_logs, platform_audit, provider_credentials, provider_selection, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  for (const [id, email] of [[IDS.alice, 'alice@a.test'], [IDS.bob, 'bob@b.test'], [IDS.root, 'root@plat.test']] as const) await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at) VALUES ($1,$2,$3,'active',now())`, [id, email, hash]);
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
}
async function connect(token: string, phoneId: string, name: string): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: '1234567890123', phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  fake().contactRequests.length = 0;
  app.get(PlatformCredentialsReader).invalidate();
  const root = await login('root@plat.test');
  expect((await call('PUT', '/platform/providers/whatsapp_official/meta_cloud/credentials', root, { values: { app_id: '1234567890', app_secret: APP_SECRET, verify_token: 'verify-token-de-prueba-0a1b2c3d4e5f' } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/whatsapp_official/active', root, { provider: 'meta_cloud' })).status).toBe(200);
  aliceToken = await login('alice@a.test');
  bobToken = await login('bob@b.test');
  channelA = await connect(aliceToken, PHONE_A, 'Ventas');
  await connect(bobToken, PHONE_B, 'Soporte');
});

describe('mensajes sin teléfono (nombre de usuario)', () => {
  it('no se descartan: crean un contacto «sin teléfono» reconocido por su identificador, y el siguiente mensaje cae en el mismo', async () => {
    await anonymous('wamid.U1', { body: 'Hola, vi su anuncio' });
    await anonymous('wamid.U2', { body: '¿Atienden hoy?' });
    expect(await contactsOf()).toEqual([expect.objectContaining({ name: 'Ana Torres', phones: [], identities: [BSUID] })]);
    const [conv, ...rest] = await convs();
    expect(rest).toEqual([]);
    expect(conv!.peer_id).toBe(BSUID);
    expect((await msgs()).map((m) => m.body)).toEqual(['Hola, vi su anuncio', '¿Atienden hoy?']);
  });

  it('quien ya escribió CON teléfono y después llega sin él sigue siendo el mismo contacto, y se le responde a su número', async () => {
    await withPhone('wamid.P1');
    await anonymous('wamid.P2');
    expect(await contactsOf()).toEqual([expect.objectContaining({ phones: [`+${ANA}`], identities: [BSUID] })]);
    expect(await convs()).toHaveLength(1);
    const sent = await replyTo((await convs())[0]!.id, 'Con gusto');
    expect(sent.status).toBe('sent');
    expect(outbox().at(-1)).toMatchObject({ to: ANA });
  });

  it('el identificador de quien recibe nuestros mensajes también se aprende (viene en los estados)', async () => {
    await deliver({ contacts: [{ profile: { name: 'Ana Torres' }, wa_id: ANA }], messages: [text({ id: 'wamid.S1', from: ANA })] });
    const sent = await replyTo((await convs())[0]!.id, 'Te ayudo');
    await deliver({ contacts: [{ wa_id: ANA, user_id: BSUID }], statuses: [{ id: sent.external_id, status: 'delivered', timestamp: String(NOW_S), recipient_id: ANA, recipient_user_id: BSUID }] });
    await anonymous('wamid.S2');
    expect(await contactsOf()).toEqual([expect.objectContaining({ phones: [`+${ANA}`], identities: [BSUID] })]);
  });

  it('al contacto sin teléfono SÍ se le responde: el mensaje sale a su identificador (BSUID), no a ningún número; con el teléfono ya conocido, sale al teléfono (ADR-81, 81.2)', async () => {
    await anonymous('wamid.N1');
    const conv = (await convs())[0]!.id;
    const first = await replyTo(conv, 'Primera respuesta');
    expect(first.status).toBe('sent');
    expect(outbox().at(-1)).toMatchObject({ to: BSUID, text: 'Primera respuesta' });
    await withPhone('wamid.N2');
    expect(await contactsOf()).toEqual([expect.objectContaining({ phones: [`+${ANA}`], identities: [BSUID] })]);
    expect((await replyTo(conv, 'Segunda respuesta')).status).toBe('sent');
    expect(outbox().at(-1)).toMatchObject({ to: ANA });
  });

  it('un identificador mal formado sin teléfono se sigue descartando', async () => {
    await deliver({ messages: [text({ id: 'wamid.BAD', bsuid: 'no-es-un-bsuid' })] });
    expect(await contactsOf()).toEqual([]);
    expect(await msgs()).toEqual([]);
  });

  it('el mismo identificador en otra empresa es OTRA persona: cada empresa solo ve la suya (A↔B)', async () => {
    await anonymous('wamid.A1', { body: 'para A' });
    await anonymous('wamid.B1', { phoneId: PHONE_B, body: 'para B' });
    const [a] = await contactsOf(ORG_A);
    const [b] = await contactsOf(ORG_B);
    expect(a!.id).not.toBe(b!.id);
    expect((await msgs(ORG_A)).map((m) => m.body)).toEqual(['para A']);
    expect((await msgs(ORG_B)).map((m) => m.body)).toEqual(['para B']);
    expect((await call('GET', `/contacts/${a!.id}`, bobToken)).status).toBe(404);
  });

  it('si el contacto se borró, la siguiente vez se crea UNO nuevo y se queda con el identificador (no uno por mensaje)', async () => {
    await anonymous('wamid.D1');
    const [first] = await contactsOf();
    expect((await call('DELETE', `/contacts/${first!.id}`, aliceToken)).status).toBeLessThan(300);
    await anonymous('wamid.D2');
    await anonymous('wamid.D3');
    const now = await contactsOf();
    expect(now).toEqual([expect.objectContaining({ identities: [BSUID] })]);
    expect(now[0]!.id).not.toBe(first!.id);
  });

  it('si el teléfono ya era de otro contacto no se fusionan; la constancia queda UNA sola vez aunque sigan llegando avisos', async () => {
    await anonymous('wamid.C1'); // persona sin teléfono
    await deliver({ contacts: [{ profile: { name: 'Otra ficha' }, wa_id: ANA }], messages: [text({ id: 'wamid.C2', from: ANA })] }); // ficha con ese teléfono, aún sin identificador
    await withPhone('wamid.C3');
    await withPhone('wamid.C4');
    expect(await contactsOf()).toHaveLength(2);
    expect(await audits('wa_bsuid_conflict')).toHaveLength(1);
  });
});

describe('cambios de número y de identificador', () => {
  const change = (o: { id: string; type: 'user_changed_number' | 'user_changed_user_id'; from?: string; waId?: string; previous?: string; bsuid?: string }) =>
    deliver({ messages: [{ ...(o.from ? { from: o.from } : {}), id: o.id, timestamp: String(NOW_S + 60), type: 'system', system: { body: 'cambio', type: o.type, ...(o.waId ? { wa_id: o.waId } : {}), ...(o.bsuid ? { user_id: o.bsuid } : {}), ...(o.previous ? { previous_user_id: o.previous } : {}) } }] });

  it('cambio de número: el mismo contacto aprende el identificador nuevo, la conversación pasa a escribir al número nuevo y queda una nota; el teléfono de la ficha no cambia solo', async () => {
    await withPhone('wamid.M1');
    await change({ id: 'wamid.SYS1', type: 'user_changed_number', from: ANA, waId: ANA_NEW, previous: BSUID, bsuid: BSUID_NEW });
    await change({ id: 'wamid.SYS1b', type: 'user_changed_number', from: ANA, waId: ANA_NEW, previous: BSUID, bsuid: BSUID_NEW }); // repetido: no duplica nada
    const [c] = await contactsOf();
    expect(c).toMatchObject({ phones: [`+${ANA}`], identities: [BSUID, BSUID_NEW].sort() });
    expect((await convs())[0]!.peer_id).toBe(ANA_NEW);
    const notes = (await msgs()).filter((m) => m.kind === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain(`+${ANA_NEW}`);
    expect(await audits('wa_identity_changed')).toHaveLength(1);
    // el siguiente mensaje, ya con el número nuevo, cae en el mismo contacto
    await withPhone('wamid.M2', { wa: ANA_NEW, bsuid: BSUID_NEW });
    expect(await contactsOf()).toHaveLength(1);
  });

  it('cambio solo de identificador (sin teléfono a la vista): se actualiza sin nota, y el mensaje con el nuevo cae en el mismo contacto', async () => {
    await anonymous('wamid.K1');
    await change({ id: 'wamid.SYS2', type: 'user_changed_user_id', previous: BSUID, bsuid: BSUID_NEW });
    expect((await convs())[0]!.peer_id).toBe(BSUID_NEW);
    await anonymous('wamid.K2', { bsuid: BSUID_NEW });
    expect(await contactsOf()).toHaveLength(1);
    expect((await msgs()).filter((m) => m.kind === 'note')).toEqual([]);
  });

  it('un aviso de alguien que no conocemos no crea nada', async () => {
    await change({ id: 'wamid.SYS3', type: 'user_changed_user_id', previous: BSUID, bsuid: BSUID_NEW });
    expect(await contactsOf()).toEqual([]);
    expect(await msgs()).toEqual([]);
  });
});

describe('recuperar lo que se descartó antes (tarea de una sola vez)', () => {
  /** Un aviso tal como lo dejaba la versión anterior: guardado y dado por hecho, sin haber creado nada. */
  async function discarded(org: string, channel: string, phoneId: string, v: Value, daysAgo = 3): Promise<void> {
    const payload = JSON.stringify(value({ ...v, phoneId }));
    const at = new Date(Date.now() - daysAgo * 86_400_000);
    await admin.query(
      `INSERT INTO webhook_events (organization_id, id, channel_account_id, phone_number_id, payload, payload_hash, status, attempts, received_at, processed_at, next_attempt_at) VALUES ($1, gen_random_uuid(), $2, $3, $4::jsonb, $5, 'done', 1, $6, $6, $6)`,
      [org, channel, phoneId, payload, createHash('sha256').update(payload).digest('hex'), at],
    );
  }
  const lost = (id: string, bsuid = BSUID): Value => ({ contacts: [person({ bsuid })], messages: [text({ id, bsuid, body: 'mensaje perdido', ts: NOW_S - 3 * 86_400 })] });

  it('vuelve a la cola solo lo que traía mensajes sin teléfono, entra como histórico, no se duplica y la tarea queda quieta', async () => {
    await discarded(ORG_A, channelA, PHONE_A, lost('wamid.L1'));
    await discarded(ORG_A, channelA, PHONE_A, { messages: [{ from: ANA, id: 'wamid.OLD', timestamp: String(NOW_S), type: 'system', system: {} }] });
    const job = app.get(BsuidRecoveryJob);
    expect(await job.run(new Date())).toBe(1);
    await app.get(WebhookEventsJob).run(new Date(Date.now() + 1000));
    expect(await contactsOf()).toEqual([expect.objectContaining({ identities: [BSUID] })]);
    expect(await msgs()).toEqual([expect.objectContaining({ external_id: 'wamid.L1', body: 'mensaje perdido', meta: expect.objectContaining({ recovered: true }) })]);
    for (let i = 0; i < BSUID_RECOVERY_QUIET_RUNS; i++) expect(await job.run(new Date())).toBe(0);
    // quieta hasta el próximo arranque, aunque apareciera algo
    await discarded(ORG_A, channelA, PHONE_A, lost('wamid.L9', BSUID_NEW));
    expect(await job.run(new Date())).toBe(0);
  });

  it('cada aviso se devuelve una sola vez y cada empresa recupera solo lo suyo (A↔B); lo de hace más de 30 días no se toca', async () => {
    await discarded(ORG_A, channelA, PHONE_A, lost('wamid.L2'));
    await discarded(ORG_A, channelA, PHONE_A, lost('wamid.VIEJO', BSUID_NEW), 40);
    const recovery = app.get(BsuidRecoveryService);
    expect(await TenantContext.run({ organizationId: ORG_B }, () => recovery.run(new Date()))).toBe(0);
    expect(await TenantContext.run({ organizationId: ORG_A }, () => recovery.run(new Date()))).toBe(1);
    await app.get(WebhookEventsJob).run(new Date(Date.now() + 1000));
    expect(await TenantContext.run({ organizationId: ORG_A }, () => recovery.run(new Date()))).toBe(0);
    expect((await msgs()).map((m) => m.external_id)).toEqual(['wamid.L2']);
    expect(await msgs(ORG_B)).toEqual([]);
  });
});

describe('pedir el teléfono (81.2)', () => {
  const DEFAULT_TEXT = 'Para atenderte mejor';
  /** La tarjeta de contacto que WhatsApp entrega cuando el cliente toca «Compartir contacto» (`origin: contact_request`) o una cualquiera (`other`). */
  const card = (id: string, origin: 'contact_request' | 'other', phone: string, bsuid = BSUID) =>
    deliver({ contacts: [person({ bsuid })], messages: [{ from_user_id: bsuid, id, timestamp: String(NOW_S + 5), type: 'contacts', contacts: [{ origin, name: { formatted_name: 'Ana' }, phones: [{ phone: `+${phone}`, wa_id: phone, type: 'CELL' }] }] }] });
  const settings = (token: string, body: unknown) => call('PUT', '/channels/meta/phone-request', token, body);

  it('el primer mensaje de alguien sin teléfono dispara UN pedido automático: es un mensaje automático (no una respuesta humana), no mueve la conversación y sale con el botón nativo', async () => {
    await anonymous('wamid.R1');
    await anonymous('wamid.R2');
    const asked = await requests();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ direction: 'out', kind: 'interactive', status: 'queued', meta: { contact_request: true } });
    expect(asked[0]!.body).toContain(DEFAULT_TEXT);
    expect((await admin.query('SELECT sender_type FROM messages WHERE id = $1', [asked[0]!.id])).rows[0]).toEqual({ sender_type: 'automation' });
    const [c] = (await admin.query('SELECT status, phone_requested_at FROM conversations WHERE organization_id = $1', [ORG_A])).rows as Array<{ status: string; phone_requested_at: Date | null }>;
    expect(c!.status).not.toBe('waiting');
    expect(c!.phone_requested_at).not.toBeNull();
    expect(await flush()).toBe(1);
    expect(fake().contactRequests).toEqual([expect.objectContaining({ to: BSUID, text: asked[0]!.body })]);
    expect((await requests())[0]!.status).toBe('sent');
  });

  it('no se pide si ya tenemos el teléfono, ni si la empresa lo apagó, ni fuera de WhatsApp oficial; con texto propio, sale ese texto (A↔B: cada empresa tiene los suyos)', async () => {
    await withPhone('wamid.R3');
    expect(await requests()).toEqual([]);
    expect((await settings(aliceToken, { auto_enabled: false })).status).toBe(200);
    await anonymous('wamid.R4', { bsuid: BSUID_NEW });
    expect(await requests()).toEqual([]);
    expect((await settings(aliceToken, { auto_enabled: true, body: 'Pásanos tu número, por favor' })).status).toBe(200);
    await anonymous('wamid.R5', { bsuid: 'EC.55550000111122223333' });
    expect((await requests()).map((m) => m.body)).toEqual(['Pásanos tu número, por favor']);
    // la otra empresa conserva los valores por omisión y su pedido usa el texto de siempre
    expect(await (await call('GET', '/channels/meta/phone-request', bobToken)).json()).toMatchObject({ auto_enabled: true, body: null });
    await anonymous('wamid.R6', { phoneId: PHONE_B });
    expect((await requests(ORG_B))[0]!.body).toContain(DEFAULT_TEXT);
    expect((await settings(aliceToken, { body: '' })).status).toBe(400);
    expect((await settings(aliceToken, {})).status).toBe(400);
  });

  it('a mano: quien atiende lo pide con el botón; solo con la conexión oficial y sin teléfono; sin permiso o de otra empresa, no', async () => {
    expect((await settings(aliceToken, { auto_enabled: false })).status).toBe(200);
    await anonymous('wamid.R7');
    const conv = (await convs())[0]!.id;
    await call('POST', `/conversations/${conv}/take`, aliceToken);
    expect((await call('POST', `/conversations/${conv}/request-phone`, bobToken)).status).toBe(404);
    const r = await call('POST', `/conversations/${conv}/request-phone`, aliceToken);
    expect(r.status, await r.clone().text()).toBe(201);
    expect(fake().contactRequests.at(-1)).toMatchObject({ to: BSUID });
    expect((await requests())[0]).toMatchObject({ status: 'sent', kind: 'interactive' });
    // con el teléfono ya conocido no hay nada que pedir
    await card('wamid.R8', 'contact_request', ANA);
    const again = await call('POST', `/conversations/${conv}/request-phone`, aliceToken);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('CONTACT_HAS_PHONE');
  });

  it('el teléfono compartido con el botón se aprende; una tarjeta cualquiera (`other`) no cuenta; nunca se fusionan contactos', async () => {
    await anonymous('wamid.R9');
    await card('wamid.R10', 'other', '593911112222');
    expect(await contactsOf()).toEqual([expect.objectContaining({ phones: [], identities: [BSUID] })]);
    await card('wamid.R11', 'contact_request', ANA);
    expect(await contactsOf()).toEqual([expect.objectContaining({ phones: [`+${ANA}`], identities: [BSUID] })]);
    expect(await audits('phones')).not.toHaveLength(0);
    // si el teléfono ya era de otra ficha: no se fusiona; queda constancia una sola vez
    await anonymous('wamid.R12', { bsuid: BSUID_NEW });
    await card('wamid.R13', 'contact_request', ANA, BSUID_NEW);
    await card('wamid.R14', 'contact_request', ANA, BSUID_NEW);
    const all = await contactsOf();
    expect(all).toHaveLength(2);
    expect(all.find((c) => c.identities.includes(BSUID_NEW))!.phones).toEqual([]);
    expect(await audits('shared_phone_conflict')).toHaveLength(1);
  });

  it('lo que se descarta y se recupera de días atrás (histórico) no dispara pedidos', async () => {
    const payload = JSON.stringify(value({ phoneId: PHONE_A, contacts: [person({ bsuid: BSUID })], messages: [text({ id: 'wamid.R15', bsuid: BSUID, body: 'viejo', ts: NOW_S - 3 * 86_400 })] }));
    await admin.query(
      `INSERT INTO webhook_events (organization_id, id, channel_account_id, phone_number_id, payload, payload_hash, status, attempts, received_at, processed_at, next_attempt_at) VALUES ($1, gen_random_uuid(), $2, $3, $4::jsonb, $5, 'done', 1, $6, $6, $6)`,
      [ORG_A, channelA, PHONE_A, payload, createHash('sha256').update(payload).digest('hex'), new Date(Date.now() - 3 * 86_400_000)],
    );
    // el servicio (no la tarea, que ya pudo quedar «quieta» en pruebas anteriores) devuelve el aviso a la cola
    expect(await TenantContext.run({ organizationId: ORG_A }, () => app.get(BsuidRecoveryService).run(new Date()))).toBe(1);
    await app.get(WebhookEventsJob).run(new Date(Date.now() + 1000));
    expect((await msgs()).map((m) => m.external_id)).toEqual(['wamid.R15']);
    expect(await requests()).toEqual([]);
  });
});
