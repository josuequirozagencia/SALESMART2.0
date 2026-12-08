// Menú de mensajes, Fase 2 — Reenviar. Ruta cubierta (el registro de endpoints exige que este archivo la escriba tal cual):
//   POST /v1/conversations/:id/messages/:messageId/forward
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
import { ChannelsModule, FAKE_WHATSAPP_TOKEN, WHATSAPP_PROVIDER, type FakeWhatsAppProvider } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { forwardPlan } from '../../src/modules/inbox/forward-plan';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, dueña de la conversación
  eve: 'e0000000-0000-4000-8000-0000000000e5', // otra asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): Date => new Date(Date.now() - ms);

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
let channelA = '';
let channelB = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE response_timers, member_permissions, message_attachments, messages, conversations, webhook_events, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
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

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
async function connect(token: string, phoneId: string, name: string, waba = '1234567890123'): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: waba, phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

let seq = 0;
async function mkConv(o: { owner?: string | null; org?: string; lastInbound?: Date | null; status?: string; channel?: string } = {}): Promise<string> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  return (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $9, $4, $5, $6, $7, 1, $8) RETURNING id`, [org, contact, o.channel ?? (org === ORG_B ? channelB : channelA), owner, owner ? new Date() : null, ago(30 * MIN), o.lastInbound === undefined ? ago(HOUR) : o.lastInbound, phone.slice(1), o.status ?? 'working'])).rows[0].id as string;
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'REQUIRE_VIRUS_SCAN']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AUDIO_TRANSCODER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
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
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  channelB = await connect(T.bob, '1090123456780', 'Soporte', '1234567890124');
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(400, 7)]);
const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;

interface Msg { id: string; kind: string; text: string | null; status: string; forwarded: boolean; sender_type: string; extra: Record<string, unknown> | null; attachment: { id: string; kind: string; filename: string | null } | null; author: { id: string } | null }
const forward = (token: string | undefined, from: string, message: string, to: string, key: string | null = `k-${randomUUID()}`) =>
  fetch(`${base}/conversations/${from}/messages/${message}/forward`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify({ to_conversation_id: to }) });
const errorOf = async (r: Response) => (await json<{ error: { code: string; message: string } }>(r)).error;

/** Un mensaje insertado como lo dejaría la entrada (o un envío anterior). */
async function mkMsg(conv: string, o: { kind?: string; text?: string | null; dir?: 'in' | 'out'; org?: string; meta?: Record<string, unknown> } = {}): Promise<string> {
  const org = o.org ?? ORG_A;
  const kind = o.kind ?? 'text';
  const dir = o.dir ?? 'in';
  return (
    await admin.query(
      `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, meta, status, sent_at)
       SELECT gen_random_uuid(), $1, id, channel_account_id, $3, $4, $5, $6, $7::jsonb, $8, now() - interval '5 minutes' FROM conversations WHERE id = $2 RETURNING id`,
      [org, conv, dir, dir === 'in' ? 'contact' : 'human', kind, o.text === undefined ? 'Precio: $20' : o.text, JSON.stringify(o.meta ?? {}), kind === 'note' ? 'internal' : dir === 'in' ? 'received' : 'sent'],
    )
  ).rows[0].id as string;
}
/** Un mensaje con archivo guardado de verdad (se sube y se envía por la API). */
async function mkFile(conv: string, type: string, bytes: Buffer, name: string, caption?: string): Promise<{ id: string; storageKey: string }> {
  const up = await fetch(`${base}/conversations/${conv}/attachments`, { method: 'POST', headers: { 'content-type': type, 'x-filename': encodeURIComponent(name), authorization: `Bearer ${T.carol}` }, body: new Uint8Array(bytes) });
  expect(up.status, await up.clone().text()).toBe(201);
  const sent = await call('POST', `/conversations/${conv}/media`, T.carol, { attachment_id: (await json<{ id: string }>(up)).id, ...(caption ? { caption } : {}) });
  expect(sent.status, await sent.clone().text()).toBe(201);
  const id = (await json<{ id: string }>(sent)).id;
  return { id, storageKey: (await admin.query('SELECT storage_key FROM message_attachments WHERE message_id = $1', [id])).rows[0].storage_key as string };
}
const outbound = async (conv: string) => (await admin.query(`SELECT m.id, m.kind, m.body, m.status, m.sender_type, m.created_by, m.meta, a.storage_key, a.conversation_id AS att_conversation FROM messages m LEFT JOIN message_attachments a ON a.message_id = m.id WHERE m.conversation_id = $1 AND m.direction = 'out' AND m.kind <> 'note' ORDER BY m.sent_at, m.id`, [conv])).rows as Array<Record<string, unknown>>;
const attachmentCount = async (): Promise<number> => (await admin.query('SELECT count(*)::int n FROM message_attachments')).rows[0].n as number;

describe('qué se puede reenviar (regla pura)', () => {
  it('texto, plantillas y respuestas de botón salen como texto; los archivos, con su pie salvo el audio', () => {
    for (const kind of ['text', 'template', 'interactive', 'button']) expect(forwardPlan({ kind, body: 'Hola' }, 4096)).toEqual({ type: 'text', text: 'Hola' });
    expect(forwardPlan({ kind: 'image', body: 'Mira' }, 4096)).toEqual({ type: 'file', caption: 'Mira' });
    expect(forwardPlan({ kind: 'document', body: '   ' }, 4096)).toEqual({ type: 'file', caption: null });
    expect(forwardPlan({ kind: 'audio', body: 'x' }, 4096)).toEqual({ type: 'file', caption: null });
  });
  it('notas, ubicaciones, contactos, stickers, lo no compatible, lo vacío y lo demasiado largo no se reenvían', () => {
    for (const kind of ['note', 'location', 'contacts', 'sticker', 'unsupported']) expect(forwardPlan({ kind, body: 'x' }, 4096)).toMatchObject({ type: 'none', reason: 'unsupported' });
    expect(forwardPlan({ kind: 'text', body: null }, 4096)).toEqual({ type: 'none', reason: 'empty' });
    expect(forwardPlan({ kind: 'text', body: 'x'.repeat(11) }, 10)).toEqual({ type: 'none', reason: 'too_long' });
  });
});

describe('reenviar', () => {
  it('el texto del cliente llega a otra conversación como un mensaje humano marcado «Reenviado», que sale por WhatsApp y detiene la espera', async () => {
    const from = await mkConv();
    const to = await mkConv({ status: 'pending' });
    const msg = await mkMsg(from);
    const before = fake().outbox.length;
    const r = await forward(T.carol, from, msg, to);
    expect(r.status, await r.clone().text()).toBe(201);
    const m = await json<Msg>(r);
    expect(m).toMatchObject({ kind: 'text', text: 'Precio: $20', status: 'sent', sender_type: 'human', forwarded: true, extra: null, author: { id: IDS.carol } });
    expect(fake().outbox.slice(before)).toEqual([expect.objectContaining({ text: 'Precio: $20' })]);
    expect((await outbound(to)).map((x) => x.id)).toEqual([m.id]);
    expect((await outbound(from))).toEqual([]);
    expect((await admin.query('SELECT status, unread_count FROM conversations WHERE id = $1', [to])).rows[0]).toEqual({ status: 'waiting', unread_count: 0 });
    // la auditoría dice de dónde vino, sin el texto
    const audit = (await admin.query(`SELECT field, new_value FROM audit_logs WHERE entity_id = $1 ORDER BY at, id`, [to])).rows;
    expect(audit).toContainEqual({ field: 'forward', new_value: { from_conversation_id: from, from_message_id: msg, kind: 'text' } });
    expect(JSON.stringify(audit)).not.toContain('Precio');
    // el hilo también la trae marcada y sin la llave interna
    const thread = await json<{ items: Msg[] }>(await call('GET', `/conversations/${to}/messages`, T.carol));
    expect(thread.items.at(-1)).toMatchObject({ forwarded: true, extra: null });
  });

  it('un archivo se COPIA a un adjunto propio del destino, con su pie; un audio sale sin pie', async () => {
    const from = await mkConv();
    const to = await mkConv();
    const photo = await mkFile(from, 'image/jpeg', JPEG, 'catalogo.jpg', 'Nuestro catálogo');
    const r = await forward(T.carol, from, photo.id, to);
    expect(r.status, await r.clone().text()).toBe(201);
    expect(await json<Msg>(r)).toMatchObject({ kind: 'image', text: 'Nuestro catálogo', forwarded: true, attachment: { kind: 'image' } });
    const [copy] = await outbound(to);
    expect(copy).toMatchObject({ att_conversation: to });
    expect(copy!.storage_key).not.toBe(photo.storageKey);
    const audio = await mkFile(from, 'audio/mpeg', MP3, 'saludo.mp3');
    expect(await json<Msg>(await forward(T.carol, from, audio.id, to))).toMatchObject({ kind: 'audio', text: null });
  });

  it('repetir la misma llave no lo manda otra vez; la misma llave con otros datos es 409; sin llave, 400', async () => {
    const from = await mkConv();
    const to = await mkConv();
    const other = await mkConv();
    const msg = await mkMsg(from);
    const key = `k-${randomUUID()}`;
    const first = await json<Msg>(await forward(T.carol, from, msg, to, key));
    const again = await forward(T.carol, from, msg, to, key);
    expect(again.status).toBe(200);
    expect((await json<Msg>(again)).id).toBe(first.id);
    expect(await outbound(to)).toHaveLength(1);
    // repetirlo sigue respondiendo igual aunque el original ya no se pueda reenviar
    await admin.query(`UPDATE messages SET body = NULL WHERE id = $1`, [msg]);
    expect((await forward(T.carol, from, msg, to, key)).status).toBe(200);
    await admin.query(`UPDATE messages SET body = 'Precio: $20' WHERE id = $1`, [msg]);
    const msg2 = await mkMsg(from, { text: 'Otro' });
    expect(await errorOf(await forward(T.carol, from, msg2, to, key))).toMatchObject({ code: 'IDEMPOTENCY_MISMATCH' });
    expect((await forward(T.carol, from, msg, other, null)).status).toBe(400);
    // a la vez: una sola
    const k2 = `k-${randomUUID()}`;
    const both = await Promise.all([forward(T.carol, from, msg, other, k2), forward(T.carol, from, msg, other, k2)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(await outbound(other)).toHaveLength(1);
  });

  it('no se reenvía a la misma conversación, ni una nota, una ubicación o un archivo que no está guardado', async () => {
    const from = await mkConv();
    const to = await mkConv();
    expect((await forward(T.carol, from, await mkMsg(from), from)).status).toBe(400);
    for (const kind of ['note', 'location', 'sticker', 'contacts']) {
      expect(await errorOf(await forward(T.carol, from, await mkMsg(from, { kind, dir: kind === 'note' ? 'out' : 'in' }), to))).toMatchObject({ code: 'FORWARD_UNSUPPORTED' });
    }
    expect(await errorOf(await forward(T.carol, from, await mkMsg(from, { kind: 'image' }), to))).toMatchObject({ code: 'FORWARD_FILE_UNAVAILABLE' });
    const photo = await mkFile(from, 'image/jpeg', JPEG, 'foto.jpg');
    await admin.query(`UPDATE message_attachments SET state = 'infected', scan_status = 'infected' WHERE message_id = $1`, [photo.id]);
    expect(await errorOf(await forward(T.carol, from, photo.id, to))).toMatchObject({ code: 'FORWARD_FILE_UNAVAILABLE' });
    expect(await outbound(to)).toEqual([]);
  });

  it('el destino cumple las reglas de responder: ventana de 24 h, baja del contacto, conversación abierta y asignada, y GoHighLevel sin archivos', async () => {
    const from = await mkConv();
    const msg = await mkMsg(from);
    expect(await errorOf(await forward(T.carol, from, msg, await mkConv({ lastInbound: ago(25 * HOUR) })))).toMatchObject({ code: 'WINDOW_CLOSED' });
    expect(await errorOf(await forward(T.carol, from, msg, await mkConv({ status: 'closed' })))).toMatchObject({ code: 'CONVERSATION_CLOSED' });
    expect(await errorOf(await forward(T.alice, from, msg, await mkConv({ status: 'unassigned', owner: null })))).toMatchObject({ code: 'CONVERSATION_UNASSIGNED' });
    const optedOut = await mkConv();
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = (SELECT contact_id FROM conversations WHERE id = $1)`, [optedOut]);
    expect(await errorOf(await forward(T.carol, from, msg, optedOut))).toMatchObject({ code: 'CONTACT_OPTED_OUT' });
    const ghl = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, is_official, name, status) VALUES (gen_random_uuid(), $1, 'ghl', false, 'GoHighLevel', 'active') RETURNING id`, [ORG_A])).rows[0].id as string;
    const photo = await mkFile(from, 'image/jpeg', JPEG, 'foto.jpg');
    const before = await attachmentCount();
    expect(await errorOf(await forward(T.carol, from, photo.id, await mkConv({ channel: ghl })))).toMatchObject({ code: 'CHANNEL_NO_MEDIA' });
    expect(await attachmentCount()).toBe(before); // no se copió nada
  });

  it('permisos: 401 sin sesión; quien no ve el origen o el destino recibe 404 y no se envía nada; sin «responder», 403', async () => {
    const from = await mkConv();
    const to = await mkConv();
    const msg = await mkMsg(from);
    const evesOwn = await mkConv({ owner: IDS.eve });
    expect((await forward(undefined, from, msg, to)).status).toBe(401);
    expect((await forward(T.eve, from, msg, evesOwn)).status).toBe(404); // no ve el origen
    expect((await forward(T.carol, from, msg, evesOwn)).status).toBe(404); // no ve el destino
    // un mensaje de otra conversación no se alcanza por esta ruta
    expect((await forward(T.carol, to, msg, from)).status).toBe(404);
    // quien administra ve las dos y sí puede
    expect((await forward(T.alice, from, msg, evesOwn)).status).toBe(201);
    await admin.query(`INSERT INTO member_permissions(id, membership_id, permission_key, effect) SELECT gen_random_uuid(), id, 'inbox.reply', 'deny' FROM organization_members WHERE user_id = $1`, [IDS.carol]);
    expect((await forward(T.carol, from, msg, to)).status).toBe(403);
    expect(await outbound(to)).toEqual([]);
  });

  it('aislamiento A↔B: ni el mensaje ni el destino de otra empresa (404), en ningún sentido', async () => {
    const mine = await mkConv();
    const theirs = await mkConv({ org: ORG_B, owner: IDS.bob });
    const myMsg = await mkMsg(mine);
    const theirMsg = await mkMsg(theirs, { org: ORG_B, text: 'Secreto de B' });
    const before = fake().outbox.length;
    for (const [token, from, msg, to] of [
      [T.alice, theirs, theirMsg, mine],
      [T.alice, mine, theirMsg, await mkConv()],
      [T.alice, mine, myMsg, theirs],
      [T.bob, mine, myMsg, theirs],
    ] as const) {
      const r = await forward(token, from, msg, to);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('Secreto');
    }
    expect(fake().outbox).toHaveLength(before);
    expect(await outbound(theirs)).toEqual([]);
  });
});
