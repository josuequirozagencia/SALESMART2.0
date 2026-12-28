// ADR-87 — Seguimiento de la IA como dato: cadenas, activación manual, pausa/reanudar/cancelar y aviso al responder. Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/conversations/:id/follow-up
//   POST /v1/conversations/:id/follow-up
//   POST /v1/conversations/:id/follow-up/pause
//   POST /v1/conversations/:id/follow-up/resume
//   POST /v1/conversations/:id/follow-up/cancel
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { FollowUpRunnerService, FollowUpStateService, FollowUpsModule } from '../../src/modules/follow-ups';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiLimitsService, AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { PushService } from '../../src/modules/push';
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
  await admin.query('TRUNCATE agent_follow_up_chains, agent_follow_up_runs, agent_follow_up_steps, agent_follow_ups, automations, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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
const put = (agent: string, body: unknown, token = T.alice) => call('PUT', `/agents/${agent}/follow-ups`, token, body);
const getCfg = (agent: string, token = T.alice) => call('GET', `/agents/${agent}/follow-ups`, token);
const runs = async () => (await admin.query(`SELECT * FROM agent_follow_up_runs ORDER BY created_at, step_position`)).rows as Row[];
const outMsgs = async (conv: string) => (await messagesOf(conv)).filter((m) => m['direction'] === 'out' && m['kind'] === 'text');
const SEQ = { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, { delay_minutes: 60, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, soy {{mi_nombre}}. ¿Sigues interesado?' }] };

/** El agente atiende y contesta el primer mensaje del cliente (así arma el paso 1 de una cadena automática). */
async function armed(over: { cfg?: unknown; agentPatch?: Record<string, unknown>; docs?: boolean } = {}): Promise<{ agent: string; conv: string; contact: string }> {
  const agent = await liveAgent({ docs: over.docs ?? false, ...(over.agentPatch ? { patch: over.agentPatch } : {}) });
  expect((await put(agent, over.cfg ?? SEQ)).status).toBe(200);
  const c = await mkConv();
  await inbound(c.id, over.docs ? '¿Cuál es su horario de atención?' : '¿Tienen cita mañana?');
  expect(await tick()).toBe(1);
  expect((await aiMessages(c.id)).length).toBe(1);
  return { agent, conv: c.id, contact: c.contact };
}
const SEQ_FIXED = { enabled: true, steps: [{ delay_minutes: 5, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, ¿pudiste revisarlo?' }, { delay_minutes: 60, mode: 'fixed_text', fixed_text: '¿Sigues interesado?' }] };
const chainSvc = () => app.get(FollowUpStateService);
const chains = async (conv: string) => (await admin.query(`SELECT * FROM agent_follow_up_chains WHERE conversation_id = $1 ORDER BY created_at, id`, [conv])).rows as Row[];
const notices = async (user: string) => (await admin.query(`SELECT * FROM notifications WHERE user_id = $1 AND type = 'follow_up_replied' ORDER BY created_at`, [user])).rows as Row[];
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

describe('el panel del seguimiento de una conversación (GET)', () => {
  it('dice que se puede activar y muestra los pasos con su hora estimada', async () => {
    const { conv, agent } = await ready();
    const r = await call('GET', url(conv), T.carol);
    expect(r.status).toBe(200);
    const p = await json<Panel>(r);
    expect(p.chain).toBeNull();
    expect(p.agent?.id).toBe(agent);
    expect(p.can).toEqual({ activate: true, pause: false, resume: false, cancel: false });
    expect(p.block).toBeNull();
    expect(p.preview.map((s) => s.position)).toEqual([1, 2]);
    expect(p.silent_since).not.toBeNull();
  });

  it('explica por qué no se puede activar', async () => {
    const noAgent = await mkConv({ status: 'working' });
    await humanReply(noAgent.id);
    expect((await json<Panel>(await call('GET', url(noAgent.id), T.carol))).block?.code).toBe('no_agent');
    const lastIn = await ready({ lastIn: true });
    expect((await json<Panel>(await call('GET', url(lastIn.conv), T.carol))).block?.code).toBe('client_replied');
    const closed = await ready({ status: 'closed' });
    expect((await json<Panel>(await call('GET', url(closed.conv), T.alice))).block?.code).toBe('conversation_closed');
  });

  it('un contacto que pidió no ser contactado no admite seguimiento', async () => {
    const { conv, contact } = await ready();
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [contact]);
    expect((await json<Panel>(await call('GET', url(conv), T.carol))).block?.code).toBe('consent_revoked');
    const r = await call('POST', url(conv), T.carol);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('FOLLOW_UP_CONSENT_REVOKED');
    expect(await chains(conv)).toHaveLength(0);
  });

  it('aislamiento: otra empresa y otra persona sin acceso reciben 404', async () => {
    const { conv } = await ready();
    expect((await call('GET', url(conv), T.bob)).status).toBe(404);
    expect((await call('POST', url(conv), T.bob)).status).toBe(404);
    // Carolina es asesora: no ve las conversaciones de otra persona
    const other = await mkConv({ status: 'working', owner: IDS.alice });
    await humanReply(other.id);
    expect((await call('GET', url(other.id), T.carol)).status).toBe(404);
    expect((await call('POST', url(other.id), T.carol)).status).toBe(404);
    expect((await call('GET', url('00000000-0000-4000-8000-000000000001'), T.carol)).status).toBe(404);
  });
});

describe('activar el seguimiento a mano', () => {
  it('crea una cadena manual con su primer paso, deja nota y auditoría, y no se puede activar dos veces', async () => {
    const { conv, agent } = await ready();
    const p = await activate(conv);
    expect(p.chain).toMatchObject({ status: 'active', origin: 'manual', step: 0, total: 2, silence_kind: 'never_replied' }); // el cliente jamás escribió en esta conversación
    expect(p.chain?.activated_by?.name).toBe('Carolina Vera');
    expect(p.steps.map((s) => `${s.position}:${s.status}`)).toEqual(['1:pending', '2:upcoming']);
    expect(p.can).toEqual({ activate: false, pause: true, resume: false, cancel: true });
    const [row] = await chains(conv);
    expect(row).toMatchObject({ agent_id: agent, origin: 'manual', status: 'active', is_current: true, activated_by: IDS.carol });
    const rs = await runs();
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ chain_id: row!['id'], step_position: 1, status: 'pending' });
    // El primer paso se cuenta desde la activación (no sale al instante)
    expect(new Date(rs[0]!['due_at'] as string).getTime()).toBeGreaterThan(Date.now() + 4 * MINUTE);
    const notes = (await messagesOf(conv)).filter((m) => m['kind'] === 'note');
    expect(notes.some((m) => String(m['body']).includes('activó el seguimiento con IA'))).toBe(true);
    expect(notes.some((m) => String(m['body']).includes('@'))).toBe(false);
    const audit = (await admin.query(`SELECT * FROM audit_logs WHERE entity_id = $1 AND field = 'ai_follow_up_chain'`, [conv])).rows as Row[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: IDS.carol, source: 'manual' });
    const again = await call('POST', url(conv), T.carol);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('FOLLOW_UP_ALREADY_ACTIVE');
    expect(await chains(conv)).toHaveLength(1);
  });

  it('dos activaciones a la vez no duplican nada', async () => {
    const { conv } = await ready();
    const rs = await Promise.all([call('POST', url(conv), T.carol), call('POST', url(conv), T.alice), call('POST', url(conv), T.carol)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await chains(conv)).toHaveLength(1);
    expect(await runs()).toHaveLength(1);
  });

  it('con el agente pausado (la persona aceptó el chat) el seguimiento sale igual: manda el primer paso y arma el segundo', async () => {
    const { conv, contact } = await ready();
    await admin.query(`INSERT INTO ai_conversation_state(organization_id, conversation_id, agent_id, status, reason) SELECT $1, $2, agent_id, 'paused', 'human_message' FROM agent_follow_up_chains WHERE FALSE`, [ORG_A, conv]);
    await activate(conv);
    const [c0] = await chains(conv);
    await admin.query(`INSERT INTO ai_conversation_state(organization_id, conversation_id, agent_id, status, reason) VALUES ($1, $2, $3, 'paused', 'human_message')`, [ORG_A, conv, c0!['agent_id']]);
    expect(await followTick(new Date(Date.now() + 6 * MINUTE))).toBeGreaterThanOrEqual(1);
    const sent = (await outMsgs(conv)).filter((m) => m['sender_type'] === 'ai');
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!['body'])).toContain('¿pudiste revisarlo?');
    const [c1] = await chains(conv);
    expect(c1).toMatchObject({ status: 'active', last_step_sent: 1 });
    expect(c1!['next_send_at']).not.toBeNull();
    expect((await runs()).map((r) => `${r['step_position']}:${r['status']}`)).toEqual(['1:sent', '2:pending']);
    expect(contact).toBeTruthy();
  });

  it('al enviar el último paso la cadena termina «sin respuesta»', async () => {
    const { conv } = await ready();
    await activate(conv);
    await followTick(new Date(Date.now() + 6 * MINUTE));
    await followTick(new Date(Date.now() + 90 * MINUTE));
    const [c] = await chains(conv);
    expect(c).toMatchObject({ status: 'finished_no_reply', last_step_sent: 2, ended_reason: 'sequence_finished', next_send_at: null });
    expect(c!['ended_at']).not.toBeNull();
    const p = await json<Panel>(await call('GET', url(conv), T.carol));
    expect(p.can.activate).toBe(true); // una cadena terminada deja activar otra
  });

  it('una persona que escribe después de activar la cancela (no espera a que el paso venza)', async () => {
    const { conv } = await ready();
    await activate(conv);
    await new Promise((r) => setTimeout(r, 5));
    await humanReply(conv, 'Te escribo yo');
    expect(await followTick(new Date())).toBe(1);
    const [c] = await chains(conv);
    expect(c).toMatchObject({ status: 'cancelled', ended_reason: 'human_intervened' });
    expect((await runs())[0]).toMatchObject({ status: 'cancelled', reason: 'human_intervened' });
  });

  it('si se revoca el consentimiento, la cadena activa se cancela de inmediato', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [contact]);
    await followTick(new Date());
    expect((await chains(conv))[0]).toMatchObject({ status: 'cancelled', ended_reason: 'consent_revoked' });
    expect(await outMsgs(conv)).toHaveLength(1); // solo el mensaje humano de antes
  });
});

describe('pausar, reanudar y cancelar', () => {
  it('pausada no sale; al reanudar, lo vencido sale ahora', async () => {
    const { conv } = await ready();
    await activate(conv);
    const paused = await json<Panel>(await call('POST', url(conv, '/pause'), T.carol));
    expect(paused.chain?.status).toBe('paused');
    expect(paused.can).toEqual({ activate: false, pause: false, resume: true, cancel: true });
    expect((await call('POST', url(conv, '/pause'), T.carol)).status).toBe(409);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(0);
    expect((await runs())[0]).toMatchObject({ status: 'pending' });
    const resumed = await json<Panel>(await call('POST', url(conv, '/resume'), T.carol));
    expect(resumed.chain?.status).toBe('active');
    expect((await call('POST', url(conv, '/resume'), T.carol)).status).toBe(409);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBeGreaterThanOrEqual(1);
    expect((await runs())[0]).toMatchObject({ status: 'sent' });
  });

  it('cancelar es definitivo y deja constancia', async () => {
    const { conv } = await ready();
    await activate(conv);
    const p = await json<Panel>(await call('POST', url(conv, '/cancel'), T.carol));
    expect(p.chain).toMatchObject({ status: 'cancelled', ended_reason: 'cancelled_by_user' });
    expect((await runs())[0]).toMatchObject({ status: 'cancelled', reason: 'cancelled_by_user' });
    expect((await call('POST', url(conv, '/cancel'), T.carol)).status).toBe(409);
    expect((await call('POST', url(conv, '/pause'), T.carol)).status).toBe(409);
    const notes = (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));
    expect(notes.some((n) => n.includes('canceló el seguimiento'))).toBe(true);
  });

  it('otra empresa no puede pausar, reanudar ni cancelar (404)', async () => {
    const { conv } = await ready();
    await activate(conv);
    for (const tail of ['/pause', '/resume', '/cancel']) expect((await call('POST', url(conv, tail), T.bob)).status).toBe(404);
    expect((await chains(conv))[0]).toMatchObject({ status: 'active' });
  });
});

describe('el cliente responde', () => {
  it('si el cliente responde ANTES de que salga el primer paso, la cadena se cierra en silencio: sin «replied», sin nota, sin aviso', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    const id = await clientWrites(conv, contact);
    const [c] = await chains(conv);
    expect(c).toMatchObject({ status: 'cancelled', ended_reason: 'client_replied_early', replied_step: null, last_step_sent: 0, recovered: false });
    expect((await runs())[0]).toMatchObject({ status: 'cancelled', reason: 'client_replied_early' });
    // Nada de «El cliente respondió» en el hilo, ni aviso en la campana
    expect((await messagesOf(conv)).filter((m) => m['kind'] === 'note').some((m) => String(m['body']).includes('El cliente respondió'))).toBe(false);
    expect(await notices(IDS.carol)).toHaveLength(0);
    const list = await json<{ items: Array<{ type: string; conversation: { id: string } | null }>; unread: number }>(await call('GET', '/notifications', T.carol));
    expect(list.items.some((i) => i.type === 'follow_up_replied' && i.conversation?.id === conv)).toBe(false);
    // Repetir el mismo aviso no cambia nada
    await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: contact, key: `message_received:${id}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: id })));
    expect(await notices(IDS.carol)).toHaveLength(0);
  });

  it('si ya salió al menos un paso, la cadena pasa a «respondió», se avisa UNA vez y queda nota', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    // Fingimos que ya se envió el paso 1 (la cadena pasó a `active` con `last_step_sent = 1`)
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [conv]);
    const id = await clientWrites(conv, contact);
    const [c] = await chains(conv);
    expect(c).toMatchObject({ status: 'replied', replied_step: 1, ended_reason: 'client_replied', recovered: false });
    expect((await runs())[0]).toMatchObject({ status: 'cancelled', reason: 'client_replied' });
    expect((await messagesOf(conv)).filter((m) => m['kind'] === 'note').some((m) => String(m['body']).includes('después del paso 1'))).toBe(true);
    const ns = await notices(IDS.carol);
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ conversation_id: conv, message_id: id, read_at: null });
    const list = await json<{ items: Array<{ type: string; conversation: { id: string } | null }>; unread: number }>(await call('GET', '/notifications', T.carol));
    expect(list.items.some((i) => i.type === 'follow_up_replied' && i.conversation?.id === conv)).toBe(true);
    // Nadie más recibe el aviso
    expect(await notices(IDS.alice)).toHaveLength(0);
    expect((await json<{ items: unknown[] }>(await call('GET', '/notifications', T.bob))).items).toHaveLength(0);
  });

  it('además de la campana, el aviso sale al teléfono (push) después de confirmar', async () => {
    const push = vi.spyOn(app.get(PushService, { strict: false }), 'notifyFollowUpReply');
    const { conv, contact } = await ready();
    await activate(conv);
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [conv]);
    const id = await clientWrites(conv, contact);
    await expect.poll(() => push.mock.calls.length).toBe(1);
    expect(push.mock.calls[0]![0].map((n) => n.userId)).toEqual([IDS.carol]);
    expect(push.mock.calls[0]![1]).toMatchObject({ conversationId: conv, messageId: id, step: 1 });
    push.mockRestore();
  });

  it('avisa también a quien la activó si no es la responsable', async () => {
    const { conv, contact } = await ready();
    await activate(conv, T.alice);
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [conv]);
    await clientWrites(conv, contact);
    expect(await notices(IDS.carol)).toHaveLength(1);
    expect(await notices(IDS.alice)).toHaveLength(1);
  });

  it('un mensaje anterior a la cadena no es una respuesta', async () => {
    const { conv, contact } = await ready({ lastIn: true });
    // Aquí el último mensaje es del cliente: no se puede activar, así que armamos la cadena a mano en el pasado de ese mensaje
    await admin.query(`UPDATE messages SET sent_at = now() - interval '1 hour' WHERE conversation_id = $1`, [conv]);
    await humanReply(conv);
    expect((await activate(conv)).chain?.silence_kind).toBe('stopped_replying'); // el cliente ya había escrito antes
    const old = ((await admin.query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'in'`, [conv])).rows[0] as { id: string }).id;
    await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: contact, key: `message_received:${old}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: old })));
    expect((await chains(conv))[0]).toMatchObject({ status: 'active' });
    expect(await notices(IDS.carol)).toHaveLength(0);
  });

  it('un mensaje recuperado («ponerse al día») tras un paso cuenta como respuesta pero no avisa', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    await admin.query(`UPDATE agent_follow_up_chains SET last_step_sent = 1 WHERE conversation_id = $1`, [conv]);
    await new Promise((r) => setTimeout(r, 5));
    await inbound(conv, 'Mensaje de días atrás');
    const id = ((await admin.query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'in'`, [conv])).rows[0] as { id: string }).id;
    await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: contact, key: `message_received:${id}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: id, historical: true })));
    expect((await chains(conv))[0]).toMatchObject({ status: 'replied' });
    expect(await notices(IDS.carol)).toHaveLength(0);
  });

  it('un mensaje recuperado antes del primer paso también cierra la cadena en silencio', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    await new Promise((r) => setTimeout(r, 5));
    await inbound(conv, 'Mensaje de días atrás');
    const id = ((await admin.query(`SELECT id FROM messages WHERE conversation_id = $1 AND direction = 'in'`, [conv])).rows[0] as { id: string }).id;
    await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => chainSvc().onEvent(tx, { type: 'message_received', contactId: contact, key: `message_received:${id}`, channelId: channelA, conversationId: conv, kind: 'text', messageId: id, historical: true })));
    expect((await chains(conv))[0]).toMatchObject({ status: 'cancelled', ended_reason: 'client_replied_early' });
    expect(await notices(IDS.carol)).toHaveLength(0);
  });

  it('si la cadena ya había terminado sin respuesta, responder la marca «recuperada»', async () => {
    const { conv, contact } = await ready();
    await activate(conv);
    await followTick(new Date(Date.now() + 6 * MINUTE));
    await followTick(new Date(Date.now() + 90 * MINUTE));
    expect((await chains(conv))[0]).toMatchObject({ status: 'finished_no_reply' });
    await clientWrites(conv, contact, 'Perdón, recién lo veo');
    expect((await chains(conv))[0]).toMatchObject({ status: 'replied', recovered: true, replied_step: 2 });
  });
});

describe('seguimientos automáticos como cadenas', () => {
  it('el agente que responde arma una cadena automática y sus pasos pertenecen a ella', async () => {
    const { conv } = await armed();
    const [c] = await chains(conv);
    expect(c).toMatchObject({ origin: 'auto', status: 'active', total_steps: 2, last_step_sent: 0, silence_kind: 'stopped_replying', is_current: true, activated_by: null });
    const rs = await runs();
    expect(rs).toHaveLength(1);
    expect(rs[0]!['chain_id']).toBe(c!['id']);
  });

  it('con «arrancar sola» apagado el agente no arma cadenas', async () => {
    const { conv } = await armed({ cfg: { ...SEQ, auto_start: false } });
    expect(await chains(conv)).toHaveLength(0);
    expect(await runs()).toHaveLength(0);
    const cfg = await json<{ auto_start: boolean }>(await getCfg((await admin.query(`SELECT agent_id FROM agent_channels LIMIT 1`)).rows[0].agent_id as string));
    expect(cfg.auto_start).toBe(false);
  });

  it('cuando el cliente vuelve a escribir, la cadena anterior queda como historia y la nueva es la vigente', async () => {
    const { conv } = await armed({ docs: true });
    await new Promise((r) => setTimeout(r, 5));
    await inbound(conv, '¿Y atienden los sábados? Dime el horario');
    await admin.query(`UPDATE conversations SET last_inbound_at = now() WHERE id = $1`, [conv]);
    expect(await tick(new Date(Date.now() + 1000))).toBe(1);
    const cs = await chains(conv);
    expect(cs).toHaveLength(2);
    expect(cs.filter((c) => c['is_current'])).toHaveLength(1);
    expect(cs[0]).toMatchObject({ is_current: false, status: 'cancelled', ended_reason: 'superseded' });
    expect(cs[1]).toMatchObject({ is_current: true, status: 'active' });
  });
});
