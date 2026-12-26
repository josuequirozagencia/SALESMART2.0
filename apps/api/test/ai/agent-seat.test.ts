// ADR-101 — El agente de IA como un asesor más: integra un departamento, recibe leads por turnos, contesta solo los suyos y se los pasa a una persona. Rutas que usa:
//   PUT /v1/queues/:id/members
//   POST /v1/queues/:id/distribute
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AnalyticsModule } from '../../src/modules/analytics';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { QueuesModule } from '../../src/modules/queues';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, QueuesModule, ContactsModule, InboxModule, AnalyticsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  dan: 'd0000000-0000-4000-8000-0000000000d4', // asesor de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const HORARIOS = 'Nuestro horario de atención es de lunes a viernes de 9 a 18 horas. Los sábados atendemos hasta el mediodía.';
const MIN = 60_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let ai: FakeAiProvider;
let T: Record<'alice' | 'carol' | 'bob', string>;
let channelA = '';
let channelB = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE response_timers, sla_policies, queue_distribution_state, queue_members, queues, sales, opportunities, pipeline_stages, pipelines, tasks, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query(`UPDATE ai_pricing SET usd_per_credit = 0.01, global_margin_pct = 100`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.02, usd_per_1m_output = 0 WHERE model = 'text-embedding-3-small'`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`);
  await admin.query(`UPDATE trial_config SET welcome_credits = 1000`);
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.dan, 'dan@a.test', 'Daniel Paz']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.dan, ORG_A, 'advisor']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
  channelA = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
  channelB = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas B') RETURNING id`, [ORG_B])).rows[0].id as string;
}

type Row = Record<string, unknown>;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);
const runtime = () => app.get(AgentRuntimeService);
/** Una pasada de la tarea para la empresa. */
// Igual que la tarea periódica real (agent-runtime.job.ts): SIN persona en el contexto. Con una persona (userId) un fallo de producción quedaba escondido: el agente no podía leer al contacto («No tienes permiso»).
const tick = (at: Date = new Date(), org = ORG_A) => TenantContext.run({ organizationId: org }, () => runtime().runDue(at));

/** Un agente activo atendiendo la conexión de la empresa A (con la biblioteca de horarios si se pide). */
async function liveAgent(opts: { docs?: boolean; patch?: Record<string, unknown>; token?: string; channel?: string } = {}): Promise<string> {
  const token = opts.token ?? T.alice;
  const id = ((await (await call('POST', '/agents', token, { name: 'Sofía' })).json()) as { id: string }).id;
  expect((await call('PATCH', `/agents/${id}`, token, { personality: 'Cálida y cercana.', objective: 'Ayudar con horarios', active: true, ...opts.patch })).status).toBe(200);
  if (opts.docs) {
    const r = await fetch(`${base}/knowledge/documents`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('horarios.txt'), authorization: `Bearer ${token}` }, body: Buffer.from(HORARIOS) });
    expect(r.status).toBe(201);
    const docId = ((await r.json()) as { id: string }).id;
    await inOrg(token === T.bob ? ORG_B : ORG_A, () => app.get(KnowledgeProcessorService).runDue(new Date(Date.now() + 1000)));
    expect((await call('PUT', `/agents/${id}/documents`, token, { document_ids: [docId] })).status).toBe(200);
  }
  expect((await call('PUT', `/agents/${id}/channels`, token, { channel_ids: [opts.channel ?? channelA] })).status).toBe(200);
  return id;
}

let seq = 0;
interface Mk { org?: string; status?: string; owner?: string | null }
async function mkConv(o: Mk = {}): Promise<{ id: string; contact: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const channel = org === ORG_B ? channelB : channelA;
  const status = o.status ?? 'unassigned';
  const owner = status === 'unassigned' ? null : (o.owner ?? IDS.carol);
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, `+59398700${String(seq).padStart(4, '0')}`]);
  const id = (
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id, closed_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), now(), 0, $7, $8) RETURNING id`,
      [org, contact, channel, status, owner, owner ? new Date() : null, `5939870${String(seq).padStart(4, '0')}`, status === 'closed' ? new Date() : null],
    )
  ).rows[0].id as string;
  return { id, contact };
}
let extSeq = 0;
/** Un mensaje del cliente (por omisión, de texto y de ahora). */
async function inbound(conv: string, text: string | null, over: { kind?: string; at?: Date; org?: string } = {}): Promise<void> {
  extSeq += 1;
  const org = over.org ?? ORG_A;
  await admin.query(
    `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', $5, $6, 'received', $7)`,
    [org, conv, org === ORG_B ? channelB : channelA, `wamid.RT${extSeq}`, over.kind ?? 'text', text, over.at ?? new Date()],
  );
}
async function humanReply(conv: string, text = 'Hola, yo te atiendo'): Promise<void> {
  await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at, attempts, next_attempt_at) VALUES (gen_random_uuid(), $1, $2, $3, 'out', 'human', 'text', $4, 'queued', now(), 0, now())`, [ORG_A, conv, channelA, text]);
}
const messagesOf = async (conv: string) => (await admin.query(`SELECT * FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows as Row[];
const aiMessages = async (conv: string) => (await messagesOf(conv)).filter((m) => m['sender_type'] === 'ai');
const notes = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));
const state = async (conv: string) => ((await admin.query(`SELECT * FROM ai_conversation_state WHERE conversation_id = $1`, [conv])).rows[0] ?? null) as Row | null;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AI_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  ai = app.get<FakeAiProvider>(AI_PROVIDER);
});
afterAll(async () => { await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`); await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  app.get(OrgDirectoryService).invalidate();
  app.get(AiPricingService).invalidate();
  app.get(AiModelPricesService).invalidate();
  ai.calls.length = 0;
  ai.keysSeen.length = 0;
  ai.clearFailures();
  ai.requiresCredentials = false;
  ai.tokensPerInput = null;
  ai.chatReply = () => 'Con gusto te ayudo';
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
});


const ownerOf = async (conv: string) => (await admin.query(`SELECT owner_id, status, queue_id FROM conversations WHERE id = $1`, [conv])).rows[0] as { owner_id: string | null; status: string; queue_id: string | null };
const contactOwner = async (contact: string) => (await admin.query(`SELECT owner_id FROM contacts WHERE id = $1`, [contact])).rows[0].owner_id as string | null;
const timers = async (conv: string) => (await admin.query(`SELECT 1 FROM response_timers WHERE conversation_id = $1`, [conv])).rowCount;

/** Un departamento con reparto por partes iguales, la conexión de A apuntando a él y las personas y agentes indicados como integrantes. */
async function department(members: string[]): Promise<string> {
  const q = await call('POST', '/queues', T.alice, { name: 'Ventas' });
  expect(q.status).toBe(201);
  const id = ((await q.json()) as { id: string }).id;
  expect((await call('PATCH', `/queues/${id}`, T.alice, { distribution_on: true, mode: 'equal' })).status).toBe(200);
  const r = await call('PUT', `/queues/${id}/members`, T.alice, { members: members.map((user_id) => ({ user_id, active: true, weight: 1 })) });
  expect(r.status).toBe(200);
  await admin.query(`UPDATE channel_accounts SET queue_id = $1 WHERE id = $2`, [id, channelA]);
  return id;
}
/** Una conversación sin asignar de un cliente que acaba de escribir. */
async function lead(text = '¿Qué precios tienen?', at?: Date): Promise<{ id: string; contact: string }> {
  const c = await mkConv();
  await inbound(c.id, text, at ? { at } : {});
  await admin.query(`UPDATE conversations SET last_inbound_at = $2 WHERE id = $1`, [c.id, at ?? new Date()]);
  return c;
}
const distribute = async (queue: string) => {
  const r = await call('POST', `/queues/${queue}/distribute`, T.alice);
  expect(r.status).toBe(200);
  return (await r.json()) as { assigned: number; remaining: number };
};
interface Member { user_id: string; name: string; is_agent: boolean; agent_problem: string | null; active: boolean }
const membersOf = async (queue: string) => (((await (await call('GET', '/queues', T.alice)).json()) as { items: Array<{ id: string; members: Member[] }> }).items.find((q) => q.id === queue)!.members);

describe('el agente como integrante del departamento', () => {
  it('aparece en la lista como agente, dice por qué no recibiría leads y se puede poner; su «usuario» no puede entrar ni es parte del equipo', async () => {
    const agent = await liveAgent();
    const queue = await department([IDS.carol, agent]);
    expect((await membersOf(queue)).find((m) => m.user_id === agent)).toMatchObject({ name: 'Sofía', is_agent: true, agent_problem: null, active: true });
    expect((await membersOf(queue)).find((m) => m.user_id === IDS.carol)).toMatchObject({ is_agent: false, agent_problem: null });
    const u = (await admin.query(`SELECT status, email, agent_organization_id FROM users WHERE id = $1`, [agent])).rows[0];
    expect(u).toMatchObject({ status: 'disabled', agent_organization_id: ORG_A });
    expect(u.email).toBe(`agent-${agent}@agents.invalid`);
    expect((await admin.query(`SELECT 1 FROM organization_members WHERE user_id = $1`, [agent])).rowCount).toBe(0);
    // apagado o sin la conexión, lo dice
    expect((await call('PUT', `/agents/${agent}/channels`, T.alice, { channel_ids: [] })).status).toBe(200);
    expect((await membersOf(queue)).find((m) => m.user_id === agent)).toMatchObject({ agent_problem: 'no_connection' });
    expect((await call('PATCH', `/agents/${agent}`, T.alice, { active: false })).status).toBe(200);
    expect((await membersOf(queue)).find((m) => m.user_id === agent)).toMatchObject({ agent_problem: 'inactive' });
  });

  it('la ficha del contacto y la oportunidad se pueden guardar reenviando al agente como responsable, pero no asignarlo a mano', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const l = await lead();
    await distribute(queue);
    const keep = await call('PATCH', `/contacts/${l.contact}`, T.alice, { name: 'Cliente Renombrado', owner_id: agent });
    expect(keep.status).toBe(200);
    expect(await contactOwner(l.contact)).toBe(agent);
    const other = await mkConv();
    expect((await call('PATCH', `/contacts/${other.contact}`, T.alice, { owner_id: agent })).status).toBe(400);
  });

  it('A↔B: el agente de otra empresa no se puede poner en un departamento', async () => {
    const ofB = await liveAgent({ token: T.bob, channel: channelB });
    await call('GET', '/queues', T.bob); // crea su usuario
    const queue = await department([IDS.carol]);
    const r = await call('PUT', `/queues/${queue}/members`, T.alice, { members: [{ user_id: ofB, active: true, weight: 1 }] });
    expect(r.status).toBe(400);
    expect((await membersOf(queue)).some((m) => m.user_id === ofB)).toBe(false);
  });
});

describe('reparto y atención', () => {
  it('reparte por turnos entre las personas y el agente; el agente contesta solo lo suyo y sin cronómetro de respuesta', async () => {
    const agent = await liveAgent();
    const queue = await department([IDS.carol, IDS.dan, agent]);
    const leads = [await lead(), await lead(), await lead(), await lead(), await lead(), await lead()];
    expect(await distribute(queue)).toEqual({ assigned: 6, remaining: 0 });
    const owners = await Promise.all(leads.map((l) => ownerOf(l.id)));
    for (const who of [IDS.carol, IDS.dan, agent]) expect(owners.filter((o) => o.owner_id === who), who).toHaveLength(2);
    for (const [i, o] of owners.entries()) {
      expect(o.status).toBe(o.owner_id === agent ? 'working' : 'pending');
      expect(await contactOwner(leads[i]!.contact)).toBe(o.owner_id);
      expect((await timers(leads[i]!.id)) === 0).toBe(o.owner_id === agent);
    }
    for (let i = 0; i < 4; i += 1) await tick(new Date(Date.now() + i * 1000));
    for (const [i, o] of owners.entries()) expect((await aiMessages(leads[i]!.id)).length, `lead ${i}`).toBe(o.owner_id === agent ? 1 : 0);
  });

  it('cuando el cliente pide una persona, el chat y el lead pasan a un asesor y cuentan en su turno', async () => {
    const agent = await liveAgent();
    const queue = await department([agent, IDS.carol]);
    await admin.query(`UPDATE queue_members SET created_at = '2026-01-01' WHERE user_id = $1`, [agent]);
    const l = await lead('Quiero hablar con una persona');
    const pipeline = (await admin.query(`INSERT INTO pipelines(id, organization_id, name, position) VALUES (gen_random_uuid(), $1, 'Ventas', 1) RETURNING id`, [ORG_A])).rows[0].id as string;
    const stage = (await admin.query(`INSERT INTO pipeline_stages(id, organization_id, pipeline_id, name, position, kind) VALUES (gen_random_uuid(), $1, $2, 'Nuevo', 1, 'open') RETURNING id`, [ORG_A, pipeline])).rows[0].id as string;
    const opp = (await admin.query(`INSERT INTO opportunities(id, organization_id, pipeline_id, stage_id, contact_id, owner_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`, [ORG_A, pipeline, stage, l.contact, agent])).rows[0].id as string;
    await distribute(queue);
    // si el reparto se lo dio a la persona, repetimos con otro cliente para que le toque a la IA
    let target = l;
    if ((await ownerOf(l.id)).owner_id !== agent) {
      target = await lead('Quiero hablar con una persona');
      await distribute(queue);
    }
    expect((await ownerOf(target.id)).owner_id).toBe(agent);
    await tick();
    expect(await state(target.id)).toMatchObject({ status: 'handed_off', reason: 'requested' });
    await tick(new Date(Date.now() + 5000));
    const after = await ownerOf(target.id);
    expect(after.owner_id).toBe(IDS.carol);
    expect(after.status).toBe('pending');
    expect(await contactOwner(target.contact)).toBe(IDS.carol);
    expect((await notes(target.id)).join(' ')).toContain('pasó del agente Sofía a Carolina Vera');
    if (target === l) expect((await admin.query(`SELECT owner_id FROM opportunities WHERE id = $1`, [opp])).rows[0].owner_id).toBe(IDS.carol);
    expect(await timers(target.id)).toBeGreaterThan(0);
  });

  it('si una persona escribe en un chat de la IA (haya contestado el agente o no), se queda con él; y «Tomar control» también', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const first = await lead();
    const second = await lead();
    const third = await lead();
    await distribute(queue);
    for (const c of [first, second, third]) expect((await ownerOf(c.id)).owner_id).toBe(agent);
    await tick(); // contesta el primero (una conversación por pasada)
    const written = (await aiMessages(first.id)).length > 0 ? [first, second] : [second, first];
    for (const c of written) await humanReply(c.id);
    await admin.query(`UPDATE messages SET created_by = $1, sent_at = now() + interval '1 second' WHERE sender_type = 'human'`, [IDS.carol]);
    await tick(new Date(Date.now() + 5000));
    for (const c of written) {
      expect((await ownerOf(c.id)).owner_id).toBe(IDS.carol);
      expect((await ownerOf(c.id)).status).toBe('working');
      expect(await contactOwner(c.contact)).toBe(IDS.carol);
    }
    const r = await call('POST', `/conversations/${third.id}/ai/pause`, T.alice);
    expect(r.status).toBe(200);
    expect((await ownerOf(third.id)).owner_id).toBe(IDS.alice);
    expect(await contactOwner(third.contact)).toBe(IDS.alice);
  });

  it('un chat de la IA transferido a una persona es suyo desde ya: el agente no contesta y queda en pausa', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const l = await lead();
    await distribute(queue);
    await tick();
    expect(await aiMessages(l.id)).toHaveLength(1);
    await admin.query(`UPDATE conversations SET owner_id = $2, status = 'pending', assigned_at = now() + interval '1 second' WHERE id = $1`, [l.id, IDS.dan]);
    await inbound(l.id, '¿Sigue ahí?', { at: new Date(Date.now() + 2000) });
    await tick(new Date(Date.now() + 5000));
    expect(await aiMessages(l.id)).toHaveLength(1);
    expect(await state(l.id)).toMatchObject({ status: 'paused', reason: 'human_took' });
    expect((await ownerOf(l.id)).owner_id).toBe(IDS.dan);
  });

  it('con el agente apagado sus chats pasan a las personas; sin nadie quedan sin asignar y sin dueño', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const l = await lead();
    await distribute(queue);
    expect((await ownerOf(l.id)).owner_id).toBe(agent);
    expect((await call('PATCH', `/agents/${agent}`, T.alice, { active: false })).status).toBe(200);
    await tick(new Date(Date.now() + 5000));
    expect(await ownerOf(l.id)).toMatchObject({ owner_id: null, status: 'unassigned' });
    expect(await contactOwner(l.contact)).toBeNull();
  });

  it('no recibe leads sin la conexión, sin créditos o con un mensaje antiguo: esos van a las personas', async () => {
    const agent = await liveAgent();
    const queue = await department([agent, IDS.carol]);
    const old = [await lead('Hola', new Date(Date.now() - 2 * 60 * MIN)), await lead('Hola', new Date(Date.now() - 2 * 60 * MIN))];
    await distribute(queue);
    for (const c of old) expect((await ownerOf(c.id)).owner_id).toBe(IDS.carol);
    await admin.query(`INSERT INTO ai_wallets(id, organization_id, balance_cache) VALUES (gen_random_uuid(), $1, 0) ON CONFLICT (organization_id) DO UPDATE SET balance_cache = 0`, [ORG_A]);
    const broke = [await lead(), await lead()];
    await distribute(queue);
    for (const c of broke) expect((await ownerOf(c.id)).owner_id).toBe(IDS.carol);
    await admin.query(`UPDATE ai_wallets SET balance_cache = 500 WHERE organization_id = $1`, [ORG_A]);
    expect((await call('PUT', `/agents/${agent}/channels`, T.alice, { channel_ids: [] })).status).toBe(200);
    const unlinked = [await lead(), await lead()];
    await distribute(queue);
    for (const c of unlinked) expect((await ownerOf(c.id)).owner_id).toBe(IDS.carol);
  });

  it('en un departamento sin agentes de IA todo sigue como antes: el agente de la conexión contesta lo pendiente de cada persona', async () => {
    await liveAgent();
    const queue = await department([IDS.carol]);
    const l = await lead();
    await distribute(queue);
    expect(await ownerOf(l.id)).toMatchObject({ owner_id: IDS.carol, status: 'pending' });
    await tick();
    expect(await aiMessages(l.id)).toHaveLength(1);
  });
});

interface Person { id: string; name: string; role: string; is_agent?: boolean; problem?: string | null; open_count: number }
interface Row2 { id: string; status: string; owner: { id: string; name: string; is_agent?: boolean } | null }
const options = async (conv: string, token = T.alice) => (await (await call('GET', `/conversations/${conv}/transfer-options`, token)).json()) as { items: Person[] };
const transfer = (conv: string, to: string, token = T.alice) => call('POST', `/conversations/${conv}/transfer`, token, { to_user_id: to });
const listed = async (query: string, token = T.alice) => ((await (await call('GET', `/conversations?${query}`, token)).json()) as { items: Row2[] }).items;

describe('el Inbox y el agente de IA', () => {
  it('marca los chats del agente, los filtra y lo ofrece como responsable; otra empresa no ve nada', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const mine = await lead();
    await distribute(queue);
    const person = await mkConv({ status: 'working', owner: IDS.carol });

    const all = await listed('tab=working');
    expect(all.find((c) => c.id === mine.id)?.owner).toEqual({ id: agent, name: 'Sofía (IA)', is_agent: true });
    expect(all.find((c) => c.id === person.id)?.owner).toEqual({ id: IDS.carol, name: 'Carolina Vera' });
    expect((await listed('tab=working&agent=1')).map((c) => c.id)).toEqual([mine.id]);
    expect((await listed(`tab=working&owner=${agent}`)).map((c) => c.id)).toEqual([mine.id]);
    const o = (await (await call('GET', '/conversations/options', T.alice)).json()) as { agents: Array<{ id: string; name: string }>; owners: Array<{ id: string }> };
    expect(o.agents).toEqual([{ id: agent, name: 'Sofía (IA)' }]);
    expect(o.owners.some((x) => x.id === agent)).toBe(false);
    // un asesor no ve los chats del agente ni la lista de agentes
    expect(await listed('tab=working&agent=1', T.carol)).toEqual([]);
    expect(((await (await call('GET', '/conversations/options', T.carol)).json()) as { agents: unknown[] }).agents).toEqual([]);
    // otra empresa
    expect(await listed('tab=working&agent=1', T.bob)).toEqual([]);
    expect(((await (await call('GET', '/conversations/options', T.bob)).json()) as { agents: unknown[] }).agents).toEqual([]);
  });

  it('transferir un chat al agente: queda a cargo sin aceptar, se mueve el lead, sin cronómetro, y contesta lo que el cliente dejó sin respuesta', async () => {
    const agent = await liveAgent();
    await department([IDS.carol, agent]);
    const c = await mkConv({ status: 'pending', owner: IDS.carol });
    const queueId = (await admin.query(`SELECT queue_id FROM channel_accounts WHERE id = $1`, [channelA])).rows[0].queue_id as string;
    await admin.query(`UPDATE conversations SET queue_id = $2 WHERE id = $1`, [c.id, queueId]);
    await inbound(c.id, '¿Tienen turno mañana?');
    await admin.query(`INSERT INTO response_timers(id, organization_id, conversation_id, kind, owner_id, started_at, due_at) VALUES (gen_random_uuid(), $1, $2, 'first', $3, now(), now() + interval '1 hour')`, [ORG_A, c.id, IDS.carol]);

    expect((await options(c.id, T.carol)).items.find((p) => p.id === agent)).toMatchObject({ name: 'Sofía (IA)', role: 'ai_agent', is_agent: true, problem: null });
    const r = await transfer(c.id, agent, T.carol);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: 'working', owner: { id: agent, name: 'Sofía (IA)' }, still_visible: false });
    expect(await ownerOf(c.id)).toMatchObject({ owner_id: agent, status: 'working' });
    expect(await contactOwner(c.contact)).toBe(agent);
    expect((await admin.query(`SELECT 1 FROM response_timers WHERE conversation_id = $1 AND stopped_at IS NULL`, [c.id])).rowCount).toBe(0);
    expect(await state(c.id)).toMatchObject({ status: 'active', agent_id: agent });
    expect(await notes(c.id)).toContain('Carolina Vera transfirió la conversación a Sofía (IA).');

    await tick(new Date(Date.now() + 2_000));
    expect((await aiMessages(c.id)).map((m) => m['body'])).toEqual(['Con gusto te ayudo']);
    expect(await ownerOf(c.id)).toMatchObject({ owner_id: agent });
  });

  it('transferir un chat del agente a una persona lo apaga ahí, aunque antes lo hubieran reanudado', async () => {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const l = await lead();
    await distribute(queue);
    await tick();
    expect((await call('POST', `/conversations/${l.id}/ai/resume`, T.alice)).status).toBe(200);

    const r = await transfer(l.id, IDS.dan);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: 'pending', owner: { id: IDS.dan } });
    expect(await contactOwner(l.contact)).toBe(IDS.dan);
    expect(await state(l.id)).toMatchObject({ status: 'paused', reason: 'human_took' });
    expect(await notes(l.id)).toContain('Alicia Torres transfirió la conversación de Sofía (IA) a Daniel Paz.');
    const before = (await aiMessages(l.id)).length;
    await inbound(l.id, '¿Sigue ahí?');
    await tick(new Date(Date.now() + 2_000));
    expect((await aiMessages(l.id)).length).toBe(before);
    expect(await ownerOf(l.id)).toMatchObject({ owner_id: IDS.dan, status: 'pending' });
  });

  it('no deja transferir a un agente que no puede atender ni compartir con él; A↔B', async () => {
    const agent = await liveAgent();
    const queue = await department([IDS.carol]);
    const c = await mkConv({ status: 'working', owner: IDS.carol });
    await admin.query(`UPDATE conversations SET queue_id = $2 WHERE id = $1`, [c.id, queue]);
    expect((await options(c.id)).items.find((p) => p.id === agent)).toMatchObject({ problem: 'not_member' });
    const r = await transfer(c.id, agent);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: 'TRANSFER_TARGET_NOT_ALLOWED', message: 'El agente no está en el departamento de esta conversación: no puede recibir esta conversación' });
    expect((await call('POST', `/conversations/${c.id}/share`, T.alice, { user_id: agent, permission: 'reply' })).status).toBe(400);

    const ofB = await liveAgent({ token: T.bob, channel: channelB });
    expect((await options(c.id)).items.some((p) => p.id === ofB)).toBe(false);
    expect((await transfer(c.id, ofB)).status).toBe(400);
    expect((await transfer(c.id, agent, T.bob)).status).toBe(404);
    expect(await ownerOf(c.id)).toMatchObject({ owner_id: IDS.carol, status: 'working' });
  });
});

describe('el reporte por asesor y el agente de IA', () => {
  interface Advisors { columns: Array<{ key: string; label: string }>; rows: Array<Record<string, unknown> & { advisor: { id: string; name: string } }>; totals: Row; note?: string }
  const advisors = async (token: string): Promise<Advisors> => {
    const r = await call('GET', '/analytics/reports/advisors', token);
    expect(r.status).toBe(200);
    return (await r.json()) as Advisors;
  };

  /** El agente atiende tres clientes: a uno le toma el chat una persona, otro pide una persona (no hay quien lo reciba) y el tercero se queda con él, con cita y venta. */
  async function work(): Promise<{ agent: string }> {
    const agent = await liveAgent();
    const queue = await department([agent]);
    const taken = await lead();
    const kept = await lead();
    const asked = await lead('Quiero hablar con una persona');
    await distribute(queue);
    for (let i = 0; i < 4; i += 1) await tick(new Date(Date.now() + i * 1000));
    expect(await state(asked.id)).toMatchObject({ status: 'handed_off' });
    await humanReply(taken.id);
    await admin.query(`UPDATE messages SET created_by = $1, sent_at = now() + interval '1 second' WHERE sender_type = 'human'`, [IDS.carol]);
    await tick(new Date(Date.now() + 10_000));
    expect((await ownerOf(taken.id)).owner_id).toBe(IDS.carol);

    // las pasadas de la prueba usan horas futuras: la respuesta de la IA queda como enviada antes de la venta
    await admin.query(`UPDATE messages SET sent_at = LEAST(sent_at, now()) WHERE sender_type = 'ai'`);
    const appointment = (await admin.query(`INSERT INTO appointments(organization_id, id, contact_id, starts_at, kind, status, idempotency_key, created_via) VALUES ($1, gen_random_uuid(), $2, now() - interval '1 minute', 'Visita', 'scheduled', 'ai:cita-del-agente', 'ai') RETURNING id`, [ORG_A, kept.contact])).rows[0].id as string;
    await admin.query(`INSERT INTO ai_tool_calls(organization_id, id, conversation_id, agent_id, contact_id, tool, outcome, entity_id) VALUES ($1, gen_random_uuid(), $2, $3, $4, 'book_appointment', 'done', $5)`, [ORG_A, kept.id, agent, kept.contact, appointment]);
    const product = await call('POST', `/queues/${queue}/products`, T.alice, { name: 'Corte', price: '12.50' });
    expect(product.status).toBe(201);
    const productId = ((await product.json()) as { id: string }).id;
    await admin.query(
      `INSERT INTO sales(organization_id, id, contact_id, queue_id, product_id, product_name, product_kind, quantity, amount, currency, status, seller_id, idempotency_key, created_by, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, 'Corte', 'service', 1, 12.50, 'USD', 'active', $5, 'venta-con-ia', $5, now())`,
      [ORG_A, kept.contact, queue, productId, IDS.carol],
    );
    return { agent };
  }

  it('el agente sale con lo que atendió, pasó, agendó y ayudó a vender, sin contar dos veces en el total', async () => {
    const { agent } = await work();
    const r = await advisors(T.alice);
    const bot = r.rows.find((x) => x.advisor.id === agent)!;
    expect(bot.advisor.name).toBe('Sofía (IA)');
    expect(bot).toMatchObject({ attended: 3, passed: 2, leads: 1, appointments: 1, sales: 1, revenue: '12.50' });
    expect(bot['avg_response']).toEqual(expect.any(Number));
    const carol = r.rows.find((x) => x.advisor.id === IDS.carol)!;
    expect(carol).toMatchObject({ sales: 1, revenue: '12.50', attended: null, passed: null });
    expect(r.rows.filter((x) => x.advisor.id === agent)).toHaveLength(1);
    expect(r.totals).toMatchObject({ sales: 1, revenue: '12.50', appointments: 0, attended: 3, passed: 2 });
    expect(r.columns.map((c) => c.key)).toEqual(['advisor', 'leads', 'appointments', 'sales', 'revenue', 'avg_response', 'attended', 'passed']);
    expect(r.note).toContain('no se suman en el total');

    const csv = await call('POST', '/analytics/export', T.alice, { report: 'advisors' });
    expect(csv.status).toBe(200);
    const lines = (await csv.text()).trim().split('\r\n');
    expect(lines[0]).toContain('Clientes que atendió la IA');
    expect(lines.some((l) => l.includes('Sofía (IA)'))).toBe(true);
  });

  it('el asesor solo ve su fila, y otra empresa no ve nada del agente (A↔B)', async () => {
    const { agent } = await work();
    const mine = await advisors(T.carol);
    expect(mine.rows.map((x) => x.advisor.id)).toEqual([IDS.carol]);
    expect(mine.columns.map((c) => c.key)).not.toContain('attended');
    expect(mine.note).toBeUndefined();
    const other = await advisors(T.bob);
    expect(other.rows.some((x) => x.advisor.id === agent)).toBe(false);
    expect(other.columns.map((c) => c.key)).not.toContain('attended');
  });
});
