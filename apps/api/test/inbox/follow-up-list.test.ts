// ADR-87 · Fase 3 — la marca del seguimiento con IA en la lista del Inbox y sus filtros (follow_up, follow_up_step, follow_up_silence). Sin rutas nuevas: es el listado y el detalle de siempre.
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
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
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



interface Mark { status: string; step: number; total: number; next_send_at: string | null; silence_kind: string; replied_step: number | null; replied_at: string | null; recovered: boolean }
interface View { id: string; follow_up: Mark | null }
const list = async (token: string, q = '', tab = 'working'): Promise<{ items: View[]; counts: { working: number; pending: number; closed: number; unread: number } }> => {
  const r = await call('GET', `/conversations?tab=${tab}${q}`, token);
  expect(r.status, await r.clone().text()).toBe(200);
  return json(r);
};
const ids = (l: { items: View[] }): string[] => l.items.map((x) => x.id).sort();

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

describe('la marca del seguimiento en la lista y en el detalle', () => {
  it('cada conversación trae la cadena vigente (paso que sigue, total, próximo envío, silencio) y null si no tiene; una cadena que ya no es la vigente no cuenta', async () => {
    const withChain = await mkConv();
    const none = await mkConv();
    const old = await mkConv();
    await chain(withChain.id, { total: 3, last: 1, silence: 'never_replied' });
    await chain(old.id, { status: 'cancelled', current: false });
    const l = await list(T.alice);
    const m = l.items.find((x) => x.id === withChain.id)!.follow_up!;
    expect(m).toMatchObject({ status: 'active', step: 2, total: 3, silence_kind: 'never_replied', replied_step: null, replied_at: null, recovered: false });
    expect(Date.parse(m.next_send_at!)).toBeGreaterThan(Date.now());
    expect(l.items.find((x) => x.id === none.id)!.follow_up).toBeNull();
    expect(l.items.find((x) => x.id === old.id)!.follow_up).toBeNull();
    const d = await json<View>(await call('GET', `/conversations/${withChain.id}`, T.alice));
    expect(d.follow_up).toEqual(m);
  });

  it('el paso que dice la marca: el que sigue (en curso y en pausa), el que respondió y el último enviado al terminar sin respuesta; solo «en curso» trae próximo envío', async () => {
    const a = await mkConv();
    const b = await mkConv();
    const c = await mkConv();
    const d = await mkConv();
    await chain(a.id, { status: 'paused', total: 3, last: 2 });
    await chain(b.id, { status: 'replied', total: 3, last: 2, repliedStep: 2 });
    await chain(c.id, { status: 'finished_no_reply', total: 2, last: 2 });
    await chain(d.id, { status: 'active', total: 2, last: 2 }); // el último ya salió: el paso que sigue no pasa del total
    const l = await list(T.alice);
    const by = (id: string): Mark => l.items.find((x) => x.id === id)!.follow_up!;
    expect(by(a.id)).toMatchObject({ status: 'paused', step: 3, next_send_at: null });
    expect(by(b.id)).toMatchObject({ status: 'replied', step: 2, replied_step: 2 });
    expect(Date.parse(by(b.id).replied_at!)).toBeLessThanOrEqual(Date.now());
    expect(by(c.id)).toMatchObject({ status: 'finished_no_reply', step: 2 });
    expect(by(d.id)).toMatchObject({ status: 'active', step: 2 });
  });
});

describe('filtros del seguimiento', () => {
  async function world(): Promise<Record<'active' | 'paused' | 'replied' | 'ended' | 'cancelled' | 'plain' | 'never', string>> {
    const w = { active: await mkConv(), paused: await mkConv(), replied: await mkConv(), ended: await mkConv(), cancelled: await mkConv(), plain: await mkConv(), never: await mkConv() };
    await chain(w.active.id, { total: 3, last: 0 }); // paso 1
    await chain(w.paused.id, { status: 'paused', total: 3, last: 1 }); // paso 2
    await chain(w.replied.id, { status: 'replied', total: 3, last: 2, repliedStep: 2 }); // paso 2
    await chain(w.ended.id, { status: 'finished_no_reply', total: 3, last: 3 }); // paso 3
    await chain(w.cancelled.id, { status: 'cancelled', total: 3, last: 1 });
    await chain(w.never.id, { total: 3, last: 0, silence: 'never_replied' });
    return { active: w.active.id, paused: w.paused.id, replied: w.replied.id, ended: w.ended.id, cancelled: w.cancelled.id, plain: w.plain.id, never: w.never.id };
  }

  it('«follow_up=any» trae las que están en curso o en pausa; un estado en concreto trae ese', async () => {
    const w = await world();
    expect(ids(await list(T.alice, '&follow_up=any'))).toEqual([w.active, w.paused, w.never].sort());
    expect(ids(await list(T.alice, '&follow_up=active'))).toEqual([w.active, w.never].sort());
    expect(ids(await list(T.alice, '&follow_up=paused'))).toEqual([w.paused]);
    expect(ids(await list(T.alice, '&follow_up=replied'))).toEqual([w.replied]);
    expect(ids(await list(T.alice, '&follow_up=finished_no_reply'))).toEqual([w.ended]);
    expect(ids(await list(T.alice, '&follow_up=cancelled'))).toEqual([w.cancelled]);
    expect((await list(T.alice)).items).toHaveLength(7); // sin filtro, todas
  });

  it('por paso (el que dice la marca) y por tipo de silencio, solos o combinados', async () => {
    const w = await world();
    // una cancelada tras enviar el paso 1 también dice «1» (el último enviado): para ver solo lo vivo se combina con «follow_up=any»
    expect(ids(await list(T.alice, '&follow_up_step=1'))).toEqual([w.active, w.never, w.cancelled].sort());
    expect(ids(await list(T.alice, '&follow_up=any&follow_up_step=1'))).toEqual([w.active, w.never].sort());
    expect(ids(await list(T.alice, '&follow_up_step=2'))).toEqual([w.paused, w.replied].sort());
    expect(ids(await list(T.alice, '&follow_up_step=3'))).toEqual([w.ended]);
    expect(ids(await list(T.alice, '&follow_up=any&follow_up_step=2'))).toEqual([w.paused]);
    expect(ids(await list(T.alice, '&follow_up_silence=never_replied'))).toEqual([w.never]);
    expect(ids(await list(T.alice, '&follow_up=active&follow_up_silence=stopped_replying'))).toEqual([w.active]);
    expect(ids(await list(T.alice, '&follow_up=replied&follow_up_step=3'))).toEqual([]);
  });

  it('los conteos de las pestañas respetan el filtro (no hay pestaña nueva)', async () => {
    const w = await world();
    const l = await list(T.alice, '&follow_up=any');
    expect(l.counts.working).toBe(3);
    await admin.query(`UPDATE conversations SET status = 'closed', closed_at = now() WHERE id = $1`, [w.paused]);
    const after = await list(T.alice, '&follow_up=any');
    expect(after.counts).toMatchObject({ working: 2, closed: 1 });
    expect(ids(await list(T.alice, '&follow_up=any', 'closed'))).toEqual([w.paused]);
  });

  it('valores que no existen se rechazan con 400 y no se ignoran', async () => {
    for (const q of ['follow_up=todo', 'follow_up_step=0', 'follow_up_step=6', 'follow_up_step=x', 'follow_up_silence=nunca']) {
      const r = await call('GET', `/conversations?tab=working&${q}`, T.alice);
      expect(r.status, q).toBe(400);
    }
  });

  it('cada quien ve solo lo suyo: un asesor no encuentra por el filtro las conversaciones de otro', async () => {
    const mine = await mkConv({ owner: IDS.carol });
    const theirs = await mkConv({ owner: IDS.eve });
    await chain(mine.id);
    await chain(theirs.id);
    expect(ids(await list(T.carol, '&follow_up=any'))).toEqual([mine.id]);
    expect(ids(await list(T.eve, '&follow_up=any'))).toEqual([theirs.id]);
    expect(ids(await list(T.alice, '&follow_up=any'))).toEqual([mine.id, theirs.id].sort());
    // y el detalle de una conversación ajena no la deja ver (404 uniforme)
    expect((await call('GET', `/conversations/${theirs.id}`, T.carol)).status).toBe(404);
  });

  it('aislamiento A↔B: la otra empresa no ve las marcas ni las encuentra con los filtros', async () => {
    const a = await mkConv();
    const b = await mkConv({ org: ORG_B, owner: IDS.bob });
    await chain(a.id);
    await chain(b.id, { org: ORG_B });
    expect(ids(await list(T.alice, '&follow_up=any'))).toEqual([a.id]);
    expect(ids(await list(T.bob, '&follow_up=any'))).toEqual([b.id]);
    expect((await list(T.bob)).items.map((x) => x.id)).not.toContain(a.id);
    expect((await call('GET', `/conversations/${a.id}`, T.bob)).status).toBe(404);
  });
});

describe('volumen', () => {
  it('con 100 000 conversaciones y 12 500 seguimientos, el filtro «en curso o en pausa» usa el índice de la cadena y responde en menos de 2 s', async () => {
    const a = await agent();
    await admin.query(
      `INSERT INTO contacts(id, organization_id, name) SELECT gen_random_uuid(), $1, 'Bulk ' || g FROM generate_series(1, 100000) g`,
      [ORG_A],
    );
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, closed_at, peer_id)
       SELECT gen_random_uuid(), $1, c.id, $2, 'closed', $3, now(), now() - (row_number() OVER ())::int * interval '1 second', now(), 'bulk' || row_number() OVER ()
       FROM contacts c WHERE c.organization_id = $1 AND c.name LIKE 'Bulk %'`,
      [ORG_A, channelA, IDS.carol],
    );
    await admin.query(
      `INSERT INTO agent_follow_up_chains(id, organization_id, conversation_id, contact_id, agent_id, origin, status, total_steps, last_step_sent, next_send_at, silence_kind, chain_inbound_at, ended_at, replied_at, replied_step, is_current, paused_at)
       SELECT gen_random_uuid(), organization_id, id, contact_id, $2,
              'auto', CASE WHEN n % 5 = 0 THEN 'replied' WHEN n % 5 = 1 THEN 'paused' ELSE 'active' END, 3, 1,
              CASE WHEN n % 5 IN (0, 1) THEN NULL ELSE now() + interval '1 hour' END, 'stopped_replying', now() - interval '1 hour',
              CASE WHEN n % 5 = 0 THEN now() ELSE NULL END, CASE WHEN n % 5 = 0 THEN now() ELSE NULL END, CASE WHEN n % 5 = 0 THEN 1 ELSE NULL END, true,
              CASE WHEN n % 5 = 1 THEN now() ELSE NULL END
       FROM (SELECT c.*, row_number() OVER () AS n FROM conversations c WHERE c.organization_id = $1) c WHERE n <= 12500`,
      [ORG_A, a],
    );
    // Sin estadísticas recientes de TODAS las tablas del listado, el planificador de la CI elige mal el orden de las uniones y la consulta real pasa de 30 s (autovacuum aún no corrió)
    await admin.query('ANALYZE contacts');
    await admin.query('ANALYZE conversations');
    await admin.query('ANALYZE agent_follow_up_chains');
    const plan = (
      await admin.query(
        `EXPLAIN (ANALYZE, FORMAT TEXT) SELECT c.id FROM conversations c WHERE c.organization_id = $1 AND c.status = 'closed' AND EXISTS (SELECT 1 FROM agent_follow_up_chains f WHERE f.organization_id = c.organization_id AND f.conversation_id = c.id AND f.is_current AND f.status IN ('active', 'paused')) ORDER BY coalesce(c.last_message_at, c.created_at) DESC, c.id DESC LIMIT 31`,
        [ORG_A],
      )
    ).rows.map((r) => r['QUERY PLAN'] as string).join('\n');
    expect(plan).toContain('agent_follow_up_chains');
    const ms = Number(/Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? '1e9');
    expect(ms, `${ms} ms\n${plan}`).toBeLessThan(2000);
    const t0 = Date.now();
    const l = await list(T.alice, '&follow_up=any&limit=30', 'closed');
    expect(l.items).toHaveLength(30);
    expect(Date.now() - t0, 'listado').toBeLessThan(4000);
  }, 240_000);
});
