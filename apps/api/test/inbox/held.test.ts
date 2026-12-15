// ADR-83 — Ventana para editar antes de enviar. Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/conversations/:id/held
//   POST /v1/conversations/:id/held/:heldId/edit
//   PATCH /v1/conversations/:id/held/:heldId
//   DELETE /v1/conversations/:id/held/:heldId
//   POST /v1/conversations/:id/held/:heldId/send
//   GET /v1/me/send-delay
//   PUT /v1/me/send-delay
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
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
import { AutoCloseService, HeldMessagesService, InboxModule } from '../../src/modules/inbox';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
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
const later = (ms: number): Date => new Date(Date.now() + ms);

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
  const phone = `+59398600${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  return (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $9, $4, $5, $6, $7, 1, $8) RETURNING id`, [org, contact, o.channel ?? (org === ORG_B ? channelB : channelA), owner, owner ? new Date() : null, ago(30 * MIN), o.lastInbound === undefined ? ago(HOUR) : o.lastInbound, phone.slice(1), o.status ?? 'working'])).rows[0].id as string;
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
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test') };
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  channelB = await connect(T.bob, '1090123456780', 'Soporte', '1234567890124');
});

const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;
const run = (now: Date, organizationId: string = ORG_A) => TenantContext.run({ organizationId }, () => app.get(HeldMessagesService).runDue(now));
const errorOf = async (r: Response) => (await json<{ error: { code: string } }>(r)).error;

interface Held { held: true; id: string; text: string; status: string; reason: string | null; send_after: string; seconds_left: number; message_id: string | null; mine: boolean }
const setDelay = async (token: string, seconds: number): Promise<void> => {
  const r = await call('PUT', '/me/send-delay', token, { seconds });
  expect(r.status, await r.clone().text()).toBe(200);
};
async function hold(conv: string, text = 'Hola, con gusto', token = T.carol): Promise<Held> {
  const r = await call('POST', `/conversations/${conv}/messages`, token, { text });
  expect(r.status, await r.clone().text()).toBe(201);
  const h = await json<Held>(r);
  expect(h.held).toBe(true);
  return h;
}
const listOf = async (conv: string, token = T.carol) => (await json<{ items: Held[] }>(await call('GET', `/conversations/${conv}/held`, token))).items;
const outbound = async (conv: string) => (await admin.query(`SELECT id, body, status, sender_type, created_by, meta, reply_to_message_id FROM messages WHERE conversation_id = $1 AND direction = 'out' AND kind <> 'note' ORDER BY sent_at, id`, [conv])).rows as Array<Record<string, unknown>>;
const row = async (id: string) => (await admin.query('SELECT status, reason, message_id, body FROM held_messages WHERE id = $1', [id])).rows[0] as { status: string; reason: string | null; message_id: string | null; body: string };
const conversation = async (id: string) => (await admin.query('SELECT status, owner_id FROM conversations WHERE id = $1', [id])).rows[0] as { status: string; owner_id: string | null };

describe('la ventana de cada persona', () => {
  it('viene apagada: el mensaje sale al instante, como siempre; se elige entre 0, 10, 30 y 60 y es solo suya', async () => {
    expect(await json(await call('GET', '/me/send-delay', T.carol))).toEqual({ seconds: 0 });
    const conv = await mkConv();
    const sent = await json<{ held?: boolean; status: string }>(await call('POST', `/conversations/${conv}/messages`, T.carol, { text: 'Ya' }));
    expect(sent.held).toBeUndefined();
    expect(sent.status).toBe('sent');
    await setDelay(T.carol, 30);
    await setDelay(T.carol, 60); // cambiarla no crea otra fila
    expect(await json(await call('GET', '/me/send-delay', T.carol))).toEqual({ seconds: 60 });
    expect(await json(await call('GET', '/me/send-delay', T.eve))).toEqual({ seconds: 0 });
    expect(await json(await call('GET', '/me/send-delay', T.bob))).toEqual({ seconds: 0 });
    expect((await call('PUT', '/me/send-delay', T.carol, { seconds: 15 })).status).toBe(400);
    expect((await call('PUT', '/me/send-delay', undefined, { seconds: 10 })).status).toBe(401);
  });
});

describe('en espera y salida', () => {
  it('no sale ni mueve la conversación hasta que vence; entonces sale UNA vez, a nombre de quien lo escribió y citando lo citado', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv({ status: 'pending' });
    const quoted = (await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, external_id) SELECT gen_random_uuid(), $1, id, channel_account_id, 'in', 'contact', 'text', '¿Cuánto cuesta?', 'received', now() - interval '5 minutes', 'wamid.pregunta' FROM conversations WHERE id = $2 RETURNING id`, [ORG_A, conv])).rows[0].id as string;
    const before = fake().outbox.length;
    const r = await call('POST', `/conversations/${conv}/messages`, T.carol, { text: 'Cuesta $20', reply_to_message_id: quoted });
    const h = await json<Held>(r);
    expect(h).toMatchObject({ held: true, text: 'Cuesta $20', status: 'waiting', mine: true });
    expect(h.seconds_left).toBeGreaterThan(8);
    expect(await outbound(conv)).toEqual([]);
    expect(fake().outbox).toHaveLength(before);
    expect(await conversation(conv)).toMatchObject({ status: 'pending' });
    expect(await listOf(conv)).toHaveLength(1);

    expect(await run(new Date())).toBe(0);
    expect(await run(later(11_000))).toBe(1);
    expect(await run(later(12_000))).toBe(0);
    const [m] = await outbound(conv);
    expect(await outbound(conv)).toHaveLength(1);
    expect(m).toMatchObject({ body: 'Cuesta $20', status: 'sent', sender_type: 'human', created_by: IDS.carol, reply_to_message_id: quoted, meta: {} });
    expect(fake().outbox.slice(before)).toHaveLength(1);
    expect(await conversation(conv)).toMatchObject({ status: 'waiting' });
    expect(await row(h.id)).toMatchObject({ status: 'sent', message_id: m!.id });
    expect(await listOf(conv)).toEqual([]);
    // la auditoría registra la espera sin el texto
    const audit = (await admin.query(`SELECT new_value FROM audit_logs WHERE entity_type = 'held_message' AND entity_id = $1`, [h.id])).rows;
    expect(audit).toContainEqual({ new_value: { conversation_id: conv, delay_seconds: 10 } });
    expect(JSON.stringify(audit)).not.toContain('Cuesta');
  });

  it('editar detiene la cuenta, guardar la reinicia y el cliente recibe solo la versión final', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv, 'Te cuesta $2');
    const editing = await call('POST', `/conversations/${conv}/held/${h.id}/edit`, T.carol);
    expect(await json<Held>(editing)).toMatchObject({ status: 'editing', seconds_left: 0 });
    expect(await run(later(60_000))).toBe(0);
    expect(await outbound(conv)).toEqual([]);
    const saved = await json<Held>(await call('PATCH', `/conversations/${conv}/held/${h.id}`, T.carol, { text: 'Te cuesta $20' }));
    expect(saved).toMatchObject({ status: 'waiting', text: 'Te cuesta $20' });
    expect(saved.seconds_left).toBeGreaterThan(8);
    expect((await call('PATCH', `/conversations/${conv}/held/${h.id}`, T.carol, { text: '   ' })).status).toBe(400);
    const before = fake().outbox.length;
    await run(later(11_000));
    expect((await outbound(conv)).map((m) => m.body)).toEqual(['Te cuesta $20']);
    expect(fake().outbox.slice(before)).toEqual([expect.objectContaining({ text: 'Te cuesta $20' })]);
    // ya salió: ni editar, ni guardar, ni deshacer
    for (const [method, path, body] of [['POST', `${h.id}/edit`, undefined], ['PATCH', h.id, { text: 'Otra' }], ['DELETE', h.id, undefined], ['POST', `${h.id}/send`, undefined]] as const) {
      expect(await errorOf(await call(method, `/conversations/${conv}/held/${path}`, T.carol, body))).toMatchObject({ code: 'HELD_ALREADY_SENT' });
    }
  });

  it('deshacer devuelve el texto y no sale nada; repetirlo no cambia nada', async () => {
    await setDelay(T.carol, 30);
    const conv = await mkConv();
    const h = await hold(conv, 'Esto no va');
    const undone = await call('DELETE', `/conversations/${conv}/held/${h.id}`, T.carol);
    expect(undone.status).toBe(200);
    expect(await json<Held>(undone)).toMatchObject({ status: 'discarded', text: 'Esto no va' });
    expect((await call('DELETE', `/conversations/${conv}/held/${h.id}`, T.carol)).status).toBe(200);
    expect(await errorOf(await call('POST', `/conversations/${conv}/held/${h.id}/edit`, T.carol))).toMatchObject({ code: 'HELD_NOT_PENDING' });
    await run(later(HOUR));
    expect(await outbound(conv)).toEqual([]);
    expect(await listOf(conv)).toEqual([]);
  });

  it('una edición abandonada no sale sola: queda «sin enviar» para decidir, y se puede enviar a mano', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    await call('POST', `/conversations/${conv}/held/${h.id}/edit`, T.carol);
    await run(later(6 * MIN));
    expect(await row(h.id)).toMatchObject({ status: 'unsent', reason: 'edit_abandoned' });
    expect(await outbound(conv)).toEqual([]);
    const sent = await call('POST', `/conversations/${conv}/held/${h.id}/send`, T.carol);
    expect(await json<Held>(sent)).toMatchObject({ status: 'sent' });
    expect((await outbound(conv)).map((m) => m.status)).toEqual(['sent']);
  });

  it('si el servidor estuvo detenido y venció hace mucho, no sale tarde sin avisar', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    await run(later(30 * MIN));
    expect(await row(h.id)).toMatchObject({ status: 'unsent', reason: 'late' });
    expect(await outbound(conv)).toEqual([]);
  });

  it('al salir se vuelven a comprobar las reglas: con la ventana de 24 h ya cerrada no sale y dice por qué', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    await admin.query(`UPDATE conversations SET last_inbound_at = now() - interval '25 hours' WHERE id = $1`, [conv]);
    await run(later(11_000));
    expect(await row(h.id)).toMatchObject({ status: 'unsent', reason: 'window_closed' });
    expect(await outbound(conv)).toEqual([]);
    // y guardar otra vez tampoco deja
    expect(await errorOf(await call('PATCH', `/conversations/${conv}/held/${h.id}`, T.carol, { text: 'Otra' }))).toMatchObject({ code: 'WINDOW_CLOSED' });
  });

  it('lo que no se puede enviar falla de inmediato, sin quedar en espera; GoHighLevel sale al instante', async () => {
    await setDelay(T.carol, 10);
    const closed = await mkConv({ lastInbound: ago(25 * HOUR) });
    expect(await errorOf(await call('POST', `/conversations/${closed}/messages`, T.carol, { text: 'Hola' }))).toMatchObject({ code: 'WINDOW_CLOSED' });
    expect(await listOf(closed)).toEqual([]);
    const ghl = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, is_official, name, status) VALUES (gen_random_uuid(), $1, 'ghl', false, 'GoHighLevel', 'active') RETURNING id`, [ORG_A])).rows[0].id as string;
    const conv = await mkConv({ channel: ghl });
    const r = await json<{ held?: boolean }>(await call('POST', `/conversations/${conv}/messages`, T.carol, { text: 'Hola' }));
    expect(r.held).toBeUndefined();
    expect(await outbound(conv)).toHaveLength(1);
  });

  it('a la vez: salida automática, deshacer y dos pasadas no mandan dos veces ni se contradicen', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    const due = later(11_000);
    await Promise.all([run(due), run(due)]);
    expect(await outbound(conv)).toHaveLength(1);
    const other = await mkConv();
    const h2 = await hold(other);
    const [, undo] = await Promise.all([run(later(11_000)), call('DELETE', `/conversations/${other}/held/${h2.id}`, T.carol)]);
    const state = await row(h2.id);
    if (undo.status === 200) {
      expect(state.status).toBe('discarded');
      expect(await outbound(other)).toEqual([]);
    } else {
      expect(undo.status).toBe(409);
      expect(state.status).toBe('sent');
      expect(await outbound(other)).toHaveLength(1);
    }
    expect((await row(h.id)).status).toBe('sent');
  });

  it('la salida automática toma los bloqueos en el mismo orden que deshacer: primero la conversación, luego la fila', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    let pass: Promise<number> | undefined;
    await admin.query('BEGIN');
    try {
      // lo primero que hace «deshacer» (y editar, y «enviar ahora»): bloquear la conversación
      await admin.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [conv]);
      pass = run(later(11_000));
      await expect.poll(async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0].n as number).toBeGreaterThan(0);
      // lo segundo: su fila. Si la pasada ya la tuviera mientras espera la conversación, serían bloqueos cruzados (500 al deshacer o un «No salió» sin motivo)
      await admin.query('SELECT 1 FROM held_messages WHERE id = $1 FOR UPDATE NOWAIT', [h.id]);
    } finally {
      await admin.query('ROLLBACK');
      await pass;
    }
    expect(await row(h.id)).toMatchObject({ status: 'sent' });
    expect(await outbound(conv)).toHaveLength(1);
  });

  it('sale sola por el temporizador del servidor, sin la tarea periódica', async () => {
    await setDelay(T.carol, 10);
    const conv = await mkConv();
    const h = await hold(conv);
    await new Promise((resolve) => setTimeout(resolve, 11_500));
    expect(await row(h.id)).toMatchObject({ status: 'sent' });
    expect(await outbound(conv)).toHaveLength(1);
  }, 30_000);
});

describe('finalizar, transferir, eliminar y lo automático', () => {
  it('finalizar suelta primero lo pendiente; lo que se estaba editando queda sin enviar', async () => {
    await setDelay(T.carol, 60);
    const conv = await mkConv();
    const waiting = await hold(conv, 'Gracias por escribir');
    const editing = await hold(conv, 'A medias');
    await call('POST', `/conversations/${conv}/held/${editing.id}/edit`, T.carol);
    expect((await call('POST', `/conversations/${conv}/close`, T.carol)).status).toBe(200);
    expect((await outbound(conv)).map((m) => [m.body, m.status])).toEqual([['Gracias por escribir', 'sent']]);
    expect(await row(waiting.id)).toMatchObject({ status: 'sent' });
    expect(await row(editing.id)).toMatchObject({ status: 'unsent', reason: 'conversation_closed' });
    expect(await conversation(conv)).toMatchObject({ status: 'closed' });
  });

  it('transferir suelta primero lo pendiente, a nombre de quien lo escribió', async () => {
    await setDelay(T.carol, 60);
    const conv = await mkConv();
    const h = await hold(conv, 'Ya te atiende mi compañera');
    const r = await call('POST', `/conversations/${conv}/transfer`, T.alice, { to_user_id: IDS.eve });
    expect(r.status, await r.clone().text()).toBe(200);
    expect((await outbound(conv)).map((m) => [m.created_by, m.status])).toEqual([[IDS.carol, 'sent']]);
    expect(await row(h.id)).toMatchObject({ status: 'sent' });
    expect(await conversation(conv)).toMatchObject({ status: 'pending', owner_id: IDS.eve });
  });

  it('eliminar la conversación descarta lo que esperaba', async () => {
    await setDelay(T.carol, 60);
    const conv = await mkConv();
    const h = await hold(conv);
    expect((await call('DELETE', `/conversations/${conv}`, T.alice)).status).toBe(200);
    await run(later(2 * MIN));
    expect(await row(h.id)).toMatchObject({ status: 'discarded', reason: 'conversation_deleted' });
    expect(await outbound(conv)).toEqual([]);
  });

  it('mientras alguien está por contestar, la conversación no se finaliza sola', async () => {
    await setDelay(T.carol, 60);
    const conv = await mkConv();
    const queue = (await admin.query(`INSERT INTO queues(id, organization_id, name, auto_close_hours) VALUES (gen_random_uuid(), $1, 'Ventas', 1) RETURNING id`, [ORG_A])).rows[0].id as string;
    await admin.query(`UPDATE conversations SET status = 'waiting', queue_id = $2, last_message_at = now() - interval '3 hours' WHERE id = $1`, [conv, queue]);
    const h = await hold(conv);
    const sweep = () => TenantContext.run({ organizationId: ORG_A }, () => app.get(AutoCloseService).runDue(new Date()));
    expect(await sweep()).toBe(0);
    await call('DELETE', `/conversations/${conv}/held/${h.id}`, T.carol);
    expect(await sweep()).toBe(1);
  });
});

describe('permisos y aislamiento', () => {
  it('cada quien ve lo suyo; quien ve todo solo ve lo ajeno que quedó sin enviar y puede descartarlo, no editarlo ni enviarlo', async () => {
    await setDelay(T.carol, 60);
    const conv = await mkConv();
    const h = await hold(conv);
    expect(await listOf(conv, T.alice)).toEqual([]);
    expect((await call('GET', `/conversations/${conv}/held`, T.eve)).status).toBe(404);
    for (const [method, path, body] of [['POST', `${h.id}/edit`, undefined], ['PATCH', h.id, { text: 'Otra' }], ['POST', `${h.id}/send`, undefined]] as const) {
      expect(await errorOf(await call(method, `/conversations/${conv}/held/${path}`, T.alice, body))).toMatchObject({ code: 'HELD_NOT_YOURS' });
      expect((await call(method, `/conversations/${conv}/held/${path}`, T.eve, body)).status).toBe(404);
      expect((await call(method, `/conversations/${conv}/held/${path}`, undefined, body)).status).toBe(401);
    }
    expect((await call('DELETE', `/conversations/${conv}/held/${h.id}`, T.eve)).status).toBe(404);
    await admin.query(`UPDATE held_messages SET status = 'unsent', reason = 'late' WHERE id = $1`, [h.id]);
    expect(await listOf(conv, T.alice)).toEqual([expect.objectContaining({ id: h.id, mine: false, reason: 'late' })]);
    expect((await call('DELETE', `/conversations/${conv}/held/${h.id}`, T.alice)).status).toBe(200);
  });

  it('aislamiento A↔B: lo que espera en una empresa no existe para la otra', async () => {
    await setDelay(T.carol, 60);
    await setDelay(T.bob, 60);
    const mine = await mkConv();
    const theirs = await mkConv({ org: ORG_B, owner: IDS.bob });
    const h = await hold(mine, 'Secreto de A');
    const theirsHeld = await hold(theirs, 'De B', T.bob);
    expect((await call('GET', `/conversations/${mine}/held`, T.bob)).status).toBe(404);
    for (const [method, path, body] of [['POST', `${h.id}/edit`, undefined], ['PATCH', h.id, { text: 'Otra' }], ['DELETE', h.id, undefined], ['POST', `${h.id}/send`, undefined]] as const) {
      for (const conv of [mine, theirs]) {
        const r = await call(method, `/conversations/${conv}/held/${path}`, T.bob, body);
        expect(r.status).toBe(404);
        expect(await r.text()).not.toContain('Secreto');
      }
    }
    await run(later(2 * MIN), ORG_B);
    expect(await row(h.id)).toMatchObject({ status: 'waiting' });
    expect(await row(theirsHeld.id)).toMatchObject({ status: 'sent' });
  });
});
