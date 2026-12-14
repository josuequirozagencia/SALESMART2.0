// ADR-87 · Fase 6 — «Seguimientos del periodo» en Analítica: GET /v1/follow-ups/summary.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AnalyticsModule } from '../../src/modules/analytics';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { FollowUpsModule } from '../../src/modules/follow-ups';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, FollowUpsModule, AnalyticsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE conversation_favorites, messages, conversations, webhook_events, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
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



interface Summary {
  period: { from: string; to: string };
  scope: 'all' | 'own';
  chains: { started: number; auto: number; manual: number; active: number; paused: number; replied: number; finished_no_reply: number; cancelled: number; recovered: number };
  reply_rate: number;
  steps: Array<{ step: number; sent: number; replied_here: number }>;
  by_agent: Array<{ agent: string; started: number; replied: number; finished_no_reply: number; steps_sent: number }>;
}
const summary = async (token: string, q = ''): Promise<Summary> => {
  const r = await call('GET', `/follow-ups/summary${q}`, token);
  expect(r.status, await r.clone().text()).toBe(200);
  return json<Summary>(r);
};
/** Un paso enviado ya procesado (sin pasar por el motor). */
async function sentStep(conv: string, chainId: string, step: number, org = ORG_A): Promise<void> {
  await admin.query(
    `INSERT INTO agent_follow_up_runs(id, organization_id, agent_id, conversation_id, chain_inbound_at, anchor_at, chain_id, step_position, due_at, status, processed_at)
     VALUES (gen_random_uuid(), $1, $2, $3, now() - interval '3 hours', now() - interval '3 hours', $4, $5, now() - interval '1 hour', 'sent', now() - interval '1 hour')`,
    [org, await agent(org), conv, chainId, step],
  );
}
const chainIdOf = async (conv: string): Promise<string> => (await admin.query('SELECT id FROM agent_follow_up_chains WHERE conversation_id = $1 AND is_current', [conv])).rows[0].id as string;

describe('Analítica: seguimientos del periodo', () => {
  it('cuenta cadenas por estado, tasa de respuesta, pasos enviados y por agente; otra empresa no entra', async () => {
    const a = await mkConv();
    const b = await mkConv();
    const c = await mkConv();
    const d = await mkConv();
    const other = await mkConv({ org: ORG_B, owner: null });
    await chain(a.id, { status: 'replied', repliedStep: 1, total: 3, last: 1 });
    await chain(b.id, { status: 'finished_no_reply', total: 2, last: 2 });
    await chain(c.id, { status: 'active', total: 3, last: 1 });
    await chain(d.id, { status: 'cancelled' });
    await chain(other.id, { status: 'replied', org: ORG_B });
    await sentStep(a.id, await chainIdOf(a.id), 1);
    await sentStep(b.id, await chainIdOf(b.id), 1);
    await sentStep(b.id, await chainIdOf(b.id), 2);
    await sentStep(c.id, await chainIdOf(c.id), 1);
    const s = await summary(T.alice);
    expect(s.scope).toBe('all');
    expect(s.chains).toMatchObject({ started: 4, replied: 1, finished_no_reply: 1, active: 1, cancelled: 1, paused: 0, auto: 4, manual: 0 });
    expect(s.reply_rate).toBe(25);
    expect(s.steps).toEqual([{ step: 1, sent: 3, replied_here: 1 }, { step: 2, sent: 1, replied_here: 0 }]);
    expect(s.by_agent).toEqual([{ agent_id: expect.any(String), agent: 'Sofía', started: 4, replied: 1, finished_no_reply: 1, steps_sent: 4 }]);
    const other_ = await summary(T.bob);
    expect(other_.chains.started).toBe(1);
    expect(other_.chains.replied).toBe(1);
  });

  it('el asesor ve solo las conversaciones que atiende y el periodo se respeta', async () => {
    const mine = await mkConv({ owner: IDS.carol });
    const notMine = await mkConv({ owner: IDS.eve });
    await chain(mine.id, { status: 'replied', repliedStep: 1 });
    await chain(notMine.id, { status: 'replied', repliedStep: 1 });
    const s = await summary(T.carol);
    expect(s.scope).toBe('own');
    expect(s.chains.started).toBe(1);
    expect((await summary(T.alice)).chains.started).toBe(2);
    // un periodo en el pasado no ve nada
    const old = await summary(T.alice, `?from=${encodeURIComponent('2020-01-01T00:00:00Z')}&to=${encodeURIComponent('2020-02-01T00:00:00Z')}`);
    expect(old.chains.started).toBe(0);
    expect(old.reply_rate).toBe(0);
    expect(old.steps).toEqual([]);
  });

  it('el CSV «Seguimientos» trae una fila por cadena con su estado, respeta el alcance, queda registrado y otra empresa no entra', async () => {
    const mine = await mkConv({ owner: IDS.carol });
    const notMine = await mkConv({ owner: IDS.eve });
    const other = await mkConv({ org: ORG_B, owner: null });
    await chain(mine.id, { status: 'replied', repliedStep: 2, total: 3, last: 2 });
    await chain(notMine.id, { status: 'finished_no_reply', total: 2, last: 2 });
    await chain(other.id, { status: 'active', org: ORG_B });
    const lines = async (token: string): Promise<string[]> => {
      const r = await call('POST', '/analytics/export', token, { report: 'follow_ups' });
      expect(r.status, await r.clone().text()).toBe(200);
      return (await r.text()).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    };
    const all = await lines(T.alice);
    expect(all[0]).toContain('Empezó');
    expect(all[0]).toContain('Responsable');
    expect(all).toHaveLength(3); // encabezado + las dos de la empresa A
    expect(all.join('\n')).toContain('Terminó sin respuesta');
    expect(all.join('\n')).toContain('Respondió');
    expect(all.join('\n')).toContain('Carolina Vera');
    const own = await lines(T.carol);
    expect(own).toHaveLength(2);
    expect(own[1]).toContain('Respondió');
    expect(await lines(T.bob)).toHaveLength(2);
    expect((await admin.query(`SELECT scope, row_count FROM analytics_exports WHERE organization_id = $1 AND report = 'follow_ups' ORDER BY created_at`, [ORG_A])).rows).toEqual([{ scope: 'all', row_count: 2 }, { scope: 'own', row_count: 1 }]);
    expect((await call('POST', '/analytics/export', undefined, { report: 'follow_ups' })).status).toBe(401);
  });

  it('un periodo mal formado o demasiado largo es 400', async () => {
    expect((await call('GET', '/follow-ups/summary?from=ayer', T.alice)).status).toBe(400);
    expect((await call('GET', `/follow-ups/summary?from=${encodeURIComponent('2010-01-01T00:00:00Z')}&to=${encodeURIComponent('2020-01-01T00:00:00Z')}`, T.alice)).status).toBe(400);
    expect((await call('GET', '/follow-ups/summary')).status).toBe(401);
  });
});
