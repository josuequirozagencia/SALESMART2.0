// ADR-99 — Seguimiento por etapa del pipeline: la misma secuencia de pasos, armada cuando la oportunidad entra en una etapa. Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/agents/:id/follow-ups/stages
//   GET /v1/agents/:id/follow-ups/stages/:stageId
//   PUT /v1/agents/:id/follow-ups/stages/:stageId
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { FollowUpRunnerService, FollowUpsModule } from '../../src/modules/follow-ups';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiLimitsService, AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, FollowUpsModule, OpportunitiesModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE stage_history, opportunities, pipeline_stages, pipelines, agent_follow_up_step_templates, message_templates, agent_follow_up_chains, agent_follow_up_runs, agent_follow_up_steps, agent_follow_ups, automations, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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
const runtime = () => app.get(AgentRuntimeService);
/** Una pasada de la tarea para la empresa. */
// Igual que la tarea periódica real (agent-runtime.job.ts): SIN persona en el contexto. Con una persona (userId) un fallo de producción quedaba escondido: el agente no podía leer al contacto («No tienes permiso»).
const tick = (at: Date = new Date(), org = ORG_A) => TenantContext.run({ organizationId: org }, () => runtime().runDue(at));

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
const messagesOf = async (conv: string) => (await admin.query(`SELECT * FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows as Row[];
const aiMessages = async (conv: string) => (await messagesOf(conv)).filter((m) => m['sender_type'] === 'ai');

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
const runs = async () => (await admin.query(`SELECT * FROM agent_follow_up_runs ORDER BY created_at, step_position`)).rows as Row[];
const outMsgs = async (conv: string) => (await messagesOf(conv)).filter((m) => m['direction'] === 'out' && m['kind'] === 'text');

interface Stage { id: string; name: string }
interface Cfg { scenario: string; enabled: boolean; include_attended: boolean; stage: Stage | null; steps: Array<{ position: number; delay_minutes: number; fixed_text: string | null }> }
interface StageRow { stage_id: string; stage_name: string; rule: { enabled: boolean; steps: number } | null }

const TEXT = 'Hola {{primer_nombre}}, ¿viste el precio?';
const RULE = { enabled: true, steps: [{ delay_minutes: 5, mode: 'fixed_text', fixed_text: TEXT }] };

async function stagesOf(token = T.alice): Promise<Stage[]> {
  const r = await call('GET', '/pipelines', token);
  expect(r.status).toBe(200);
  const body = await json<{ items: Array<{ stages: Stage[] }> } | Array<{ stages: Stage[] }>>(r);
  return (Array.isArray(body) ? body : body.items)[0]!.stages;
}
const putStage = (agent: string, stage: string, body: unknown, token = T.alice) => call('PUT', `/agents/${agent}/follow-ups/stages/${stage}`, token, body);
const chains = async (conv: string) => (await admin.query(`SELECT * FROM agent_follow_up_chains WHERE conversation_id = $1 ORDER BY started_at, id`, [conv])).rows as Row[];
async function newOpp(contact: string): Promise<string> {
  const r = await call('POST', '/opportunities', T.alice, { contact_id: contact });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await json<{ id: string }>(r)).id;
}
async function move(opp: string, stage: string): Promise<void> {
  const r = await call('POST', `/opportunities/${opp}/move`, T.alice, { stage_id: stage });
  expect(r.status, await r.clone().text()).toBeLessThan(300);
}
const later = (minutes = 10) => new Date(Date.now() + minutes * MINUTE);

/** Agente con una secuencia en la SEGUNDA etapa, y una conversación con su oportunidad en la primera. */
async function scene(rule: Record<string, unknown> = RULE, conv: Mk = {}) {
  const agent = await liveAgent();
  const [first, second, third] = await stagesOf();
  const saved = await putStage(agent, second!.id, rule);
  expect(saved.status, await saved.clone().text()).toBe(200);
  const c = await mkConv(conv);
  const opp = await newOpp(c.contact);
  return { agent, first: first!, second: second!, third: third!, conv: c.id, contact: c.contact, opp };
}

describe('configuración por etapa', () => {
  it('guarda una secuencia por etapa sin tocar la general; la lista de etapas dice cuál tiene', async () => {
    const agent = await liveAgent();
    const [first, second] = await stagesOf();
    const before = await json<StageRow[]>(await call('GET', `/agents/${agent}/follow-ups/stages`, T.alice));
    expect(before.every((s) => s.rule === null)).toBe(true);
    const saved = await json<Cfg>(await putStage(agent, second!.id, { ...RULE, include_attended: true }));
    expect(saved).toMatchObject({ scenario: 'stage', enabled: true, include_attended: true, stage: { id: second!.id, name: second!.name } });
    expect(saved.steps).toHaveLength(1);
    // guardar otra vez actualiza la misma fila
    expect((await putStage(agent, second!.id, { ...RULE, enabled: false })).status).toBe(200);
    const again = await json<Cfg>(await call('GET', `/agents/${agent}/follow-ups/stages/${second!.id}`, T.alice));
    expect(again).toMatchObject({ enabled: false, include_attended: true });
    const rows = await json<StageRow[]>(await call('GET', `/agents/${agent}/follow-ups/stages`, T.alice));
    expect(rows.find((s) => s.stage_id === second!.id)!.rule).toEqual({ enabled: false, steps: 1 });
    expect(rows.find((s) => s.stage_id === first!.id)!.rule).toBeNull();
    const general = await json<Cfg>(await call('GET', `/agents/${agent}/follow-ups`, T.alice));
    expect(general).toMatchObject({ scenario: 'stopped_replying', enabled: false, stage: null, steps: [] });
  });

  it('solo el administrador, y ni el agente ni la etapa de otra empresa (A↔B)', async () => {
    const agent = await liveAgent();
    const [, second] = await stagesOf();
    expect((await putStage(agent, second!.id, RULE, T.carol)).status).toBe(403);
    expect((await call('GET', `/agents/${agent}/follow-ups/stages`, T.bob)).status).toBe(404);
    expect((await call('GET', `/agents/${agent}/follow-ups/stages/${second!.id}`, T.bob)).status).toBe(404);
    expect((await putStage(agent, second!.id, RULE, T.bob)).status).toBe(404);
    const mine = ((await json<{ id: string }>(await call('POST', '/agents', T.bob, { name: 'Luna' })))).id;
    expect((await putStage(mine, second!.id, RULE, T.bob)).status).toBe(404); // etapa de A con agente de B
    expect((await admin.query('SELECT count(*)::int AS n FROM agent_follow_ups')).rows[0].n).toBe(0);
  });
});

describe('al mover la oportunidad', () => {
  it('programa el paso al entrar en la etapa y lo envía a su hora', async () => {
    const s = await scene();
    expect(await chains(s.conv)).toHaveLength(0);
    await move(s.opp, s.second.id);
    expect(await chains(s.conv)).toMatchObject([{ origin: 'stage', status: 'active', total_steps: 1 }]);
    expect(await runs()).toMatchObject([{ scenario: 'stage', status: 'pending', step_position: 1 }]);
    expect((await messagesOf(s.conv)).some((m) => m['kind'] === 'note' && String(m['body']).includes(s.second.name))).toBe(true);
    await followTick(new Date());
    expect(await outMsgs(s.conv)).toHaveLength(0);
    await followTick(later());
    const out = await outMsgs(s.conv);
    expect(out).toHaveLength(1);
    expect(String(out[0]!['body'])).toContain('¿viste el precio?');
    expect(await chains(s.conv)).toMatchObject([{ status: 'finished_no_reply', last_step_sent: 1 }]);
    // volver a entrar el mismo día no repite el mensaje
    await move(s.opp, s.first.id);
    await move(s.opp, s.second.id);
    expect(await chains(s.conv)).toHaveLength(1);
  });

  it('se cancela si la oportunidad sale de la etapa, si escribe una persona o si escribe el cliente', async () => {
    const left = await scene();
    await move(left.opp, left.second.id);
    await move(left.opp, left.third.id);
    await followTick(later());
    expect(await chains(left.conv)).toMatchObject([{ status: 'cancelled', ended_reason: 'stage_changed' }]);
    expect(await outMsgs(left.conv)).toHaveLength(0);
  });

  it('una persona o el cliente que escriben después lo cancelan', async () => {
    const human = await scene();
    await move(human.opp, human.second.id);
    await humanReply(human.conv);
    await followTick(later());
    expect(await chains(human.conv)).toMatchObject([{ status: 'cancelled', ended_reason: 'human_intervened' }]);

    const c = await mkConv();
    const opp = await newOpp(c.contact);
    await move(opp, human.second.id);
    await admin.query(`UPDATE conversations SET last_inbound_at = now() + interval '1 second' WHERE id = $1`, [c.id]);
    await followTick(later());
    expect(await chains(c.id)).toMatchObject([{ status: 'replied', ended_reason: 'client_replied' }]);
    expect(await outMsgs(c.id)).toHaveLength(0);
  });

  it('en un chat atendido por un asesor no sale, salvo que la regla lo permita', async () => {
    const s = await scene(RULE, { status: 'working' });
    await move(s.opp, s.second.id);
    expect(await chains(s.conv)).toHaveLength(0);
    expect((await putStage(s.agent, s.second.id, { ...RULE, include_attended: true })).status).toBe(200);
    await move(s.opp, s.first.id);
    await move(s.opp, s.second.id);
    expect(await chains(s.conv)).toMatchObject([{ origin: 'stage', status: 'active' }]);
    await followTick(later());
    expect(await outMsgs(s.conv)).toHaveLength(1);
  });

  it('apagada, o para un contacto que pidió no ser contactado, no programa nada', async () => {
    const off = await scene({ ...RULE, enabled: false });
    await move(off.opp, off.second.id);
    expect(await chains(off.conv)).toHaveLength(0);
    expect((await putStage(off.agent, off.second.id, RULE)).status).toBe(200);
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [off.contact]);
    await move(off.opp, off.first.id);
    await move(off.opp, off.second.id);
    expect(await chains(off.conv)).toHaveLength(0);
  });

  it('mientras corre, la respuesta del agente no la reemplaza por la secuencia general', async () => {
    const s = await scene();
    expect((await call('PUT', `/agents/${s.agent}/follow-ups`, T.alice, { enabled: true, steps: [{ delay_minutes: 30, mode: 'ai' }] })).status).toBe(200);
    await move(s.opp, s.second.id);
    await inbound(s.conv, '¿Me repites el precio?');
    await tick();
    expect((await aiMessages(s.conv)).length).toBe(1);
    expect(await chains(s.conv)).toMatchObject([{ origin: 'stage', status: 'active' }]);
    expect((await runs()).filter((r) => r['status'] === 'pending')).toHaveLength(1);
  });
});
