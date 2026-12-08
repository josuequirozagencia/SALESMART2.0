// Menú de mensajes, Fase 4 — editar y «eliminar para todos» lo ya enviado por WhatsApp por QR (ADR-84). Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   PATCH /v1/conversations/:id/messages/:messageId
//   DELETE /v1/conversations/:id/messages/:messageId
//   DELETE /v1/conversations/:id/messages/:messageId/change
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AttachmentsModule } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN, WebhookEventsService } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, MessageChangesJob, MessageChangesService, retryDelay } from '../../src/modules/inbox';
import { changeRefusal, changeUntil, type ChangeFacts } from '../../src/modules/inbox/message-change-rules';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader } from '../../src/modules/platform';
import { FAKE_QR_KEY, FakeQrSession, QR_SESSION, QrModule } from '../../src/modules/qr';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, QueuesModule, ChannelsModule, AttachmentsModule, InboxModule, QrModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, dueña de las conversaciones
  eve: 'e0000000-0000-4000-8000-0000000000e5', // otra asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): Date => new Date(Date.now() - ms);

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
let qr = '';
let instance = '';
const saved = { ...process.env };
const fake = (): FakeQrSession => app.get(QR_SESSION, { strict: false }) as FakeQrSession;

async function seed(): Promise<void> {
  await admin.query('TRUNCATE response_timers, webhook_events, message_attachments, messages, conversations, contact_phones, contacts, qr_accounts, whatsapp_accounts, channel_routes, channel_accounts, queues, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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
const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const errorOf = async (r: Response) => (await json<{ error: { code: string; message: string } }>(r)).error;

let seq = 0;
async function mkConv(o: { owner?: string; status?: string; channel?: string } = {}): Promise<string> {
  seq += 1;
  const owner = o.owner ?? IDS.carol;
  const phone = `+59398800${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [ORG_A, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [ORG_A, contact, phone]);
  return (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now(), now(), now(), $6) RETURNING id`, [ORG_A, contact, o.channel ?? qr, o.status ?? 'working', owner, phone.slice(1)])).rows[0].id as string;
}

interface Out { sender?: string; author?: string | null; kind?: string; text?: string | null; status?: string; age?: number; jid?: string | null; externalId?: string }
/** Un mensaje nuestro ya enviado, como lo deja el envío por QR. */
async function mkSent(conv: string, o: Out = {}): Promise<{ id: string; externalId: string }> {
  const externalId = o.externalId ?? `WAID-${randomUUID()}`;
  const when = ago(o.age ?? MIN);
  const jid = o.jid === undefined ? '593988000001@s.whatsapp.net' : o.jid;
  const id = (
    await admin.query(
      `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, created_by, kind, body, meta, status, external_id, sent_at, dispatched_at)
       SELECT gen_random_uuid(), $1, id, channel_account_id, 'out', $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10 FROM conversations WHERE id = $2 RETURNING id`,
      [ORG_A, conv, o.sender ?? 'human', o.author === undefined ? IDS.carol : o.author, o.kind ?? 'text', o.text === undefined ? 'Cuesta 10' : o.text, JSON.stringify(jid ? { remote_jid: jid } : {}), o.status ?? 'sent', externalId, when],
    )
  ).rows[0].id as string;
  return { id, externalId };
}
const row = async (id: string) => (await admin.query(`SELECT * FROM messages WHERE id = $1`, [id])).rows[0] as { body: string | null; meta: Record<string, unknown> };
const changes = async (messageId: string) => (await admin.query(`SELECT * FROM message_changes WHERE message_id = $1 ORDER BY created_at, id`, [messageId])).rows as Array<{ action: string; status: string; attempts: number; reason: string | null; body: string | null; next_attempt_at: Date; expires_at: Date }>;
const audits = async (conv: string) => (await admin.query(`SELECT field, new_value, source, actor_user_id AS user_id FROM audit_logs WHERE entity_type = 'conversation' AND entity_id = $1 AND field LIKE 'message_%' ORDER BY id`, [conv])).rows as Array<{ field: string; new_value: unknown; source: string; user_id: string }>;

interface Msg { id: string; text: string | null; deleted_at: string | null; edit_until: string | null; delete_until: string | null; edited: { at: string; hidden: boolean } | null; extra: Record<string, unknown> | null; reply_to: { text: string | null } | null; pending_change: { action: string; state: string; text: string | null; reason: string | null; expires_at: string; can_cancel: boolean } | null }
const thread = async (conv: string, token = T.carol) => (await json<{ items: Msg[] }>(await call('GET', `/conversations/${conv}/messages`, token))).items;
const one = async (conv: string, id: string, token = T.carol) => (await thread(conv, token)).find((m) => m.id === id)!;
const edit = (conv: string, id: string, text: string, token: string = T.carol) => call('PATCH', `/conversations/${conv}/messages/${id}`, token, { text });
const remove = (conv: string, id: string, token: string = T.carol) => call('DELETE', `/conversations/${conv}/messages/${id}`, token);

const cancel = (conv: string, id: string, token: string = T.carol) => call('DELETE', `/conversations/${conv}/messages/${id}/change`, token);
/** Una pasada de la tarea, como si hubieran pasado esos milisegundos. */
const tick = (after: number) => app.get(MessageChangesJob).run(new Date(Date.now() + after));
const sessionState = (state: 'open' | 'closed') => admin.query(`UPDATE qr_accounts SET state = $2 WHERE channel_account_id = $1`, [qr, state]);
const runEvents = () => TenantContext.run({ organizationId: ORG_A, userId: IDS.alice }, async () => app.get(WebhookEventsService).runDue(new Date(Date.now() + 1000), await app.get(OrgDirectoryService).current()));
/** Un aviso de Evolution por el webhook de la instancia (como si lo mandara el servidor). */
async function hook(event: string, data: unknown): Promise<void> {
  const u = new URL(fake().instances.get(instance)!.webhookUrl);
  const r = await call('POST', `/integrations/qr/webhook/${u.pathname.split('/').pop()}?token=${u.searchParams.get('token')}`, undefined, { event, instance, data });
  expect(r.status).toBe(200);
  await runEvents();
}
const fromPhone = (id: string, remoteJid: string, message: Record<string, unknown>) => ({ key: { id, remoteJid, fromMe: true }, status: 'SERVER_ACK', message, messageTimestamp: Math.floor(Date.now() / 1000) });

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER', 'QR_PROVIDER', 'WHATSAPP_PROVIDER', 'PROVIDER_CREDENTIALS_KEY']) delete process.env[k];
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
  const made = await call('POST', '/qr-channels', T.alice, { name: 'Chip' });
  expect(made.status).toBe(201);
  qr = (await json<{ id: string }>(made)).id;
  instance = (await admin.query(`SELECT instance_name FROM qr_accounts WHERE channel_account_id = $1`, [qr])).rows[0].instance_name as string;
  fake().setState(instance, 'open');
  await admin.query(`UPDATE qr_accounts SET state = 'open' WHERE channel_account_id = $1`, [qr]);
});
afterEach(() => vi.restoreAllMocks());

describe('reglas (puras)', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const facts = (o: Partial<ChangeFacts> = {}): ChangeFacts => ({ direction: 'out', senderType: 'human', createdBy: 'u1', kind: 'text', status: 'sent', externalId: 'W1', dispatchedAt: new Date(now.getTime() - MIN), meta: { remote_jid: 'x@s.whatsapp.net' }, ...o });
  const me = { userId: 'u1', viewAll: false };
  const boss = { userId: 'u2', viewAll: true };

  it('solo por QR, solo lo que una persona escribió aquí y ya salió', () => {
    expect(changeRefusal('edit', facts(), 'evolution', me, now)).toBeNull();
    expect(changeRefusal('delete', facts({ status: 'read' }), 'evolution', me, now)).toBeNull();
    for (const provider of ['meta_cloud', 'ghl', 'zernio']) expect(changeRefusal('delete', facts(), provider, me, now)).toBe('channel');
    for (const o of [{ direction: 'in' }, { senderType: 'ai' }, { senderType: 'automation' }, { senderType: 'campaign' }, { createdBy: null }, { kind: 'note' }]) expect(changeRefusal('delete', facts(o), 'evolution', me, now)).toBe('not_ours');
    for (const status of ['queued', 'failed']) expect(changeRefusal('delete', facts({ status }), 'evolution', me, now)).toBe('not_sent');
    for (const o of [{ externalId: null }, { dispatchedAt: null }, { meta: {} }]) expect(changeRefusal('delete', facts(o), 'evolution', me, now)).toBe('unavailable');
    expect(changeRefusal('delete', facts({ meta: { remote_jid: 'x', deleted: { at: 'x' } } }), 'evolution', me, now)).toBe('deleted');
  });

  it('editar: solo quien lo escribió, solo texto y 15 minutos; eliminar: también quien ve todo, 2 días', () => {
    expect(changeRefusal('edit', facts(), 'evolution', boss, now)).toBe('not_author');
    expect(changeRefusal('delete', facts(), 'evolution', boss, now)).toBeNull();
    expect(changeRefusal('delete', facts(), 'evolution', { userId: 'u3', viewAll: false }, now)).toBe('not_author');
    expect(changeRefusal('edit', facts({ kind: 'image' }), 'evolution', me, now)).toBe('kind');
    expect(changeRefusal('delete', facts({ kind: 'image' }), 'evolution', me, now)).toBeNull();
    expect(changeRefusal('delete', facts({ kind: 'location' }), 'evolution', me, now)).toBe('kind');
    expect(changeRefusal('edit', facts({ dispatchedAt: new Date(now.getTime() - 15 * MIN) }), 'evolution', me, now)).toBe('too_late');
    expect(changeUntil('edit', facts(), 'evolution', me, now)?.toISOString()).toBe('2026-12-08T12:14:00.000Z');
    expect(changeRefusal('delete', facts({ dispatchedAt: new Date(now.getTime() - 47 * HOUR) }), 'evolution', me, now)).toBeNull();
    expect(changeRefusal('delete', facts({ dispatchedAt: new Date(now.getTime() - 48 * HOUR) }), 'evolution', me, now)).toBe('too_late');
  });
});

describe('editar y eliminar por la API', () => {
  it('lo que se envía guarda el chat de WhatsApp y con eso se edita y se elimina', async () => {
    const conv = await mkConv();
    const sent = await call('POST', `/conversations/${conv}/messages`, T.carol, { text: 'Cuesta 10' });
    expect(sent.status).toBe(201);
    const id = (await json<{ id: string }>(sent)).id;
    await vi.waitFor(async () => expect((await row(id)).meta['remote_jid']).toMatch(/@s\.whatsapp\.net$/));
    const view = await one(conv, id);
    expect(view.edit_until).toBeTruthy();
    expect(view.delete_until).toBeTruthy();
    expect(JSON.stringify(view)).not.toContain('@s.whatsapp.net');
    expect((await edit(conv, id, 'Cuesta 12')).status).toBe(200);
    expect(fake().changes).toEqual([{ instance, type: 'edit', externalId: fake().sent[0]!.externalId, remoteJid: fake().changes[0]!.remoteJid, text: 'Cuesta 12' }]);
    expect((await remove(conv, id)).status).toBe(200);
    expect(fake().changes.map((c) => c.type)).toEqual(['edit', 'delete']);
  });

  it('editar guarda el texto original, deja «Editado» y audita sin el texto; repetirlo no vuelve a llamar a WhatsApp', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    expect((await edit(conv, id, 'Cuesta 12')).status).toBe(200);
    expect((await edit(conv, id, 'Cuesta 12')).status).toBe(200);
    expect(fake().changes).toHaveLength(1);
    expect((await edit(conv, id, 'Cuesta 13')).status).toBe(200);
    const r = await row(id);
    expect(r.body).toBe('Cuesta 13');
    expect(r.meta['edited']).toMatchObject({ previous: 'Cuesta 10', hidden: false, by: IDS.carol });
    const view = await one(conv, id);
    expect(view).toMatchObject({ text: 'Cuesta 13', edited: { hidden: false } });
    expect(JSON.stringify(view)).not.toContain('Cuesta 10');
    const a = await audits(conv);
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ field: 'message_edited', source: 'manual', user_id: IDS.carol, new_value: { message_id: id } });
    expect(JSON.stringify(a)).not.toContain('Cuesta');
  });

  it('eliminar para todos conserva la fila, lo marca, cambia la lista y es idempotente', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv, { text: 'Precio equivocado' });
    const first = await json<{ deleted_at: string }>(await remove(conv, id));
    const again = await json<{ deleted_at: string }>(await remove(conv, id));
    expect(again.deleted_at).toBe(first.deleted_at);
    expect(fake().changes).toHaveLength(1);
    expect((await row(id)).body).toBe('Precio equivocado');
    const view = await one(conv, id);
    expect(view).toMatchObject({ deleted_at: first.deleted_at, edit_until: null, delete_until: null, text: 'Precio equivocado' });
    expect(view.extra).toBeNull();
    const list = await json<{ items: Array<{ id: string; last_message: { preview: string } }> }>(await call('GET', '/conversations?tab=working', T.carol));
    expect(list.items.find((c) => c.id === conv)!.last_message.preview).toBe('Mensaje eliminado');
    expect(await audits(conv)).toEqual([expect.objectContaining({ field: 'message_deleted', user_id: IDS.carol })]);
  });

  it('lo eliminado ya no se edita, ni se cita, ni se reenvía, y su cita no repite el texto', async () => {
    const conv = await mkConv();
    const other = await mkConv();
    const { id } = await mkSent(conv, { text: 'Dato privado' });
    const reply = await mkSent(conv, { text: 'Corrijo' });
    await admin.query(`UPDATE messages SET reply_to_message_id = $1 WHERE id = $2`, [id, reply.id]);
    expect((await remove(conv, id)).status).toBe(200);
    expect((await errorOf(await edit(conv, id, 'otro'))).code).toBe('MESSAGE_DELETED');
    expect((await errorOf(await call('POST', `/conversations/${conv}/messages`, T.carol, { text: 'x', reply_to_message_id: id }))).code).toBe('REPLY_TARGET_DELETED');
    const fwd = await call('POST', `/conversations/${conv}/messages/${id}/forward`, T.carol, { to_conversation_id: other }, { 'idempotency-key': `k-${randomUUID()}` });
    expect((await errorOf(fwd)).code).toBe('FORWARD_UNSUPPORTED');
    expect((await one(conv, reply.id)).reply_to!.text).toBe('Mensaje eliminado');
  });

  it('permisos: sin sesión 401; otra asesora y otra empresa 404; quien ve todo elimina pero no edita', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    expect((await call('PATCH', `/conversations/${conv}/messages/${id}`, undefined, { text: 'x' })).status).toBe(401);
    expect((await call('DELETE', `/conversations/${conv}/messages/${id}`)).status).toBe(401);
    for (const token of [T.eve, T.bob]) {
      expect((await edit(conv, id, 'x', token)).status).toBe(404);
      expect((await remove(conv, id, token)).status).toBe(404);
    }
    expect((await errorOf(await edit(conv, id, 'x', T.alice))).code).toBe('NOT_AUTHOR');
    const admins = await one(conv, id, T.alice);
    expect(admins.edit_until).toBeNull();
    expect(admins.delete_until).toBeTruthy();
    expect(fake().changes).toHaveLength(0);
    expect((await remove(conv, id, T.alice)).status).toBe(200);
    expect((await row(id)).meta['deleted']).toMatchObject({ by: IDS.alice });
  });

  it('un mensaje de otra conversación es 404; en una finalizada no se puede; fuera de plazo tampoco', async () => {
    const conv = await mkConv();
    const other = await mkConv();
    const { id } = await mkSent(other);
    expect((await edit(conv, id, 'x')).status).toBe(404);
    expect((await remove(conv, id)).status).toBe(404);
    const closed = await mkConv({ status: 'closed' });
    const old = await mkSent(closed);
    expect((await errorOf(await remove(closed, old.id))).code).toBe('CONVERSATION_CLOSED');
    expect((await one(closed, old.id)).delete_until).toBeNull();
    const late = await mkSent(conv, { age: 16 * MIN });
    expect((await errorOf(await edit(conv, late.id, 'x'))).code).toBe('EDIT_TOO_LATE');
    expect((await one(conv, late.id)).edit_until).toBeNull();
    const veryLate = await mkSent(conv, { age: 49 * HOUR });
    expect((await errorOf(await remove(conv, veryLate.id))).code).toBe('DELETE_TOO_LATE');
    expect(fake().changes).toHaveLength(0);
  });

  it('por WhatsApp oficial no existe: 409 y el hilo no lo ofrece', async () => {
    const made = await call('POST', '/channels', T.alice, { name: 'Oficial', waba_id: '1234567890123', phone_number_id: '1090123456789', access_token: FAKE_WHATSAPP_TOKEN });
    expect(made.status).toBe(201);
    const conv = await mkConv({ channel: (await json<{ id: string }>(made)).id });
    const { id } = await mkSent(conv);
    expect((await errorOf(await edit(conv, id, 'x'))).code).toBe('MESSAGE_CHANGE_UNSUPPORTED');
    expect((await errorOf(await remove(conv, id))).code).toBe('MESSAGE_CHANGE_UNSUPPORTED');
    expect(await one(conv, id)).toMatchObject({ edit_until: null, delete_until: null });
  });

  it('si WhatsApp rechaza de plano, la petición falla y no queda nada pendiente', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('rejected');
    expect((await errorOf(await edit(conv, id, 'Cuesta 12'))).code).toBe('MESSAGE_CHANGE_FAILED');
    expect((await row(id)).body).toBe('Cuesta 10');
    expect(await changes(id)).toEqual([]);
    expect(await audits(conv)).toEqual([]);
  });

  it('los avisos de WhatsApp sobre lo que cambiamos no lo ocultan ni crean burbujas nuevas', async () => {
    const conv = await mkConv();
    const jid = '593988000001@s.whatsapp.net';
    const { id, externalId } = await mkSent(conv, { jid });
    expect((await edit(conv, id, 'Cuesta 12')).status).toBe(200);
    // El mismo cambio visto por el equipo vinculado: cifrado (sin texto) o con el texto
    await hook('messages.upsert', fromPhone('EDIT-ECO-000000000001', jid, { secretEncryptedMessage: { secretEncType: 2, targetMessageKey: { id: externalId } } }));
    await hook('messages.upsert', fromPhone('EDIT-ECO-000000000002', jid, { protocolMessage: { type: 14, key: { id: externalId }, editedMessage: { conversation: 'Cuesta 12' } } }));
    expect((await one(conv, id)).edited).toMatchObject({ hidden: false });
    expect((await remove(conv, id)).status).toBe(200);
    await hook('messages.upsert', fromPhone('REVOKE-ECO-0000000001', jid, { protocolMessage: { type: 0, key: { id: externalId, fromMe: true, remoteJid: jid } } }));
    expect(await thread(conv)).toHaveLength(1);
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n).toBe(1);
  });
});

describe('cambios pendientes: se reintentan solos (ADR-84)', () => {
  it('la espera crece de 10 segundos a un tope de 5 minutos', () => {
    expect([1, 2, 3, 6, 20].map(retryDelay)).toEqual([10_000, 20_000, 40_000, 300_000, 300_000]);
  });

  it('WhatsApp no responde al editar: queda pendiente, el mensaje no cambia y la tarea lo aplica cuando vuelve', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('unavailable');
    const res = await edit(conv, id, 'Cuesta 12');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id, edited_at: null, pending: true });
    expect((await row(id)).body).toBe('Cuesta 10');
    expect((await one(conv, id)).pending_change).toMatchObject({ action: 'edit', state: 'pending', text: 'Cuesta 12', reason: null, can_cancel: true });
    // Todavía no toca
    await tick(1_000);
    expect(fake().changes).toHaveLength(0);
    await tick(11_000);
    expect(fake().changes).toEqual([expect.objectContaining({ type: 'edit', text: 'Cuesta 12' })]);
    const r = await row(id);
    expect(r.body).toBe('Cuesta 12');
    expect(r.meta['edited']).toMatchObject({ previous: 'Cuesta 10', by: IDS.carol });
    expect((await one(conv, id)).pending_change).toBeNull();
    expect(await changes(id)).toEqual([expect.objectContaining({ status: 'done', attempts: 2 })]);
    const a = await audits(conv);
    expect(a.map((x) => [x.field, x.source])).toEqual([['message_change_queued', 'manual'], ['message_edited', 'automation']]);
    expect(JSON.stringify(a)).not.toContain('Cuesta');
    // Otra pasada no repite nada
    await tick(60_000);
    expect(fake().changes).toHaveLength(1);
  });

  it('con la sesión caída ni se llama a WhatsApp ni se gastan intentos; al volver, se elimina', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    await sessionState('closed');
    expect(await json(await remove(conv, id))).toEqual({ id, deleted_at: null, pending: true });
    await tick(31_000);
    await tick(70_000);
    expect(fake().changes).toHaveLength(0);
    expect(await changes(id)).toEqual([expect.objectContaining({ action: 'delete', status: 'pending', attempts: 0, body: null })]);
    await sessionState('open');
    await tick(120_000);
    expect(fake().changes.map((x) => x.type)).toEqual(['delete']);
    expect((await row(id)).meta['deleted']).toMatchObject({ by: IDS.carol });
  });

  it('si vence el plazo queda «no se pudo», el mensaje intacto, y la persona quita el aviso', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('unavailable');
    expect((await edit(conv, id, 'Cuesta 12')).status).toBe(200);
    fake().failNext('unavailable');
    await tick(11_000);
    expect(await changes(id)).toEqual([expect.objectContaining({ status: 'pending', attempts: 2 })]);
    await tick(15 * MIN);
    expect(await changes(id)).toEqual([expect.objectContaining({ status: 'failed', reason: 'expired' })]);
    expect((await row(id)).body).toBe('Cuesta 10');
    expect((await one(conv, id)).pending_change).toMatchObject({ state: 'failed', reason: 'expired' });
    expect(await json(await cancel(conv, id))).toEqual({ id, cancelled: true });
    expect((await one(conv, id)).pending_change).toBeNull();
    expect(await json(await cancel(conv, id))).toEqual({ id, cancelled: false });
  });

  it('un rechazo en el reintento no se insiste más', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('rate_limited');
    expect((await remove(conv, id)).status).toBe(200);
    fake().failNext('rejected');
    await tick(11_000);
    await tick(60_000);
    expect(await changes(id)).toEqual([expect.objectContaining({ status: 'failed', reason: 'rejected' })]);
    expect((await row(id)).meta['deleted']).toBeUndefined();
    expect(fake().changes).toHaveLength(0);
  });

  it('manda lo último que se pidió: otra edición reemplaza, eliminar anula la edición y volver al texto original la abandona', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('unavailable');
    await edit(conv, id, 'Cuesta 12');
    expect(await json(await edit(conv, id, 'Cuesta 13'))).toMatchObject({ pending: false });
    await tick(11_000);
    expect(fake().changes.map((x) => x.text)).toEqual(['Cuesta 13']);
    expect((await changes(id)).map((x) => x.status)).toEqual(['cancelled']);

    fake().failNext('unavailable');
    await edit(conv, id, 'Cuesta 14');
    expect(await json(await edit(conv, id, 'Cuesta 13'))).toMatchObject({ pending: false });
    expect((await changes(id)).map((x) => x.status)).toEqual(['cancelled', 'cancelled']);

    fake().failNext('unavailable');
    await edit(conv, id, 'Cuesta 15');
    fake().failNext('unavailable');
    expect(await json(await remove(conv, id))).toMatchObject({ pending: true });
    expect((await changes(id)).filter((x) => x.status === 'pending')).toEqual([expect.objectContaining({ action: 'delete' })]);
    expect((await errorOf(await edit(conv, id, 'Cuesta 16'))).code).toBe('MESSAGE_DELETE_PENDING');
  });

  it('cancelar: sin sesión 401, otra asesora y otra empresa 404; quien ve todo puede, y la tarea ya no lo toca', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('unavailable');
    await remove(conv, id);
    expect((await call('DELETE', `/conversations/${conv}/messages/${id}/change`)).status).toBe(401);
    for (const token of [T.eve, T.bob]) expect((await cancel(conv, id, token)).status).toBe(404);
    expect((await one(conv, id, T.alice)).pending_change).toMatchObject({ can_cancel: true });
    expect(await json(await cancel(conv, id, T.alice))).toEqual({ id, cancelled: true });
    await tick(11_000);
    expect(fake().changes).toHaveLength(0);
    expect((await audits(conv)).map((x) => x.field)).toEqual(['message_change_queued', 'message_change_cancelled']);
  });

  it('mientras la tarea lo está aplicando no se puede pedir ni cancelar otro cambio, y nadie más lo toma', async () => {
    const conv = await mkConv();
    const { id } = await mkSent(conv);
    fake().failNext('unavailable');
    await edit(conv, id, 'Cuesta 12');
    await admin.query(`UPDATE message_changes SET in_flight_until = now() + interval '1 minute' WHERE message_id = $1`, [id]);
    expect((await errorOf(await edit(conv, id, 'Cuesta 13'))).code).toBe('MESSAGE_CHANGE_IN_PROGRESS');
    expect((await errorOf(await remove(conv, id))).code).toBe('MESSAGE_CHANGE_IN_PROGRESS');
    expect((await errorOf(await cancel(conv, id))).code).toBe('MESSAGE_CHANGE_IN_PROGRESS');
    await tick(11_000);
    expect(fake().changes).toHaveLength(0);
    // Si el proceso murió a medias, la reserva vence y se retoma
    await tick(2 * MIN);
    expect(fake().changes).toHaveLength(1);
  });

  it('cada empresa solo reintenta lo suyo; finalizar no lo detiene y quitar la conexión sí', async () => {
    const conv = await mkConv();
    const gone = await mkConv();
    const a = await mkSent(conv);
    const b = await mkSent(gone);
    fake().failNext('unavailable');
    await remove(conv, a.id);
    expect(await TenantContext.run({ organizationId: ORG_B }, () => app.get(MessageChangesService).runDue(new Date(Date.now() + 11_000)))).toBe(0);
    await admin.query(`UPDATE conversations SET status = 'closed' WHERE id = $1`, [conv]);
    await tick(11_000);
    expect((await row(a.id)).meta['deleted']).toBeTruthy();

    fake().failNext('unavailable');
    await remove(gone, b.id);
    await admin.query(`UPDATE channel_accounts SET deleted_at = now() WHERE id = $1`, [qr]);
    await tick(11_000);
    expect(await changes(b.id)).toEqual([expect.objectContaining({ status: 'failed', reason: 'connection_removed' })]);
  });
});
