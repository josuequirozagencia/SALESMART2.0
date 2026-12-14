// ADR-87 · Fase 5 — el seguimiento con IA en Contactos (filtro `follow_up`) y en el tablero de Oportunidades (chip y filtro). Sin rutas nuevas: son los listados de siempre.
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
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, OpportunitiesModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
}

async function seed(): Promise<void> {
  await admin.query('TRUNCATE stage_history, opportunities, pipeline_stages, pipelines, conversation_favorites, messages, conversations, webhook_events, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  const orgs: Array<[string, string, string, string]> = [[IDS.platformOrg, 'platform', 'Plataforma', 'UTC'], [ORG_A, 'client', 'Barbería Norte', 'America/Guayaquil'], [ORG_B, 'client', 'Estudio Luna', 'UTC']];
  for (const [id, kind, name, tz] of orgs) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,$4)`, [id, kind, name, tz]);
  const users: Array<[string, string, string]> = [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', 'Root']];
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
async function connect(token: string, phoneId: string, name: string): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: '1234567890123', phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

let seq = 0;
/** Una conversación con un mensaje del cliente (con identificador del proveedor), otro nuestro y una nota. */
async function mkConv(o: { org?: string; owner?: string | null; status?: string; lastInbound?: Date } = {}): Promise<{ id: string; inbound: string; outbound: string; note: string; phone: string; ext: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const channel = org === ORG_B ? channelB : channelA;
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const status = o.status ?? (owner ? 'working' : 'unassigned');
  const phone = `+59398500${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id`, [org, `Cliente ${seq}`])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  const id = (
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id, closed_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 2, $9, $10) RETURNING id`,
      [org, contact, channel, status, owner, owner ? new Date() : null, ago(30 * MIN), o.lastInbound ?? ago(HOUR), phone.slice(1), status === 'closed' ? new Date() : null],
    )
  ).rows[0].id as string;
  const ext = `wamid.IN.${seq}`;
  const mk = async (dir: 'in' | 'out', kind: string, extId: string | null): Promise<string> =>
    (
      await admin.query(
        `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, meta, status, sent_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'Hola', '{}'::jsonb, $8, $9) RETURNING id`,
        [org, id, channel, extId, dir, dir === 'in' ? 'contact' : 'human', kind, kind === 'note' ? 'internal' : dir === 'in' ? 'received' : 'sent', ago(HOUR)],
      )
    ).rows[0].id as string;
  return { id, inbound: await mk('in', 'text', ext), outbound: await mk('out', 'text', `wamid.OUT.${seq}`), note: await mk('out', 'note', null), phone, ext };
}
beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  await start();
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  agents.clear();
  await admin.query('TRUNCATE agent_follow_up_runs, agent_follow_up_chains, agent_follow_up_steps, agent_follow_ups, agent_channels, agents CASCADE');
  await seed();
  app.get(OrgDirectoryService).invalidate();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  channelB = await connect(T.bob, '1090123456780', 'Soporte');
});




/** Un agente por empresa y prueba (el nombre es único en la empresa). */
const agents = new Map<string, string>();
async function agent(org = ORG_A): Promise<string> {
  const known = agents.get(org);
  if (known) return known;
  const id = (await admin.query(`INSERT INTO agents(id, organization_id, name, model) VALUES (gen_random_uuid(), $1, 'Sofía', 'gpt-4o-mini') RETURNING id`, [org])).rows[0].id as string;
  agents.set(org, id);
  return id;
}
interface ChainOpts { status?: string; total?: number; last?: number; repliedStep?: number; silence?: string; current?: boolean; org?: string; agentId?: string }
async function chain(conv: string, o: ChainOpts = {}): Promise<void> {
  const org = o.org ?? ORG_A;
  const status = o.status ?? 'active';
  const live = status === 'active' || status === 'paused';
  const contact = (await admin.query('SELECT contact_id FROM conversations WHERE id = $1', [conv])).rows[0].contact_id as string;
  await admin.query(
    `INSERT INTO agent_follow_up_chains(id, organization_id, conversation_id, contact_id, agent_id, origin, status, total_steps, last_step_sent, next_send_at, silence_kind, chain_inbound_at, ended_reason, started_at, ended_at, replied_at, replied_step, is_current, paused_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, 'auto', $5, $6, $7, $8, $9, now() - interval '3 hours', $10, now() - interval '2 hours', $11, $12, $13, $14, $15)`,
    [
      org, conv, contact, o.agentId ?? (await agent(org)), status, o.total ?? 3, o.last ?? 0,
      status === 'active' ? new Date(Date.now() + HOUR) : null,
      o.silence ?? 'stopped_replying',
      status === 'cancelled' ? 'human_intervened' : status === 'finished_no_reply' ? 'sequence_finished' : null,
      live ? null : new Date(),
      status === 'replied' ? new Date() : null,
      status === 'replied' ? (o.repliedStep ?? 1) : null,
      o.current ?? true,
      status === 'paused' ? new Date() : null,
    ],
  );
}


const contactOf = async (conv: string): Promise<string> => (await admin.query('SELECT contact_id FROM conversations WHERE id = $1', [conv])).rows[0].contact_id as string;
interface CItem { id: string }
const contactIds = async (token: string, q: string): Promise<string[]> => {
  const r = await call('GET', `/contacts?limit=100${q}`, token);
  expect(r.status, await r.clone().text()).toBe(200);
  return ((await json<{ items: CItem[] }>(r)).items).map((x) => x.id).sort();
};

describe('Contactos: filtro «Seguimiento con IA»', () => {
  it('any = en curso o en pausa; un estado exacto; lo cerrado, lo que ya no es la cadena vigente y otra empresa no cuentan', async () => {
    const a = await mkConv();
    const p = await mkConv();
    const fin = await mkConv();
    const rep = await mkConv();
    const canc = await mkConv();
    const old = await mkConv();
    const closed = await mkConv({ status: 'closed' });
    const none = await mkConv();
    const other = await mkConv({ org: ORG_B, owner: null });
    await chain(a.id, { status: 'active' });
    await chain(p.id, { status: 'paused' });
    await chain(fin.id, { status: 'finished_no_reply', last: 3 });
    await chain(rep.id, { status: 'replied', repliedStep: 2 });
    await chain(canc.id, { status: 'cancelled' });
    await chain(old.id, { status: 'active', current: false });
    await chain(closed.id, { status: 'active' });
    await chain(other.id, { status: 'active', org: ORG_B });
    void none;
    const c = async (x: { id: string }): Promise<string> => contactOf(x.id);
    expect(await contactIds(T.alice, '&follow_up=any')).toEqual([await c(a), await c(p)].sort());
    expect(await contactIds(T.alice, '&follow_up=active')).toEqual([await c(a)]);
    expect(await contactIds(T.alice, '&follow_up=paused')).toEqual([await c(p)]);
    expect(await contactIds(T.alice, '&follow_up=finished_no_reply')).toEqual([await c(fin)]);
    expect(await contactIds(T.alice, '&follow_up=replied')).toEqual([await c(rep)]);
    expect(await contactIds(T.alice, '&follow_up=cancelled')).toEqual([await c(canc)]);
    // la empresa B solo ve lo suyo
    expect(await contactIds(T.bob, '&follow_up=any')).toEqual([await c(other)]);
  });

  it('un valor que no existe es 400, y el asesor solo encuentra lo suyo', async () => {
    const mine = await mkConv();
    const notMine = await mkConv();
    await chain(mine.id);
    await chain(notMine.id);
    await admin.query('UPDATE contacts SET owner_id = $1 WHERE id = $2', [IDS.carol, await contactOf(mine.id)]);
    await admin.query('UPDATE contacts SET owner_id = $1 WHERE id = $2', [IDS.eve, await contactOf(notMine.id)]);
    expect((await call('GET', '/contacts?follow_up=nunca', T.alice)).status).toBe(400);
    expect(await contactIds(T.carol, '&follow_up=any')).toEqual([await contactOf(mine.id)]);
    expect(await contactIds(T.alice, '&follow_up=any')).toHaveLength(2);
  });

  it('se combina con la fecha y viaja a las listas dinámicas y a la exportación', async () => {
    const a = await mkConv();
    await chain(a.id);
    const list = await call('POST', '/contact-lists', T.alice, { name: 'Con seguimiento', kind: 'dynamic', shared: true, filters: { follow_up: 'any' } });
    expect(list.status, await list.clone().text()).toBe(201);
    const listId = (await json<{ id: string }>(list)).id;
    expect(await contactIds(T.alice, `&list=${listId}`)).toEqual([await contactOf(a.id)]);
    const exp = await call('POST', '/contacts/export', T.alice, { scope: 'view', follow_up: 'any' });
    expect(exp.status, await exp.clone().text()).toBe(200);
    expect(await exp.text()).toContain('Cliente');
  });

  it('cada contacto trae su seguimiento para la columna, y una lista puede guardar las columnas «Seguimiento» y «Canal»', async () => {
    const rep = await mkConv();
    const none = await mkConv();
    const closed = await mkConv({ status: 'closed' });
    await chain(rep.id, { status: 'replied', repliedStep: 2, last: 2 });
    await chain(closed.id, { status: 'active' });
    const r = await call('GET', '/contacts?limit=100', T.alice);
    const byId = new Map((await json<{ items: Array<{ id: string; follow_up: unknown }> }>(r)).items.map((x) => [x.id, x.follow_up]));
    expect(byId.get(await contactOf(rep.id))).toEqual({ status: 'replied', step: 2, total: 3 });
    expect(byId.get(await contactOf(none.id))).toBeNull();
    expect(byId.get(await contactOf(closed.id))).toBeNull(); // una conversación cerrada no cuenta
    const list = await call('POST', '/contact-lists', T.alice, { name: 'Con columnas', kind: 'dynamic', shared: true, filters: {}, columns: ['name', 'follow_up', 'channel'] });
    expect(list.status, await list.clone().text()).toBe(201);
  });
});

interface Card { id: string; contact: { id: string; follow_up: { status: string; step: number; total: number } | null } }
async function opp(token: string, contactId: string): Promise<string> {
  const r = await call('POST', '/opportunities', token, { contact_id: contactId });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await json<{ id: string }>(r)).id;
}
const cards = async (token: string, q = ''): Promise<Card[]> => {
  const r = await call('GET', `/opportunities?limit=100${q}`, token);
  expect(r.status, await r.clone().text()).toBe(200);
  return (await json<{ items: Card[] }>(r)).items;
};

describe('Oportunidades: chip y filtro de seguimiento', () => {
  it('la tarjeta trae la cadena vigente del contacto (paso que sigue, total) y el filtro sigue a las mismas reglas que Contactos', async () => {
    const a = await mkConv();
    const p = await mkConv();
    const rep = await mkConv();
    const none = await mkConv();
    const closed = await mkConv({ status: 'closed' });
    await chain(a.id, { status: 'active', total: 3, last: 1 });
    await chain(p.id, { status: 'paused', total: 2, last: 0 });
    await chain(rep.id, { status: 'replied', repliedStep: 2 });
    await chain(closed.id, { status: 'active' });
    const oa = await opp(T.alice, await contactOf(a.id));
    const op = await opp(T.alice, await contactOf(p.id));
    const orp = await opp(T.alice, await contactOf(rep.id));
    const on = await opp(T.alice, await contactOf(none.id));
    const oc = await opp(T.alice, await contactOf(closed.id));
    const all = new Map((await cards(T.alice)).map((c) => [c.id, c.contact.follow_up]));
    expect(all.get(oa)).toEqual({ status: 'active', step: 2, total: 3 });
    expect(all.get(op)).toEqual({ status: 'paused', step: 1, total: 2 });
    expect(all.get(orp)).toEqual({ status: 'replied', step: 2, total: 3 });
    expect(all.get(on)).toBeNull();
    expect(all.get(oc)).toBeNull();
    expect((await cards(T.alice, '&follow_up=any')).map((c) => c.id).sort()).toEqual([oa, op].sort());
    expect((await cards(T.alice, '&follow_up=replied')).map((c) => c.id)).toEqual([orp]);
    expect((await call('GET', '/opportunities?follow_up=nunca', T.alice)).status).toBe(400);
  });

  it('la empresa B no ve ni filtra por las cadenas de A; un asesor solo ve las suyas', async () => {
    const a = await mkConv();
    const b = await mkConv({ org: ORG_B, owner: null });
    await chain(a.id);
    await chain(b.id, { org: ORG_B });
    const oa = await opp(T.alice, await contactOf(a.id));
    const ob = await opp(T.bob, await contactOf(b.id));
    expect((await cards(T.bob, '&follow_up=any')).map((c) => c.id)).toEqual([ob]);
    expect((await cards(T.alice, '&follow_up=any')).map((c) => c.id)).toEqual([oa]);
    // asesora sin la oportunidad: no la ve aunque filtre
    expect(await cards(T.carol, '&follow_up=any')).toEqual([]);
  });
});
