// ADR-87 (Fase 4) — Seguimiento de la IA en las automatizaciones: disparadores (se activó, se envió el paso N, terminó sin respuesta, el cliente respondió), condiciones del seguimiento y
// «detenerse si el cliente responde» en la espera. Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   POST /v1/automations
//   POST /v1/automations/:id/activate
//   GET /v1/automations/:id/runs
//   POST /v1/automations/:id/test
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { AutomationsJob } from '../../src/modules/automations';
import { DomainEventBus } from '../../src/modules/events';
import { FollowUpRunnerService, FollowUpStateService, FollowUpsModule } from '../../src/modules/follow-ups';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiLimitsService, AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, FollowUpsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const HORARIOS = 'Nuestro horario de atención es de lunes a viernes de 9 a 18 horas. Los sábados atendemos hasta el mediodía.';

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
  await admin.query('TRUNCATE automation_run_steps, automation_runs, tasks, agent_follow_up_chains, agent_follow_up_runs, agent_follow_up_steps, agent_follow_ups, automations, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query(`UPDATE ai_pricing SET usd_per_credit = 0.01, global_margin_pct = 100`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.02, usd_per_1m_output = 0 WHERE model = 'text-embedding-3-small'`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`);
  await admin.query(`UPDATE trial_config SET welcome_credits = 1000`);
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
  channelA = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
  channelB = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas B') RETURNING id`, [ORG_B])).rows[0].id as string;
}

type Row = Record<string, unknown>;
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);

/** Un agente activo atendiendo la conexión de la empresa A (con la biblioteca de horarios si se pide). */
async function liveAgent(opts: { docs?: boolean; patch?: Record<string, unknown>; token?: string; channel?: string; name?: string } = {}): Promise<string> {
  const token = opts.token ?? T.alice;
  const id = ((await (await call('POST', '/agents', token, { name: opts.name ?? 'Sofía' })).json()) as { id: string }).id;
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
  await admin.query('UPDATE ai_limits SET tests_per_day = 100, suggestions_per_day = 50, follow_ups_per_day = 200');
  app.get(AiLimitsService).invalidate();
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


const MINUTE = 60_000;
const runner = () => app.get(FollowUpRunnerService);
/** Una pasada del motor de seguimientos «en» ese instante. */
const followTick = (at: Date, org = ORG_A) => TenantContext.run({ organizationId: org }, () => runner().runDue(at));
const put = (agent: string, body: unknown, token = T.alice) => call('PUT', `/agents/${agent}/follow-ups`, token, body);

const SEQ_FIXED = { enabled: true, steps: [{ delay_minutes: 5, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, ¿pudiste revisarlo?' }, { delay_minutes: 60, mode: 'fixed_text', fixed_text: '¿Sigues interesado?' }] };
const chainSvc = () => app.get(FollowUpStateService);
const url = (conv: string, tail = '') => `/conversations/${conv}/follow-up${tail}`;
interface Panel {
  chain: null | { status: string; origin: string; step: number; total: number; silence_kind: string; ended_reason: string | null; activated_by: { name: string } | null; replied_step: number | null; recovered: boolean };
  steps: Array<{ position: number; status: string }>;
  agent: { id: string; name: string } | null;
  silent_since: string | null;
  can: { activate: boolean; pause: boolean; resume: boolean; cancel: boolean };
  block: null | { code: string; message: string };
  preview: Array<{ position: number; estimated_at: string; outside_window: boolean }>;
}

/** Un agente atendiendo la conexión, con su secuencia, y una conversación de Carolina cuyo último mensaje es de una persona. */
async function ready(over: { cfg?: unknown; status?: string; lastIn?: boolean } = {}): Promise<{ agent: string; conv: string; contact: string }> {
  const existing = (await admin.query(`SELECT agent_id FROM agent_channels LIMIT 1`)).rows[0] as { agent_id: string } | undefined;
  const agent = existing?.agent_id ?? (await liveAgent());
  expect((await put(agent, over.cfg ?? SEQ_FIXED)).status).toBe(200);
  const c = await mkConv({ status: over.status ?? 'working' });
  if (over.lastIn) await inbound(c.id, '¿Tienen cita?');
  else await humanReply(c.id);
  return { agent, conv: c.id, contact: c.contact };
}
async function activate(conv: string, token = T.carol): Promise<Panel> {
  const r = await call('POST', url(conv), token);
  expect(r.status, await r.clone().text()).toBe(201);
  return json<Panel>(r);
}
/** Entrega al motor del estado el aviso «llegó un mensaje del cliente» (la ingesta real lo hace dentro de su transacción). */
async function clientWrites(conv: string, contact: string, text = 'Sí, ya lo vi'): Promise<string> {
  await new Promise((r) => setTimeout(r, 5));
  await inbound(conv, text);
  const id = ((await admin.query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'in' ORDER BY sent_at DESC LIMIT 1`, [conv])).rows[0] as { id: string }).id;
  await admin.query(`UPDATE conversations SET last_inbound_at = now() WHERE id = $1`, [conv]);
  await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: contact, key: `message_received:${id}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: id })));
  return id;
}


const hourOf = (n: number): Date => new Date(Date.now() + n * MINUTE);
type Run = { id: string; status: string; reason: string | null; event_type: string; steps?: Array<{ action_type: string; outcome: string; detail: string | null }> };
const job = () => app.get(AutomationsJob, { strict: false });
/** Una pasada del motor de automatizaciones «en» ese instante, hasta que no quede nada por hacer. */
async function drain(at: Date = new Date()): Promise<void> {
  for (let i = 0; i < 10; i += 1) if ((await job().run(at)) === 0) break;
}
async function rule(name: string, trigger: { type: string; filter?: Record<string, unknown> }, conditions: unknown[], actions: unknown[], token = T.alice): Promise<string> {
  const r = await call('POST', '/automations', token, { name, trigger: { type: trigger.type, filter: trigger.filter ?? {} }, conditions, actions });
  expect(r.status, await r.clone().text()).toBe(201);
  const id = ((await r.json()) as { id: string }).id;
  expect((await call('POST', `/automations/${id}/activate`, token)).status).toBe(200);
  return id;
}
const task = (title: string) => ({ type: 'create_task', title, assignee: 'owner' });
const runsOf = async (id: string): Promise<Run[]> => ((await (await call('GET', `/automations/${id}/runs?limit=100`, T.alice)).json()) as { items: Run[] }).items;
const taskTitles = async (): Promise<string[]> => ((await admin.query(`SELECT title FROM tasks ORDER BY created_at, title`)).rows as Array<{ title: string }>).map((t) => t.title);
const dbRuns = async (id: string) => (await admin.query(`SELECT * FROM automation_runs WHERE automation_id = $1 ORDER BY created_at`, [id])).rows as Row[];

describe('crear reglas con disparadores y condiciones del seguimiento', () => {
  it('acepta los cuatro disparadores, el paso N y las condiciones nuevas', async () => {
    for (const type of ['follow_up_activated', 'follow_up_finished_no_reply', 'follow_up_replied']) await rule(`r ${type}`, { type }, [], [task('x')]);
    await rule('paso 2', { type: 'follow_up_step_sent', filter: { step: 2 } }, [
      { field: 'follow_up_status', op: 'eq', value: 'active' },
      { field: 'follow_up_step', op: 'gte', value: '1' },
      { field: 'follow_up_silence', op: 'eq', value: 'never_replied' },
      { field: 'follow_up_idle_days', op: 'gte', value: '3' },
      { field: 'client_never_replied', op: 'eq', value: 'yes' },
    ], [{ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true }, task('después')]);
  });

  it('rechaza lo que no existe o no tiene sentido', async () => {
    const bad = async (body: unknown) => {
      const r = await call('POST', '/automations', T.alice, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    };
    const ok = { name: 'mala', actions: [task('x')] };
    await bad({ ...ok, trigger: { type: 'follow_up_step_sent', filter: { step: 9 } } });
    await bad({ ...ok, trigger: { type: 'follow_up_activated', filter: { step: 1 } } });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, conditions: [{ field: 'follow_up_status', op: 'eq', value: 'bogus' }] });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, conditions: [{ field: 'follow_up_step', op: 'eq', value: '9' }] });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, conditions: [{ field: 'follow_up_step', op: 'contains', value: '1' }] });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, conditions: [{ field: 'follow_up_idle_days', op: 'gte', value: '-2' }] });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, conditions: [{ field: 'client_never_replied', op: 'eq', value: 'quizá' }] });
    await bad({ ...ok, trigger: { type: 'follow_up_replied', filter: {} }, actions: [{ type: 'wait', amount: 1, unit: 'hours', cancel_if_client_replies: 'sí' }] });
  });
});

describe('los hechos del seguimiento disparan reglas', () => {
  it('«empieza un seguimiento»: al activarlo a mano, una vez por cadena', async () => {
    const { conv } = await ready();
    const id = await rule('al empezar', { type: 'follow_up_activated' }, [], [task('Empezó')]);
    await activate(conv);
    await drain();
    expect(await taskTitles()).toEqual(['Empezó']);
    const rs = await runsOf(id);
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ status: 'done', event_type: 'follow_up_activated' });
    // otra cadena (otra conversación) = otro hecho
    const second = await ready();
    await activate(second.conv, T.alice);
    await drain();
    expect(await runsOf(id)).toHaveLength(2);
  });

  it('«envía un paso» con filtro de paso, y «termina sin respuesta» cuando se acaba la secuencia', async () => {
    const { conv } = await ready();
    const any = await rule('cada paso', { type: 'follow_up_step_sent' }, [], [task('Paso enviado')]);
    const two = await rule('paso 2', { type: 'follow_up_step_sent', filter: { step: 2 } }, [], [task('Segundo paso')]);
    const fin = await rule('sin respuesta', { type: 'follow_up_finished_no_reply' }, [], [task('Sin respuesta')]);
    await activate(conv);
    await followTick(hourOf(6));
    await drain();
    expect(await runsOf(any)).toHaveLength(1);
    expect(await runsOf(two)).toHaveLength(0);
    await followTick(hourOf(90));
    await drain();
    expect(await runsOf(any)).toHaveLength(2);
    expect(await runsOf(two)).toHaveLength(1);
    expect(await runsOf(fin)).toHaveLength(1);
    expect((await taskTitles()).sort()).toEqual(['Paso enviado', 'Paso enviado', 'Segundo paso', 'Sin respuesta']);
    // repetir la pasada no vuelve a disparar nada
    await followTick(hourOf(200));
    await drain();
    expect(await runsOf(any)).toHaveLength(2);
  });

  it('«el cliente responde»: cuando escribe tras un paso enviado, no cuando el mensaje es un dato recuperado de días atrás ni antes del primer paso', async () => {
    const { conv, contact } = await ready();
    const id = await rule('respondió', { type: 'follow_up_replied' }, [], [task('Respondió')]);
    await activate(conv);
    // Fingimos que ya salió el paso 1 antes de que responda el cliente: solo así la respuesta cuenta para el seguimiento.
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [conv]);
    await clientWrites(conv, contact);
    await drain();
    expect(await taskTitles()).toEqual(['Respondió']);
    expect((await runsOf(id))[0]).toMatchObject({ status: 'done', event_type: 'follow_up_replied' });
    // un mensaje recuperado (histórico) no es una respuesta nueva: no dispara
    const other = await ready();
    await activate(other.conv, T.alice);
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [other.conv]);
    await new Promise((r) => setTimeout(r, 5));
    await inbound(other.conv, 'mensaje viejo');
    const mid = ((await admin.query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'in'`, [other.conv])).rows[0] as { id: string }).id;
    await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: other.contact, key: `message_received:${mid}`, channelId: channelA, conversationId: other.conv, kind: 'text', messageId: mid, historical: true })));
    await drain();
    expect(await runsOf(id)).toHaveLength(1);
    // un mensaje del cliente ANTES del primer paso cierra la cadena en silencio: tampoco dispara
    const silent = await ready();
    await activate(silent.conv, T.alice);
    await clientWrites(silent.conv, silent.contact);
    await drain();
    expect(await runsOf(id)).toHaveLength(1);
  });

  it('una regla pausada no reacciona; aislamiento A↔B: lo de una empresa no dispara reglas de la otra', async () => {
    const { conv } = await ready();
    const a = await rule('A', { type: 'follow_up_activated' }, [], [task('A')]);
    const b = await rule('B', { type: 'follow_up_activated' }, [], [task('B')], T.bob);
    const paused = await rule('pausada', { type: 'follow_up_activated' }, [], [task('P')]);
    expect((await call('POST', `/automations/${paused}/pause`, T.alice)).status).toBe(200);
    await activate(conv);
    await drain();
    expect(await runsOf(a)).toHaveLength(1);
    expect(await dbRuns(paused)).toHaveLength(0);
    expect(await dbRuns(b)).toHaveLength(0);
    expect((await call('GET', `/automations/${b}/runs`, T.alice)).status).toBe(404);
  });
});

describe('condiciones del seguimiento', () => {
  it('«el cliente nunca ha respondido»: solo dispara con quien jamás escribió', async () => {
    const never = await ready();
    const wrote = await mkConv({ status: 'working' });
    await inbound(wrote.id, 'Hola, buenas', { at: new Date(Date.now() - 3 * 3_600_000) });
    await humanReply(wrote.id);
    const yes = await rule('nunca', { type: 'follow_up_activated' }, [{ field: 'client_never_replied', op: 'eq', value: 'yes' }], [task('Nunca respondió')]);
    const no = await rule('ya escribió', { type: 'follow_up_activated' }, [{ field: 'client_never_replied', op: 'eq', value: 'no' }], [task('Ya había escrito')]);
    await activate(never.conv);
    await drain();
    expect(await taskTitles()).toEqual(['Nunca respondió']);
    await activate(wrote.id, T.alice);
    await drain();
    expect((await taskTitles()).sort()).toEqual(['Nunca respondió', 'Ya había escrito']);
    expect(await runsOf(yes)).toHaveLength(1);
    expect(await runsOf(no)).toHaveLength(1);
  });

  it('estado, paso y silencio se leen de la cadena del hecho', async () => {
    const { conv } = await ready();
    const fin = await rule(
      'terminó y nunca contestó',
      { type: 'follow_up_finished_no_reply' },
      [{ field: 'follow_up_status', op: 'eq', value: 'finished_no_reply' }, { field: 'follow_up_step', op: 'gte', value: '2' }, { field: 'follow_up_silence', op: 'eq', value: 'never_replied' }, { field: 'follow_up_idle_days', op: 'lt', value: '1' }],
      [task('Cumple todo')],
    );
    const strict = await rule('exige 3 pasos', { type: 'follow_up_finished_no_reply' }, [{ field: 'follow_up_step', op: 'gte', value: '3' }], [task('No debe')]);
    await activate(conv);
    await followTick(hourOf(6));
    await followTick(hourOf(90));
    await drain();
    expect(await taskTitles()).toEqual(['Cumple todo']);
    expect(await runsOf(fin)).toHaveLength(1);
    expect(await dbRuns(strict)).toHaveLength(0); // no cumple: no deja rastro
  });

  it('con otro disparador, «sin seguimiento» y «seguimiento en curso» se distinguen', async () => {
    const withChain = await ready();
    const without = await mkConv({ status: 'working' });
    await humanReply(without.id);
    await activate(withChain.conv);
    const live = await rule('con seguimiento', { type: 'message_received' }, [{ field: 'follow_up_status', op: 'eq', value: 'active' }], [task('Con seguimiento')]);
    const none = await rule('sin seguimiento', { type: 'message_received' }, [{ field: 'follow_up_status', op: 'eq', value: 'none' }], [task('Sin seguimiento')]);
    const fire = (conv: string, contact: string) => inOrg(ORG_A, async () => {
      const id = ((await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', 'hola', 'received', now()) RETURNING id`, [ORG_A, conv, channelA, `wamid.F${Math.random()}`])).rows[0] as { id: string }).id;
      await app.get(Database).withTenant((tx) => app.get(DomainEventBus).emit(tx, { type: 'message_received', contactId: contact, key: `message_received:${id}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: id }));
    });
    await fire(withChain.conv, withChain.contact);
    await fire(without.id, without.contact);
    await drain();
    expect(await runsOf(live)).toHaveLength(1);
    expect(await runsOf(none)).toHaveLength(1);
  });
});

describe('«detenerse si el cliente responde» en la espera', () => {
  const waiting = [{ type: 'wait', amount: 1, unit: 'minutes', cancel_if_client_replies: true }, task('Después de esperar')];

  it('si el cliente escribe mientras espera, la ejecución se detiene y lo que faltaba queda como omitido', async () => {
    const { conv, contact } = await ready();
    const id = await rule('con guardia', { type: 'follow_up_activated' }, [], waiting);
    await activate(conv);
    await drain(); // empieza y se queda esperando
    const [w] = await dbRuns(id);
    expect(w).toMatchObject({ status: 'queued' });
    expect(w!['wait_guard_since']).not.toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    await inbound(conv, 'Aquí estoy');
    await drain(hourOf(2));
    const [after] = await runsOf(id);
    expect(after).toMatchObject({ status: 'skipped', reason: 'El cliente respondió mientras esperaba' });
    expect(await taskTitles()).toEqual([]);
    const steps = (await admin.query(`SELECT action_type, outcome, detail FROM automation_run_steps WHERE run_id = $1 ORDER BY position`, [after!.id])).rows as Array<{ action_type: string; outcome: string; detail: string }>;
    expect(steps.map((s) => `${s.action_type}:${s.outcome}`)).toEqual(['wait:done', 'create_task:skipped']);
    expect(steps[1]!.detail).toBe('El cliente respondió mientras esperaba');
    expect(contact).toBeTruthy();
  });

  it('si nadie escribe, sigue con lo que faltaba y la vigilancia se apaga', async () => {
    const { conv } = await ready();
    const id = await rule('sin respuesta', { type: 'follow_up_activated' }, [], waiting);
    await activate(conv);
    await drain();
    await drain(hourOf(2));
    expect((await runsOf(id))[0]).toMatchObject({ status: 'done' });
    expect(await taskTitles()).toEqual(['Después de esperar']);
    expect((await dbRuns(id))[0]!['wait_guard_since']).toBeNull();
  });

  it('un mensaje recuperado de días atrás no cuenta como respuesta; sin la opción, escribir no detiene la espera', async () => {
    const { conv } = await ready();
    const guarded = await rule('con guardia', { type: 'follow_up_activated' }, [], waiting);
    const plain = await rule('sin guardia', { type: 'follow_up_activated' }, [], [{ type: 'wait', amount: 1, unit: 'minutes' }, task('Sin guardia')]);
    await activate(conv);
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at, meta) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.REC1', 'in', 'contact', 'text', 'viejo', 'received', now() - interval '5 days', '{"recovered": true}'::jsonb)`, [ORG_A, conv, channelA]);
    await drain(hourOf(2));
    expect((await runsOf(guarded))[0]).toMatchObject({ status: 'done' }); // lo recuperado no detiene
    // Y ahora un mensaje real: a la regla sin guardia no le afecta
    const other = await ready();
    const p2 = await rule('otra sin guardia', { type: 'follow_up_activated' }, [], [{ type: 'wait', amount: 1, unit: 'minutes' }, task('Otra sin guardia')]);
    await activate(other.conv, T.alice);
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await inbound(other.conv, 'Hola');
    await drain(hourOf(2));
    expect((await runsOf(p2))[0]).toMatchObject({ status: 'done' });
    expect((await taskTitles())).toContain('Otra sin guardia');
    expect(await runsOf(plain)).toHaveLength(2); // la regla sin guardia corre por cada cadena que empezó (las dos)
  });
});

describe('probar en seco', () => {
  it('evalúa las condiciones del seguimiento con el contacto y avisa de la espera con vigilancia', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    const id = await rule('prueba', { type: 'follow_up_activated' }, [{ field: 'follow_up_status', op: 'eq', value: 'active' }, { field: 'client_never_replied', op: 'eq', value: 'yes' }, { field: 'follow_up_step', op: 'gte', value: '2' }], [{ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true }, task('Seguir')]);
    const r = await call('POST', `/automations/${id}/test`, T.alice, { contact_id: contact });
    expect(r.status, await r.clone().text()).toBe(200);
    const v = (await r.json()) as { meets: boolean; conditions: Array<{ index: number; met: boolean }>; actions: Array<{ action: string; detail: string }> };
    expect(v.conditions.map((c) => c.met)).toEqual([true, true, false]); // aún no se envió ningún paso
    expect(v.meets).toBe(false);
    const easy = await rule('fácil', { type: 'follow_up_activated' }, [{ field: 'follow_up_status', op: 'eq', value: 'active' }], [{ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true }, task('Seguir')]);
    const v2 = (await (await call('POST', `/automations/${easy}/test`, T.alice, { contact_id: contact })).json()) as { meets: boolean; actions: Array<{ action: string; detail: string }> };
    expect(v2.meets).toBe(true);
    expect(v2.actions[0]!.detail).toContain('si el cliente escribe mientras tanto, se detendría');
  });
});
