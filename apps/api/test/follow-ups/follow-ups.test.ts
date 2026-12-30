// v11 S5 — Seguimientos automáticos del agente (ADR-68). Rutas cubiertas (el registro de endpoints exige que este archivo las escriba tal cual):
//   GET /v1/agents/:id/follow-ups
//   PUT /v1/agents/:id/follow-ups
//   POST /v1/agents/:id/follow-ups/files
//   DELETE /v1/agents/:id/follow-ups/files/:fileId
//   GET /v1/agents/:id/follow-ups/files/:fileId/url
//   GET /v1/send-limits
//   PUT /v1/send-limits
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, AiProviderError, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { EICAR, StorageGateway } from '../../src/modules/attachments';
import { whenParts } from '../../src/modules/appointments';
import { cumulativeMinutes, FollowUpRunnerService, FollowUpsModule, insideOfficialWindow, planParts } from '../../src/modules/follow-ups';
import { InboxModule } from '../../src/modules/inbox';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiLimitsService, AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, FollowUpsModule, InboxModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE agent_follow_up_step_templates, message_templates, agent_follow_up_chains, agent_follow_up_runs, agent_follow_up_steps, agent_follow_ups, automations, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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
const state = async (conv: string) => ((await admin.query(`SELECT * FROM ai_conversation_state WHERE conversation_id = $1`, [conv])).rows[0] ?? null) as Row | null;
const ledger = async (org = ORG_A) => (await admin.query(`SELECT * FROM ai_ledger WHERE organization_id = $1 ORDER BY created_at, id`, [org])).rows as Row[];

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
/** Una cadena ya terminada a la que atar pasos insertados a mano (los pasos siempre pertenecen a una cadena). */
async function oldChain(conv: string, agent: string): Promise<string> {
  const r = await admin.query(
    `INSERT INTO agent_follow_up_chains(id, organization_id, conversation_id, contact_id, agent_id, origin, status, total_steps, silence_kind, chain_inbound_at, ended_reason, ended_at, is_current)
     SELECT gen_random_uuid(), organization_id, id, contact_id, $2, 'auto', 'cancelled', 2, 'stopped_replying', now() - interval '60 days', 'superseded', now(), false FROM conversations WHERE id = $1 RETURNING id`,
    [conv, agent],
  );
  return r.rows[0].id as string;
}
const runner = () => app.get(FollowUpRunnerService);
/** Una pasada del motor de seguimientos «en» ese instante. */
const followTick = (at: Date, org = ORG_A) => TenantContext.run({ organizationId: org }, () => runner().runDue(at));
const put = (agent: string, body: unknown, token = T.alice) => call('PUT', `/agents/${agent}/follow-ups`, token, body);
const getCfg = (agent: string, token = T.alice) => call('GET', `/agents/${agent}/follow-ups`, token);
const runs = async () => (await admin.query(`SELECT * FROM agent_follow_up_runs ORDER BY created_at, step_position`)).rows as Row[];
const outMsgs = async (conv: string) => (await messagesOf(conv)).filter((m) => m['direction'] === 'out' && m['kind'] === 'text');
const SEQ = { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, { delay_minutes: 60, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, soy {{mi_nombre}}. ¿Sigues interesado?' }] };
interface Cfg { enabled: boolean; steps: Array<{ position: number; delay_minutes: number; mode: string; fixed_text: string | null; start_automation_id: string | null }>; variables: string[]; automations: Array<{ id: string; name: string }>; summary: { sent: number; skipped: number; cancelled: number; pending: number; reasons: Record<string, number> } }

/** El agente atiende y contesta el primer mensaje del cliente (así arma el paso 1). */
async function armed(over: { cfg?: unknown; agentPatch?: Record<string, unknown> } = {}): Promise<{ agent: string; conv: string; contact: string }> {
  const agent = await liveAgent({ ...(over.agentPatch ? { patch: over.agentPatch } : {}) });
  expect((await put(agent, over.cfg ?? SEQ)).status).toBe(200);
  const c = await mkConv();
  await inbound(c.id, '¿Tienen cita mañana?');
  expect(await tick()).toBe(1);
  expect((await aiMessages(c.id)).length).toBe(1);
  return { agent, conv: c.id, contact: c.contact };
}

describe('configuración de los seguimientos (GET y PUT)', () => {
  it('por omisión está apagado y sin pasos; trae las variables permitidas y las automatizaciones activas', async () => {
    const agent = await liveAgent();
    const r = await getCfg(agent);
    expect(r.status).toBe(200);
    const v = await json<Cfg>(r);
    expect(v).toMatchObject({ enabled: false, steps: [], variables: ['primer_nombre', 'nombre', 'empresa', 'asesor', 'fecha_cita', 'hora_cita', 'mi_nombre'], automations: [] });
    expect(v.summary).toMatchObject({ sent: 0, skipped: 0, cancelled: 0, pending: 0 });
  });

  it('guarda la secuencia entera, la devuelve en orden y deja auditoría SIN el texto', async () => {
    const agent = await liveAgent();
    const r = await put(agent, SEQ);
    expect(r.status).toBe(200);
    const v = await json<Cfg>(r);
    expect(v.enabled).toBe(true);
    expect(v.steps).toEqual([
      { position: 1, delay_minutes: 5, mode: 'ai', fixed_text: null, start_automation_id: null, files: [], templates: [] },
      { position: 2, delay_minutes: 60, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, soy {{mi_nombre}}. ¿Sigues interesado?', start_automation_id: null, files: [], templates: [] },
    ]);
    // reemplazar: queda solo lo nuevo
    const v2 = await json<Cfg>(await put(agent, { enabled: false, steps: [{ delay_minutes: 15, mode: 'ai' }] }));
    expect(v2).toMatchObject({ enabled: false, steps: [{ position: 1, delay_minutes: 15 }] });
    expect(v2.steps).toHaveLength(1);
    const audit = (await admin.query(`SELECT old_value, new_value FROM audit_logs WHERE field = 'follow_ups' ORDER BY at, id`)).rows as Row[];
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain('Sigues interesado');
  });

  it('valida en el servidor: hasta 5 pasos, de 5 minutos a 7 días, texto obligatorio con solo las variables permitidas y automatizaciones que existan', async () => {
    const agent = await liveAgent();
    const step = { delay_minutes: 10, mode: 'ai' };
    const bad: Array<[string, unknown]> = [
      ['6 pasos', { enabled: true, steps: Array.from({ length: 6 }, () => step) }],
      ['menos de 5 min', { enabled: true, steps: [{ delay_minutes: 4, mode: 'ai' }] }],
      ['más de 7 días', { enabled: true, steps: [{ delay_minutes: 10_081, mode: 'ai' }] }],
      ['texto fijo sin texto', { enabled: true, steps: [{ delay_minutes: 10, mode: 'fixed_text' }] }],
      ['texto con IA', { enabled: true, steps: [{ delay_minutes: 10, mode: 'ai', fixed_text: 'hola' }] }],
      ['sin mensaje ni automatización', { enabled: true, steps: [{ delay_minutes: 10, mode: 'none' }] }],
      ['variable no permitida', { enabled: true, steps: [{ delay_minutes: 10, mode: 'fixed_text', fixed_text: 'Tu número {{telefono}}' }] }],
      ['campo personalizado', { enabled: true, steps: [{ delay_minutes: 10, mode: 'fixed_text', fixed_text: 'Hola {{contact.ciudad}}' }] }],
      ['automatización inexistente', { enabled: true, steps: [{ delay_minutes: 10, mode: 'none', start_automation_id: '00000000-0000-4000-8000-000000000001' }] }],
      ['campo desconocido', { enabled: true, steps: [{ delay_minutes: 10, mode: 'ai', nope: 1 }] }],
    ];
    for (const [name, body] of bad) expect((await put(agent, body)).status, name).toBe(400);
    expect((await put(agent, { enabled: true, steps: Array.from({ length: 5 }, () => step) })).status).toBe(200);
  });

  it('solo el administrador de la empresa: la asesora recibe 403, sin sesión 401 y un agente de otra empresa 404', async () => {
    const agent = await liveAgent();
    expect((await getCfg(agent, T.carol)).status).toBe(403);
    expect((await put(agent, SEQ, T.carol)).status).toBe(403);
    expect((await call('GET', `/agents/${agent}/follow-ups`)).status).toBe(401);
    expect((await getCfg(agent, T.bob)).status).toBe(404);
    expect((await put(agent, SEQ, T.bob)).status).toBe(404);
    expect((await getCfg('00000000-0000-4000-8000-000000000001')).status).toBe(404);
    expect(await runs()).toEqual([]);
  });
});

describe('la cadena de seguimientos', () => {
  it('la nota del seguimiento dice lo que pasó de verdad: en cola, enviado, NO salió, y otra vez enviado si se reintenta', async () => {
    const { conv } = await armed();
    expect(await followTick(new Date(Date.now() + 6 * MINUTE))).toBe(1);
    const sent = (await outMsgs(conv))[1]!;
    const note = async () => {
      const r = await call('GET', `/conversations/${conv}/messages`, T.alice);
      expect(r.status).toBe(200);
      const items = (await json<{ items: Array<{ is_note: boolean; text: string; extra: unknown }> }>(r)).items.filter((m) => m.is_note && m.text.startsWith('Seguimiento 1'));
      expect(items).toHaveLength(1);
      expect(items[0]!.extra).toBeNull(); // los datos internos de la nota no salen por la API
      return items[0]!.text;
    };
    const set = (status: string) => admin.query(`UPDATE messages SET status = $2 WHERE id = $1`, [sent['id'], status]);
    expect(await note()).toBe('Seguimiento 1 en cola para salir. Lo preparó el agente Sofía');
    await set('failed');
    expect(await note()).toBe('Seguimiento 1 NO salió. Lo preparó el agente Sofía. El motivo está en el mensaje');
    await set('sent');
    expect(await note()).toBe('Seguimiento 1 enviado por el agente Sofía');
    // una nota de antes de este cambio (sin datos) conserva su texto
    await admin.query(`UPDATE messages SET meta = '{}', body = 'Seguimiento 1 enviado por el agente Sofía (antigua)' WHERE conversation_id = $1 AND kind = 'note' AND body LIKE 'Seguimiento 1%'`, [conv]);
    expect(await note()).toBe('Seguimiento 1 enviado por el agente Sofía (antigua)');
  });

  it('cuando el agente responde se programa el paso 1; llega su hora y la IA lo envía como mensaje «ai» (no humano), con nota interna, crédito «follow_up» y el paso 2 armado desde ese envío', async () => {
    const { agent, conv } = await armed();
    const r1 = await runs();
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ agent_id: agent, conversation_id: conv, step_position: 1, status: 'pending' });
    const t0 = new Date();
    // todavía no toca
    expect(await followTick(new Date(t0.getTime() + 2 * MINUTE))).toBe(0);
    expect(await outMsgs(conv)).toHaveLength(1);
    // toca el paso 1
    const t1 = new Date(t0.getTime() + 6 * MINUTE);
    expect(await followTick(t1)).toBe(1);
    const out = await outMsgs(conv);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ sender_type: 'ai', status: 'queued', body: 'Con gusto te ayudo' });
    expect(out[1]!['meta']).toMatchObject({ agent_id: agent, follow_up: 1 });
    expect((await ledger()).some((l) => l['kind'] === 'follow_up')).toBe(true);
    expect((await messagesOf(conv)).some((m) => m['kind'] === 'note' && String(m['body']).includes('Seguimiento 1 en cola para salir. Lo preparó el agente Sofía'))).toBe(true);
    const r2 = await runs();
    expect(r2.map((x) => [x['step_position'], x['status']])).toEqual([[1, 'sent'], [2, 'pending']]);
    // el paso 2 (texto fijo con variables) sale 60 min después del envío del paso 1
    expect(await followTick(new Date(t1.getTime() + 30 * MINUTE))).toBe(0);
    expect(await followTick(new Date(t1.getTime() + 61 * MINUTE))).toBe(1);
    const out2 = await outMsgs(conv);
    expect(out2).toHaveLength(3);
    expect(String(out2[2]!['body'])).toBe('Hola Cliente, soy Sofía. ¿Sigues interesado?');
    expect((await runs()).map((x) => [x['step_position'], x['status']])).toEqual([[1, 'sent'], [2, 'sent']]);
    // no cuenta como respuesta humana
    expect((await messagesOf(conv)).filter((m) => m['sender_type'] === 'human')).toEqual([]);
    // fin de la secuencia: nada más
    expect(await followTick(new Date(t1.getTime() + 600 * MINUTE))).toBe(0);
  });

  it('el cliente responde antes de que toque: el paso se cancela («client_replied») y no se arma otro', async () => {
    const { conv } = await armed();
    await inbound(conv, 'Sí, mañana a las 10', { at: new Date(Date.now() + 1000) });
    await admin.query(`UPDATE conversations SET last_inbound_at = now() + interval '1 second' WHERE id = $1`, [conv]);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => [x['step_position'], x['status'], x['reason']])).toEqual([[1, 'cancelled', 'client_replied']]);
    expect(await outMsgs(conv)).toHaveLength(1);
  });

  it('una persona que escribe, que pausa al agente, que finaliza o que cambia el dueño cancela el paso con su motivo', async () => {
    const cases: Array<[string, string, (conv: string) => Promise<void>]> = [
      ['human_intervened', 'persona escribe', async (c) => { await humanReply(c, 'Hola, yo te atiendo'); }],
      ['agent_stopped', 'pausa al agente', async (c) => { expect((await call('POST', `/conversations/${c}/ai/pause`, T.alice)).status).toBe(200); }],
      ['conversation_closed', 'finaliza', async (c) => { await admin.query(`UPDATE conversations SET status = 'closed', closed_at = now() WHERE id = $1`, [c]); }],
      ['owner_changed', 'cambia el dueño', async (c) => { await admin.query(`UPDATE conversations SET owner_id = $2, assigned_at = now(), status = 'working' WHERE id = $1`, [c, IDS.alice]); }],
      ['consent_revoked', 'revoca consentimiento', async (c) => { await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = (SELECT contact_id FROM conversations WHERE id = $1)`, [c]); }],
    ];
    for (const [reason, label, act] of cases) {
      await seed();
      app.get(OrgDirectoryService).invalidate();
      T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
      const { conv } = await armed();
      await act(conv);
      const before = (await outMsgs(conv)).length;
      expect(await followTick(new Date(Date.now() + 10 * MINUTE)), label).toBe(1);
      expect((await runs()).map((x) => [x['status'], x['reason']]), label).toEqual([['cancelled', reason]]);
      expect((await outMsgs(conv)).length, label).toBe(before);
    }
  }, 120_000);

  it('apagar el escenario, quitar el paso o apagar al agente cancela lo que estaba programado', async () => {
    const a = await armed();
    expect((await put(a.agent, { enabled: false, steps: SEQ.steps })).status).toBe(200);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => x['reason'])).toEqual(['disabled']);
    await seed();
    app.get(OrgDirectoryService).invalidate();
    T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
    const b = await armed();
    expect((await put(b.agent, { enabled: true, steps: [] })).status).toBe(200);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => x['reason'])).toEqual(['step_removed']);
    await seed();
    app.get(OrgDirectoryService).invalidate();
    T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
    const c = await armed();
    expect((await call('PATCH', `/agents/${c.agent}`, T.alice, { active: false })).status).toBe(200);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => x['reason'])).toEqual(['agent_unavailable']);
  });

  it('fuera de las 24 h de WhatsApp oficial no se envía texto libre: el paso se omite («window_closed») y la cadena termina', async () => {
    const { conv } = await armed();
    expect(await followTick(new Date(Date.now() + 30 * 3_600_000))).toBe(1);
    expect((await runs()).map((x) => [x['step_position'], x['status'], x['reason']])).toEqual([[1, 'skipped', 'window_closed']]);
    expect(await outMsgs(conv)).toHaveLength(1);
  });

  it('sin créditos el paso se omite («no_credits»), no se cobra nada, la cadena termina y el agente NO se pausa', async () => {
    const { conv } = await armed();
    await admin.query(`UPDATE ai_wallets SET balance_cache = 0 WHERE organization_id = $1`, [ORG_A]);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => [x['status'], x['reason']])).toEqual([['skipped', 'no_credits']]);
    expect((await ledger()).filter((l) => l['kind'] === 'follow_up')).toEqual([]);
    expect(await state(conv)).toMatchObject({ status: 'active' });
  });

  it('el tope de 200 envíos de seguimiento al día por empresa: llegado, el paso se omite («daily_limit»)', async () => {
    const { agent, conv } = await armed();
    await admin.query(`INSERT INTO agent_follow_up_runs(id, organization_id, agent_id, conversation_id, chain_id, chain_inbound_at, anchor_at, step_position, due_at, status, processed_at) SELECT gen_random_uuid(), $1, $2, $3, $4, now() - (g || ' days')::interval - interval '30 days', now(), 1, now(), 'sent', now() FROM generate_series(1, 200) g`, [ORG_A, agent, conv, await oldChain(conv, agent)]);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    const mine = (await runs()).find((x) => x['status'] === 'skipped');
    expect(mine).toMatchObject({ reason: 'daily_limit' });
  });

  it('el Súper Admin puede cambiar el tope de seguimientos: con 5 envíos ya hechos y un tope de 5, el paso se omite («daily_limit»)', async () => {
    const { agent, conv } = await armed();
    await admin.query(`INSERT INTO agent_follow_up_runs(id, organization_id, agent_id, conversation_id, chain_id, chain_inbound_at, anchor_at, step_position, due_at, status, processed_at) SELECT gen_random_uuid(), $1, $2, $3, $4, now() - (g || ' days')::interval - interval '30 days', now(), 1, now(), 'sent', now() FROM generate_series(1, 5) g`, [ORG_A, agent, conv, await oldChain(conv, agent)]);
    await admin.query('UPDATE ai_limits SET follow_ups_per_day = 5');
    app.get(AiLimitsService).invalidate();
    expect(await followTick(new Date(Date.now() + 10 * MINUTE))).toBe(1);
    expect((await runs()).find((x) => x['status'] === 'skipped')).toMatchObject({ reason: 'daily_limit' });
  });

  it('un mensaje del cliente gana UNA cadena: terminada la secuencia no se rearma sola, y tras otro mensaje del cliente con respuesta del agente nace una nueva (la anterior pendiente queda reemplazada)', async () => {
    const { conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'fixed_text', fixed_text: 'Seguimos por aquí' }] } });
    const t1 = new Date(Date.now() + 6 * MINUTE);
    expect(await followTick(t1)).toBe(1);
    expect((await runs()).map((x) => x['status'])).toEqual(['sent']);
    // otra respuesta del agente al MISMO mensaje del cliente no arma otra cadena
    await tick(new Date(t1.getTime() + MINUTE));
    expect(await runs()).toHaveLength(1);
    // el cliente vuelve a escribir y el agente contesta: cadena nueva
    await admin.query(`UPDATE ai_conversation_state SET unsupported_streak = 0 WHERE conversation_id = $1`, [conv]); // el agente de prueba no tiene documentos: sin esto, dos respuestas «sin respaldo» lo pasan a una persona
    await inbound(conv, 'Una duda más', { at: new Date(Date.now() + 30_000) });
    await admin.query(`UPDATE conversations SET last_inbound_at = now() + interval '30 seconds' WHERE id = $1`, [conv]);
    expect(await tick(new Date(Date.now() + 40_000))).toBe(1);
    const all = await runs();
    expect(all).toHaveLength(2);
    expect(all.map((x) => x['status'])).toEqual(['sent', 'pending']);
    // y solo hay UN paso pendiente por conversación (índice único parcial)
    await expect(admin.query(`INSERT INTO agent_follow_up_runs(id, organization_id, agent_id, conversation_id, chain_id, chain_inbound_at, anchor_at, step_position, due_at, status) SELECT gen_random_uuid(), organization_id, agent_id, conversation_id, chain_id, now(), now(), 1, now(), 'pending' FROM agent_follow_up_runs WHERE status = 'pending' LIMIT 1`)).rejects.toThrow(/agent_follow_up_runs_one_pending_uq/);
  });

  it('un paso puede iniciar una automatización activa de la empresa (sin mensaje); si no está activa, queda dicho en la nota y el seguimiento igual se resuelve', async () => {
    const agent = await liveAgent();
    const created = await call('POST', '/automations', T.alice, { name: 'Bienvenida', trigger: { type: 'contact_created', filter: {} }, conditions: [], actions: [{ type: 'create_task', title: 'Llamar al cliente', due_in_hours: 24, assignee: 'owner' }] });
    expect(created.status).toBe(201);
    const autoId = (await json<{ id: string }>(created)).id;
    expect((await call('POST', `/automations/${autoId}/activate`, T.alice)).status).toBe(200);
    expect(((await json<Cfg>(await getCfg(agent))).automations).map((a) => a.id)).toEqual([autoId]);
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'none', start_automation_id: autoId }] })).status).toBe(200);
    const c = await mkConv();
    await inbound(c.id, 'Hola');
    expect(await tick()).toBe(1);
    expect(await followTick(new Date(Date.now() + 6 * MINUTE))).toBe(1);
    expect((await runs()).map((x) => [x['status'], x['reason']])).toEqual([['sent', null]]);
    expect(await outMsgs(c.id)).toHaveLength(1); // solo la respuesta del agente: el paso no mandó mensaje
    expect((await admin.query(`SELECT 1 FROM automation_runs WHERE automation_id = $1`, [autoId])).rows).toHaveLength(1);
    expect((await messagesOf(c.id)).some((m) => m['kind'] === 'note' && String(m['body']).includes('se inició «Bienvenida»'))).toBe(true);
  });

  it('aislamiento A↔B: la pasada de la empresa B no toca lo de A', async () => {
    const { conv } = await armed();
    expect(await followTick(new Date(Date.now() + 10 * MINUTE), ORG_B)).toBe(0);
    expect((await runs()).map((x) => x['status'])).toEqual(['pending']);
    expect(await outMsgs(conv)).toHaveLength(1);
    expect(await followTick(new Date(Date.now() + 10 * MINUTE), ORG_A)).toBe(1);
  });

  it('si el modelo falla de forma pasajera el paso se reintenta; si falla de otro modo se omite («ai_unavailable») y sigue el siguiente', async () => {
    await armed();
    ai.failNext(new AiProviderError('boom', false));
    const t = new Date(Date.now() + 6 * MINUTE);
    expect(await followTick(t)).toBe(1);
    const r = await runs();
    expect(r.map((x) => [x['step_position'], x['status'], x['reason']])).toEqual([[1, 'skipped', 'ai_unavailable'], [2, 'pending', null]]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════ v15 — archivos en los pasos de texto fijo
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 5)]);
const PDF_BYTES = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(600, 7)]);
// Un OGG con cabecera Opus (como una nota de voz real): así no pasa por la conversión a OGG/Opus
const OPUS_HEAD = Buffer.alloc(19); // OpusHead válida para WhatsApp: versión 1, un canal, 48 kHz, familia 0
OPUS_HEAD.write('OpusHead', 0, 'latin1');
OPUS_HEAD[8] = 1;
OPUS_HEAD[9] = 1;
OPUS_HEAD.writeUInt32LE(48000, 12);
const OGG_BYTES = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(20, 0), OPUS_HEAD, Buffer.alloc(380, 3)]);
const MP4_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(400, 1)]);

interface FileView { id: string; kind: string; mime_type: string; filename: string; size_bytes: number; scan_status: string; step_position: number | null; sort_order: number }
interface FilesCfg {
  enabled: boolean;
  steps: Array<{ position: number; delay_minutes: number; mode: string; files: FileView[] }>;
  loose_files: FileView[];
  files_storage: { files: number; bytes: number; available: boolean; limits: { max_per_step: number; max_mb: Record<string, number> } };
  channels: { official: boolean; qr: boolean; ghl: boolean };
}
const upload = (agent: string, bytes: Buffer, mime: string, filename = 'archivo', token: string | null = T.alice) =>
  fetch(`${base}/agents/${agent}/follow-ups/files`, { method: 'POST', headers: { 'content-type': mime, 'x-filename': encodeURIComponent(filename), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: bytes });
const upOk = async (agent: string, bytes: Buffer, mime: string, filename = 'archivo'): Promise<FileView> => {
  const r = await upload(agent, bytes, mime, filename);
  expect(r.status, await r.clone().text()).toBe(201);
  return json<FileView>(r);
};
const fileStep = (files: string[], delay = 5) => ({ delay_minutes: delay, mode: 'fixed_text', fixed_text: 'Te dejo el catálogo, {{primer_nombre}}', file_ids: files });
const storage = () => app.get(StorageGateway);
const filesTable = async () => (await admin.query(`SELECT * FROM agent_follow_up_files ORDER BY created_at, id`)).rows as Row[];
const filesOfConv = async (conv: string) => (await messagesOf(conv)).filter((m) => m['direction'] === 'out' && m['kind'] !== 'note' && m['sender_type'] === 'automation');
const qrChannel = async (): Promise<string> => (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'evolution', 'QR') RETURNING id`, [ORG_A])).rows[0].id as string;
const ghlChannel = async (): Promise<string> => (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'ghl', 'GHL') RETURNING id`, [ORG_A])).rows[0].id as string;

describe('reglas puras de los archivos de un paso (v15)', () => {
  it('la espera acumulada decide la ventana de 24 h de WhatsApp oficial: con 24 h justas ya está fuera', () => {
    expect(cumulativeMinutes([5, 60, 1500])).toEqual([5, 65, 1565]);
    expect(insideOfficialWindow(1439)).toBe(true);
    expect(insideOfficialWindow(1440)).toBe(false);
  });

  it('el texto va de pie del primer archivo si es imagen, video o documento; si es audio, en un mensaje aparte ANTES; los demás archivos no llevan pie', () => {
    expect(planParts('Hola', [])).toEqual([{ type: 'text', body: 'Hola' }]);
    expect(planParts('Hola', [{ id: 'a', kind: 'image' }, { id: 'b', kind: 'document' }])).toEqual([{ type: 'file', fileId: 'a', kind: 'image', caption: 'Hola' }, { type: 'file', fileId: 'b', kind: 'document', caption: null }]);
    expect(planParts('Hola', [{ id: 'a', kind: 'audio' }, { id: 'b', kind: 'image' }])).toEqual([{ type: 'text', body: 'Hola' }, { type: 'file', fileId: 'a', kind: 'audio', caption: null }, { type: 'file', fileId: 'b', kind: 'image', caption: null }]);
  });
});

describe('archivos de los pasos: subir, asignar y quitar (v15)', () => {
  it('subir deja el archivo «sin asignar» (sin la clave del almacenamiento), listo con su revisión; asignarlo al guardar lo pone en su paso y orden; quitarlo lo vence y la tarea borra el objeto', async () => {
    const agent = await liveAgent();
    const a = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'catalogo.jpg');
    const b = await upOk(agent, PDF_BYTES, 'application/pdf', 'precios.pdf');
    expect(a).toMatchObject({ kind: 'image', mime_type: 'image/jpeg', filename: 'catalogo.jpg', size_bytes: JPEG_BYTES.length, step_position: null });
    expect(['clean', 'skipped']).toContain(a.scan_status);
    expect(JSON.stringify(a)).not.toContain('org/'); // nunca la clave del almacenamiento
    const loose = await json<FilesCfg>(await getCfg(agent));
    expect(loose.loose_files.map((f) => f.id).sort()).toEqual([a.id, b.id].sort());
    expect(loose.files_storage).toMatchObject({ files: 2, bytes: JPEG_BYTES.length + PDF_BYTES.length, available: true });
    expect(loose.channels).toEqual({ official: true, qr: false, ghl: false });
    // asignar: el orden del paso es el de `file_ids`
    const saved = await put(agent, { enabled: true, steps: [fileStep([b.id, a.id])] });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const cfg = await json<FilesCfg>(saved);
    expect(cfg.steps[0]!.files.map((f) => [f.filename, f.sort_order, f.step_position])).toEqual([['precios.pdf', 0, 1], ['catalogo.jpg', 1, 1]]);
    expect(cfg.loose_files).toEqual([]);
    // guardar otra vez sin uno de ellos lo quita del paso: vence y se borra del almacenamiento
    const keyOfB = ((await filesTable()).find((r) => r['id'] === b.id)!['storage_key']) as string;
    expect((await put(agent, { enabled: true, steps: [fileStep([a.id])] })).status).toBe(200);
    expect((await filesTable()).find((r) => r['id'] === b.id)).toMatchObject({ state: 'expired' });
    expect(await TenantContext.run({ organizationId: ORG_A }, () => runner().cleanupFiles(new Date()))).toBe(1);
    expect((await filesTable()).find((r) => r['id'] === b.id)).toMatchObject({ state: 'expired', storage_key: null });
    await expect(TenantContext.run({ organizationId: ORG_A }, () => storage().get(keyOfB))).rejects.toThrow();
    // quitar con la X
    const del = await call('DELETE', `/agents/${agent}/follow-ups/files/${a.id}`, T.alice);
    expect(del.status).toBe(200);
    expect((await json<FilesCfg>(del)).steps[0]!.files).toEqual([]);
    expect((await call('DELETE', `/agents/${agent}/follow-ups/files/${a.id}`, T.alice)).status).toBe(404);
  });

  it('el archivo vive bajo la empresa y la secuencia, y la previsualización es una URL firmada que solo da el administrador', async () => {
    const agent = await liveAgent();
    const a = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'foto.jpg');
    const row = (await filesTable()).find((r) => r['id'] === a.id)!;
    expect(String(row['storage_key'])).toMatch(new RegExp(`^org/${ORG_A}/follow-ups/[0-9a-f-]{36}/${a.id}$`));
    const r = await call('GET', `/agents/${agent}/follow-ups/files/${a.id}/url`, T.alice);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const u = await json<{ url: string; expires_at: string; kind: string; mime_type: string; filename: string }>(r);
    expect(u).toMatchObject({ kind: 'image', mime_type: 'image/jpeg', filename: 'foto.jpg' });
    expect(typeof u.url).toBe('string');
  });

  it('validaciones al subir: el tipo se decide por el CONTENIDO (un PNG que dice ser JPEG no pasa), tipos que no se envían, archivo vacío y tamaño por tipo con un mensaje claro', async () => {
    const agent = await liveAgent();
    expect((await upload(agent, PNG_BYTES, 'image/jpeg')).status).toBe(422); // el contenido no corresponde al tipo
    expect((await upload(agent, Buffer.from('MZ'), 'application/x-msdownload')).status).toBe(415);
    expect((await upload(agent, Buffer.alloc(0), 'image/jpeg')).status).toBe(400);
    const big = Buffer.concat([MP4_BYTES, Buffer.alloc(17 * 1024 * 1024)]);
    const r = await upload(agent, big, 'video/mp4');
    expect(r.status).toBe(413);
    const err = await json<{ error: { code: string; message: string } }>(r);
    expect(err.error.code).toBe('ATTACHMENT_TOO_LARGE');
    expect(err.error.message).toMatch(/El video pesa 17 MB; WhatsApp permite hasta 16 MB/);
    expect((await filesTable()).length).toBe(0); // nada se guardó
  });

  it('un archivo con virus no se guarda (422) y no deja rastro', async () => {
    const agent = await liveAgent();
    const r = await upload(agent, Buffer.from(EICAR, 'latin1'), 'application/pdf');
    expect([422]).toContain(r.status);
    expect((await filesTable()).length).toBe(0);
  });

  it('en un paso: hasta 3 archivos, solo con texto fijo, cada archivo en un solo paso, de ESTE agente y sin vencer', async () => {
    const agent = await liveAgent();
    const other = await liveAgent({ channel: await qrChannel(), name: 'Sofía QR' });
    const f = [await upOk(agent, JPEG_BYTES, 'image/jpeg', '1.jpg'), await upOk(agent, JPEG_BYTES, 'image/jpeg', '2.jpg'), await upOk(agent, JPEG_BYTES, 'image/jpeg', '3.jpg'), await upOk(agent, JPEG_BYTES, 'image/jpeg', '4.jpg')];
    expect((await put(agent, { enabled: true, steps: [fileStep(f.map((x) => x.id))] })).status).toBe(400); // más de 3
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', file_ids: [f[0]!.id] }] })).status).toBe(400); // la IA no elige archivos
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'none', start_automation_id: null, file_ids: [f[0]!.id] }] })).status).toBe(400);
    expect((await put(agent, { enabled: true, steps: [fileStep([f[0]!.id]), fileStep([f[0]!.id])] })).status).toBe(400); // repetido
    const foreign = await upOk(other, JPEG_BYTES, 'image/jpeg', 'otro.jpg');
    expect((await put(agent, { enabled: true, steps: [fileStep([foreign.id])] })).status).toBe(400); // de otro agente
    await call('DELETE', `/agents/${agent}/follow-ups/files/${f[3]!.id}`, T.alice);
    expect((await put(agent, { enabled: true, steps: [fileStep([f[3]!.id])] })).status).toBe(400); // vencido
    expect((await put(agent, { enabled: true, steps: [fileStep([f[0]!.id, f[1]!.id, f[2]!.id])] })).status).toBe(200);
  });

  it('ventana de 24 h de WhatsApp OFICIAL (validada en el servidor): un paso con archivos que cae pasadas 24 h de espera acumulada se rechaza; por QR no hay ventana; por GoHighLevel no hay archivos', async () => {
    const official = await liveAgent();
    const f = await upOk(official, JPEG_BYTES, 'image/jpeg', 'a.jpg');
    // 5 min + 1500 min = 1505 ≥ 1440
    const out = await put(official, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, fileStep([f.id], 1500)] });
    expect(out.status).toBe(409);
    expect(JSON.stringify(await out.json())).toContain('FOLLOW_UP_FILES_OUTSIDE_WINDOW');
    expect((await put(official, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, fileStep([f.id], 1000)] })).status).toBe(200); // 1005 min: dentro
    // por QR no hay ventana: el mismo paso lejano sí se acepta
    const qr = await liveAgent({ channel: await qrChannel(), name: 'Sofía QR' });
    const g = await upOk(qr, JPEG_BYTES, 'image/jpeg', 'b.jpg');
    expect((await put(qr, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, fileStep([g.id], 5000)] })).status).toBe(200);
    // GoHighLevel: ni subir
    const ghl = await liveAgent({ channel: await ghlChannel(), name: 'Sofía GHL' });
    const r = await upload(ghl, JPEG_BYTES, 'image/jpeg', 'c.jpg');
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toContain('FOLLOW_UP_FILES_GHL');
  });

  it('A↔B y permisos: solo el administrador; otra empresa no ve, ni sube, ni quita, ni usa archivos ajenos (404); el asesor 403; sin sesión 401', async () => {
    const agent = await liveAgent();
    const a = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'a.jpg');
    const urls = [`/agents/${agent}/follow-ups/files/${a.id}/url`, `/agents/${agent}/follow-ups/files/${a.id}`];
    expect((await call('GET', urls[0]!, T.bob)).status).toBe(404);
    expect((await call('DELETE', urls[1]!, T.bob)).status).toBe(404);
    expect((await upload(agent, JPEG_BYTES, 'image/jpeg', 'x.jpg', T.bob)).status).toBe(404);
    expect((await call('GET', urls[0]!, T.carol)).status).toBe(403);
    expect((await call('DELETE', urls[1]!, T.carol)).status).toBe(403);
    expect((await upload(agent, JPEG_BYTES, 'image/jpeg', 'x.jpg', T.carol)).status).toBe(403);
    expect((await call('GET', urls[0]!)).status).toBe(401);
    expect((await upload(agent, JPEG_BYTES, 'image/jpeg', 'x.jpg', null)).status).toBe(401);
    // un archivo de A en el agente de B no se puede usar
    const bobAgent = ((await (await call('POST', '/agents', T.bob, { name: 'Beto IA' })).json()) as { id: string }).id;
    expect((await put(bobAgent, { enabled: true, steps: [fileStep([a.id])] }, T.bob)).status).toBe(400);
    expect((await filesTable()).filter((r) => r['organization_id'] === ORG_B)).toEqual([]);
  });

  it('la auditoría guarda solo nombre, tipo y tamaño (nunca el contenido)', async () => {
    const agent = await liveAgent();
    const a = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'catalogo.jpg');
    const rows = (await admin.query(`SELECT field, new_value FROM audit_logs WHERE entity_id = $1 AND field = 'follow_up_file_added'`, [agent])).rows as Array<{ new_value: Record<string, unknown> }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.new_value).toEqual({ kind: 'image', size_bytes: JPEG_BYTES.length, name: 'catalogo.jpg' });
    expect(JSON.stringify(rows)).not.toContain(a.id);
  });

  it('limpieza: lo subido hace más de 24 h y sin asignar vence, y los archivos de un agente borrado también; el objeto se borra del almacenamiento', async () => {
    const agent = await liveAgent();
    const stale = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'viejo.jpg');
    const fresh = await upOk(agent, JPEG_BYTES, 'image/jpeg', 'nuevo.jpg');
    await admin.query(`UPDATE agent_follow_up_files SET created_at = now() - interval '25 hours' WHERE id = $1`, [stale.id]);
    expect(await TenantContext.run({ organizationId: ORG_A }, () => runner().cleanupFiles(new Date()))).toBe(1);
    expect((await filesTable()).map((r) => [r['filename'], r['state'], r['storage_key'] === null])).toEqual([['viejo.jpg', 'expired', true], ['nuevo.jpg', 'ready', false]]);
    expect((await call('DELETE', `/agents/${agent}`, T.alice)).status).toBeLessThan(300);
    expect(await TenantContext.run({ organizationId: ORG_A }, () => runner().cleanupFiles(new Date()))).toBe(1);
    expect((await filesTable()).find((r) => r['id'] === fresh.id)).toMatchObject({ state: 'expired', storage_key: null });
  });
});

describe('el envío de los pasos con archivos (v15)', () => {
  const filesCfg = (files: string[], delay = 5) => ({ enabled: true, steps: [fileStep(files, delay)] });

  async function armedWithFiles(kinds: Array<[Buffer, string, string]>, opts: { channel?: string } = {}): Promise<{ agent: string; conv: string; files: FileView[] }> {
    const agent = await liveAgent(opts.channel ? { channel: opts.channel, name: 'Sofía QR' } : {});
    const files: FileView[] = [];
    for (const [bytes, mime, name] of kinds) files.push(await upOk(agent, bytes, mime, name));
    expect((await put(agent, filesCfg(files.map((f) => f.id)))).status).toBe(200);
    const c = await mkConv();
    if (opts.channel) await admin.query(`UPDATE conversations SET channel_account_id = $2 WHERE id = $1`, [c.id, opts.channel]);
    await inbound(c.id, '¿Tienen catálogo?');
    await tick();
    expect((await aiMessages(c.id)).length).toBe(1);
    return { agent, conv: c.id, files };
  }

  it('sale en orden y uno por mensaje: el texto de pie del primer archivo (imagen), el siguiente sin pie, mensajes automáticos con su propia copia del archivo; no cuenta como respuesta humana', async () => {
    const { agent, conv, files } = await armedWithFiles([[JPEG_BYTES, 'image/jpeg', 'catalogo.jpg'], [PDF_BYTES, 'application/pdf', 'precios.pdf']]);
    expect(await followTick(new Date(Date.now() + 6 * MINUTE))).toBe(1);
    const sent = await filesOfConv(conv);
    expect(sent.map((m) => [m['kind'], m['body'], m['status'], m['sender_type']])).toEqual([['image', 'Te dejo el catálogo, Cliente', 'queued', 'automation'], ['document', null, 'queued', 'automation']]);
    expect(sent[0]!['meta']).toMatchObject({ agent_id: agent, follow_up: 1 });
    const atts = (await admin.query(`SELECT a.*, m.kind AS mkind FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.conversation_id = $1 AND a.direction = 'out' ORDER BY m.sent_at`, [conv])).rows as Row[];
    expect(atts.map((a) => [a['mkind'], a['filename'], a['state']])).toEqual([['image', 'catalogo.jpg', 'ready'], ['document', 'precios.pdf', 'ready']]);
    // cada envío tiene su COPIA: otra clave que la del archivo del paso (quitar el archivo después no rompe lo enviado)
    const sources = new Set((await filesTable()).map((r) => r['storage_key']));
    for (const a of atts) expect(sources.has(a['storage_key'])).toBe(false);
    expect((await filesTable()).map((r) => r['id']).sort()).toEqual(files.map((f) => f.id).sort());
    expect((await messagesOf(conv)).some((m) => m['kind'] === 'note' && String(m['body']).includes('Seguimiento 1 en cola para salir. Lo preparó el agente Sofía con 2 archivos'))).toBe(true);
    expect((await messagesOf(conv)).filter((m) => m['sender_type'] === 'human')).toEqual([]);
    expect((await runs()).map((r) => [r['step_position'], r['status']])).toEqual([[1, 'sent']]);
  });

  it('con un audio primero, el texto sale en un mensaje aparte ANTES y luego cada archivo sin pie', async () => {
    const { conv } = await armedWithFiles([[OGG_BYTES, 'audio/ogg', 'saludo.ogg'], [JPEG_BYTES, 'image/jpeg', 'foto.jpg']]);
    await followTick(new Date(Date.now() + 6 * MINUTE));
    const sent = await filesOfConv(conv);
    expect(sent.map((m) => [m['kind'], m['body']])).toEqual([['text', 'Te dejo el catálogo, Cliente'], ['audio', null], ['image', null]]);
  });

  it('por QR el archivo sale aunque hayan pasado más de 24 h (no hay ventana)', async () => {
    const qr = await qrChannel();
    const { agent, conv } = await armedWithFiles([[JPEG_BYTES, 'image/jpeg', 'foto.jpg']], { channel: qr });
    await followTick(new Date(Date.now() + 6 * MINUTE));
    expect((await filesOfConv(conv)).map((m) => m['kind'])).toEqual(['image']);
    expect(agent).toBeTruthy();
  });

  it('un archivo con virus al momento de enviar (se revisa de nuevo) deja el paso omitido con su motivo y una nota, y NO se envía nada ni los pasos siguientes', async () => {
    const agent = await liveAgent();
    const f = await upOk(agent, PDF_BYTES, 'application/pdf', 'precios.pdf');
    expect((await put(agent, { enabled: true, steps: [fileStep([f.id]), { delay_minutes: 10, mode: 'fixed_text', fixed_text: 'Segundo paso' }] })).status).toBe(200);
    const c = await mkConv();
    await inbound(c.id, '¿Precios?');
    await tick();
    const key = ((await filesTable())[0]!['storage_key']) as string;
    await TenantContext.run({ organizationId: ORG_A }, () => storage().put(key, Buffer.from(EICAR, 'latin1'), 'application/pdf')); // el objeto guardado quedó infectado
    expect(await followTick(new Date(Date.now() + 6 * MINUTE))).toBe(1);
    expect((await runs()).map((r) => [r['step_position'], r['status'], r['reason']])).toEqual([[1, 'skipped', 'attachment_infected']]); // ningún paso 2
    expect(await filesOfConv(c.id)).toEqual([]);
    expect((await messagesOf(c.id)).some((m) => m['kind'] === 'note' && String(m['body']).includes('no se envió: el antivirus bloqueó uno de sus archivos'))).toBe(true);
    expect(await followTick(new Date(Date.now() + 120 * MINUTE))).toBe(0);
  });

  it('un archivo que falta en el almacenamiento omite el paso («attachment_unavailable») y termina la cadena', async () => {
    const { conv } = await armedWithFiles([[JPEG_BYTES, 'image/jpeg', 'foto.jpg']]);
    const key = ((await filesTable())[0]!['storage_key']) as string;
    await TenantContext.run({ organizationId: ORG_A }, () => storage().delete(key));
    await followTick(new Date(Date.now() + 6 * MINUTE));
    expect((await runs()).map((r) => [r['status'], r['reason']])).toEqual([['skipped', 'attachment_unavailable']]);
    expect(await filesOfConv(conv)).toEqual([]);
  });

  it('si el cliente responde antes de que toque, no sale nada y no queda ninguna copia suelta', async () => {
    const { conv } = await armedWithFiles([[JPEG_BYTES, 'image/jpeg', 'foto.jpg']]);
    await inbound(conv, 'Ya vi, gracias', { at: new Date(Date.now() + 1000) });
    await admin.query(`UPDATE conversations SET last_inbound_at = now() + interval '1 second' WHERE id = $1`, [conv]);
    await followTick(new Date(Date.now() + 10 * MINUTE));
    expect((await runs()).map((r) => [r['status'], r['reason']])).toEqual([['cancelled', 'client_replied']]);
    expect(await filesOfConv(conv)).toEqual([]);
    expect((await admin.query(`SELECT count(*)::int AS n FROM message_attachments WHERE conversation_id = $1 AND direction = 'out'`, [conv])).rows[0].n).toBe(0);
  });

  it('una persona que interviene cancela el paso con archivos', async () => {
    const { conv } = await armedWithFiles([[JPEG_BYTES, 'image/jpeg', 'foto.jpg']]);
    await humanReply(conv, 'Hola, yo te atiendo');
    await followTick(new Date(Date.now() + 10 * MINUTE));
    expect((await runs()).map((r) => [r['status'], r['reason']])).toEqual([[ 'cancelled', 'human_intervened']]);
    expect(await filesOfConv(conv)).toEqual([]);
  });
});

// ADR-94: plantilla aprobada de respaldo cuando el paso cae fuera de la ventana de 24 h
describe('plantillas de respaldo en los pasos (ADR-94)', () => {
  async function mkTemplate(channel: string, over: { org?: string; name?: string; status?: string; sendable?: boolean; body?: string; keys?: string[] } = {}): Promise<string> {
    const org = over.org ?? ORG_A;
    const body = over.body ?? 'Hola {{1}}, ¿seguimos con tu inscripción?';
    const keys = over.keys ?? ['1'];
    const components = { header: null, body: { text: body, examples: {} }, footer: null, buttons: [], unsupported: [] };
    const variables = keys.map((k) => ({ id: `body:${k}`, part: 'body', key: k, buttonIndex: null, example: null }));
    const r = await admin.query(
      `INSERT INTO message_templates(id, organization_id, channel_account_id, external_id, name, language, category, status, parameter_format, components, body_text, variables, sendable, synced_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'es', 'marketing', $5, 'positional', $6, $7, $8, $9, now()) RETURNING id`,
      [org, channel, `ext-${over.name ?? 'retomar'}-${channel.slice(0, 6)}`, over.name ?? 'retomar', over.status ?? 'approved', JSON.stringify(components), body, JSON.stringify(variables), over.sendable ?? true],
    );
    return r.rows[0].id as string;
  }
  const withTemplate = (channel: string, template: string, over: Record<string, unknown> = {}) => ({ channel_id: channel, template_id: template, params: { 'body:1': '{{primer_nombre}}' }, ...over });
  const closeWindow = (conv: string) => admin.query(`UPDATE conversations SET last_inbound_at = now() - interval '25 hours' WHERE id = $1`, [conv]);
  const templateMsgs = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'template');
  const statuses = async () => (await runs()).map((x) => [x['step_position'], x['status'], x['reason']]);
  const soon = () => new Date(Date.now() + 6 * MINUTE);
  interface TplView { template_channels: Array<{ id: string; via: string; templates: Array<{ id: string; name: string }> }>; steps: Array<{ templates: Array<{ channel_id: string; template_id: string; name: string; available: boolean; params: Record<string, string> }> }> }

  it('GET ofrece las plantillas aprobadas de las conexiones del agente; PUT las guarda y la auditoría no lleva sus datos', async () => {
    const agent = await liveAgent();
    const tpl = await mkTemplate(channelA);
    await mkTemplate(channelA, { name: 'en_revision', status: 'pending', sendable: false });
    await mkTemplate(channelB, { org: ORG_B, name: 'de_b' });
    const before = await json<TplView>(await getCfg(agent));
    expect(before.template_channels).toMatchObject([{ id: channelA, via: 'official', templates: [{ id: tpl, name: 'retomar' }] }]);
    expect(before.template_channels[0]!.templates).toHaveLength(1);
    const r = await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl, { params: { 'body:1': 'Secreto de {{primer_nombre}}' } })] }] });
    expect(r.status).toBe(200);
    expect((await json<TplView>(r)).steps[0]!.templates).toMatchObject([{ channel_id: channelA, template_id: tpl, name: 'retomar', available: true, params: { 'body:1': 'Secreto de {{primer_nombre}}' } }]);
    const audit = (await admin.query(`SELECT new_value FROM audit_logs WHERE field = 'follow_ups'`)).rows as Row[];
    expect(JSON.stringify(audit)).toContain(tpl);
    expect(JSON.stringify(audit)).not.toContain('Secreto de');
    // guardar sin plantillas las quita
    expect((await json<TplView>(await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }] }))).steps[0]!.templates).toEqual([]);
  });

  it('el servidor rechaza plantillas ajenas, no aprobadas, sin datos o con variables no permitidas (A↔B incluido)', async () => {
    const agent = await liveAgent();
    const tpl = await mkTemplate(channelA);
    const pending = await mkTemplate(channelA, { name: 'en_revision', status: 'pending', sendable: false });
    const ofB = await mkTemplate(channelB, { org: ORG_B, name: 'de_b' });
    const step = (templates: unknown[], mode = 'ai') => ({ enabled: true, steps: [{ delay_minutes: 5, mode, templates, ...(mode === 'none' ? { start_automation_id: '00000000-0000-4000-8000-000000000001' } : {}) }] });
    const bad: Array<[string, unknown]> = [
      ['conexión de otra empresa', step([withTemplate(channelB, ofB)])],
      ['plantilla de otra empresa', step([withTemplate(channelA, ofB)])],
      ['plantilla sin aprobar', step([withTemplate(channelA, pending)])],
      ['falta un dato', step([withTemplate(channelA, tpl, { params: {} })])],
      ['dato de más', step([withTemplate(channelA, tpl, { params: { 'body:1': 'Ana', 'body:2': 'x' } })])],
      ['variable no permitida', step([withTemplate(channelA, tpl, { params: { 'body:1': '{{telefono}}' } })])],
      ['dos para la misma conexión', step([withTemplate(channelA, tpl), withTemplate(channelA, tpl)])],
      ['en un paso sin mensaje', step([withTemplate(channelA, tpl)], 'none')],
    ];
    for (const [name, body] of bad) expect((await put(agent, body)).status, name).toBe(400);
    expect((await admin.query('SELECT 1 FROM agent_follow_up_step_templates')).rowCount).toBe(0);
  });

  it('fuera de las 24 h sale la plantilla (sin llamar a la IA ni gastar créditos) y queda anotado; dentro de la ventana sale el mensaje de siempre', async () => {
    const tpl = await mkTemplate(channelA);
    const cfg = { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl)] }, { delay_minutes: 60, mode: 'ai', templates: [withTemplate(channelA, tpl)] }] };
    const { agent, conv } = await armed({ cfg });
    // paso 1 dentro de la ventana: lo escribe la IA
    expect(await followTick(soon())).toBe(1);
    expect(await templateMsgs(conv)).toEqual([]);
    expect((await outMsgs(conv)).map((m) => m['sender_type'])).toEqual(['ai', 'ai']);
    // paso 2 ya fuera de la ventana
    await closeWindow(conv);
    const calls = ai.calls.length;
    const spent = (await ledger()).filter((l) => l['kind'] === 'follow_up').length;
    expect(await followTick(new Date(Date.now() + 70 * MINUTE))).toBe(1);
    const sent = await templateMsgs(conv);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sender_type: 'automation', status: 'queued', body: 'Hola Cliente, ¿seguimos con tu inscripción?' });
    expect(sent[0]!['meta']).toMatchObject({ agent_id: agent, follow_up: 2, template: { id: tpl, name: 'retomar', language: 'es', send: [{ type: 'body', parameters: [{ text: 'Cliente' }] }] } });
    expect(ai.calls.length).toBe(calls);
    expect((await ledger()).filter((l) => l['kind'] === 'follow_up')).toHaveLength(spent);
    expect((await messagesOf(conv)).some((m) => m['kind'] === 'note' && String(m['body']).includes('con la plantilla «retomar»'))).toBe(true);
    expect((await statuses()).map((s) => s.slice(0, 2))).toEqual([[1, 'sent'], [2, 'sent']]);
  });

  it('un paso sin plantilla se omite, pero la cadena sigue si un paso posterior la tiene', async () => {
    const tpl = await mkTemplate(channelA);
    const { conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, { delay_minutes: 60, mode: 'ai', templates: [withTemplate(channelA, tpl)] }] } });
    await closeWindow(conv);
    expect(await followTick(soon())).toBe(1);
    expect(await statuses()).toEqual([[1, 'skipped', 'window_closed'], [2, 'pending', null]]);
    expect(await followTick(new Date(Date.now() + 80 * MINUTE))).toBe(1);
    expect(await templateMsgs(conv)).toHaveLength(1);
  });

  it('sin plantilla por delante, la ventana cerrada termina la cadena como antes', async () => {
    const tpl = await mkTemplate(channelA);
    const { conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl)] }, { delay_minutes: 60, mode: 'ai' }, { delay_minutes: 60, mode: 'ai' }] } });
    await closeWindow(conv);
    expect(await followTick(soon())).toBe(1);
    expect(await followTick(new Date(Date.now() + 80 * MINUTE))).toBe(1);
    expect(await statuses()).toEqual([[1, 'sent', null], [2, 'skipped', 'window_closed']]);
    expect(await templateMsgs(conv)).toHaveLength(1);
    expect((await admin.query('SELECT status, ended_reason FROM agent_follow_up_chains WHERE is_current')).rows[0]).toMatchObject({ status: 'cancelled', ended_reason: 'window_closed' });
  });

  it('si Meta pausa o quita la plantilla después de guardar, el paso se omite con su motivo y la configuración lo avisa', async () => {
    const tpl = await mkTemplate(channelA);
    const { agent, conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl)] }] } });
    await admin.query(`UPDATE message_templates SET status = 'paused', sendable = false WHERE id = $1`, [tpl]);
    await closeWindow(conv);
    expect(await followTick(soon())).toBe(1);
    expect(await statuses()).toEqual([[1, 'skipped', 'template_unavailable']]);
    expect(await templateMsgs(conv)).toEqual([]);
    expect((await json<TplView>(await getCfg(agent))).steps[0]!.templates).toMatchObject([{ template_id: tpl, available: false }]);
  });

  it('por WhatsApp vía Zernio también sale la plantilla; Messenger no la admite', async () => {
    const zn = async (platform: string) => (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name, settings) VALUES (gen_random_uuid(), $1, 'zernio', $2, $3) RETURNING id`, [ORG_A, `Zernio ${platform}`, JSON.stringify({ platform })])).rows[0].id as string;
    const whatsapp = await zn('whatsapp');
    const messenger = await zn('facebook');
    const tpl = await mkTemplate(whatsapp, { name: 'por_zernio' });
    const agent = await liveAgent({ channel: whatsapp });
    expect((await call('PUT', `/agents/${agent}/channels`, T.alice, { channel_ids: [whatsapp, messenger] })).status).toBe(200);
    const view = await json<TplView>(await getCfg(agent));
    expect(view.template_channels.map((c) => [c.id, c.via])).toEqual([[whatsapp, 'zernio']]);
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(messenger, tpl)] }] })).status).toBe(400);
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(whatsapp, tpl)] }] })).status).toBe(200);
    const c = await mkConv();
    await admin.query('UPDATE conversations SET channel_account_id = $2 WHERE id = $1', [c.id, whatsapp]);
    await inbound(c.id, '¿Hay cupos?');
    await admin.query('UPDATE messages SET channel_account_id = $2 WHERE conversation_id = $1', [c.id, whatsapp]);
    expect(await tick()).toBe(1);
    await closeWindow(c.id);
    expect(await followTick(soon())).toBe(1);
    expect((await templateMsgs(c.id)).map((m) => m['channel_account_id'])).toEqual([whatsapp]);
  });

  it('ADR-100: si la primera plantilla no se puede enviar sale la alternativa (pausada o con un dato que falta)', async () => {
    const tpl = await mkTemplate(channelA);
    const alt = await mkTemplate(channelA, { name: 'respaldo', body: 'Hola {{1}}, seguimos aquí.' });
    const backup = { template_id: alt, params: { 'body:1': '{{primer_nombre}}' } };
    const paused = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl, { backup })] }] } });
    expect((await json<{ steps: Array<{ templates: Array<{ backup: unknown }> }> }>(await getCfg(paused.agent))).steps[0]!.templates[0]!.backup).toMatchObject({ template_id: alt, name: 'respaldo', available: true });
    await admin.query(`UPDATE message_templates SET status = 'paused', sendable = false WHERE id = $1`, [tpl]);
    await closeWindow(paused.conv);
    expect(await followTick(soon())).toBe(1);
    expect((await templateMsgs(paused.conv)).map((m) => m['body'])).toEqual(['Hola Cliente, seguimos aquí.']);

    // la primera usa un dato que el contacto no tiene (no hay cita): sale la alternativa
    await admin.query(`UPDATE message_templates SET status = 'approved', sendable = true WHERE id = $1`, [tpl]);
    const c = await mkConv();
    expect((await put(paused.agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl, { params: { 'body:1': '{{fecha_cita}}' }, backup })] }] })).status).toBe(200);
    await inbound(c.id, '¿Cuánto cuesta?');
    expect(await tick()).toBe(1);
    await closeWindow(c.id);
    expect(await followTick(soon())).toBe(1);
    expect((await templateMsgs(c.id)).map((m) => m['body'])).toEqual(['Hola Cliente, seguimos aquí.']);
  });

  it('ADR-100: la alternativa tiene que ser otra, aprobada y de la misma empresa', async () => {
    const agent = await liveAgent();
    const tpl = await mkTemplate(channelA);
    const ofB = await mkTemplate(channelB, { org: ORG_B, name: 'de_b' });
    for (const id of [tpl, ofB]) {
      const body = { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl, { backup: { template_id: id, params: { 'body:1': 'Ana' } } })] }] };
      expect((await put(agent, body)).status).toBe(400);
    }
  });

  it('a mano: con la ventana cerrada solo se puede activar si algún paso tiene plantilla, y la confirmación dice cuál sale', async () => {
    const agent = await liveAgent();
    const tpl = await mkTemplate(channelA);
    const c = await mkConv({ status: 'working', owner: IDS.alice });
    await inbound(c.id, 'Hola', { at: new Date(Date.now() - 26 * 60 * MINUTE) });
    await humanReply(c.id);
    await closeWindow(c.id);
    const panel = async () => json<{ can: { activate: boolean }; block: { code: string } | null; preview: Array<{ position: number; outside_window: boolean; template: string | null }> }>(await call('GET', `/conversations/${c.id}/follow-up`, T.alice));
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }] })).status).toBe(200);
    expect(await panel()).toMatchObject({ can: { activate: false }, block: { code: 'window_closed' } });
    expect((await put(agent, { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai', templates: [withTemplate(channelA, tpl)] }] })).status).toBe(200);
    expect(await panel()).toMatchObject({ can: { activate: true }, block: null, preview: [{ position: 1, outside_window: true, template: 'retomar' }] });
    expect((await call('POST', `/conversations/${c.id}/follow-up`, T.alice)).status).toBeLessThan(300);
    expect(await followTick(soon())).toBe(1);
    expect(await templateMsgs(c.id)).toHaveLength(1);
  });
});

describe('variables, aviso cuando un paso no sale y pasadas simultáneas', () => {
  const step = (text: string) => ({ enabled: true, steps: [{ delay_minutes: 5, mode: 'fixed_text', fixed_text: text }] });
  const soon = () => new Date(Date.now() + 6 * MINUTE);
  const tasksOf = async (contact: string) => (await admin.query(`SELECT * FROM tasks WHERE contact_id = $1 ORDER BY created_at`, [contact])).rows as Row[];
  const notes = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));
  const reasons = async () => (await runs()).map((x) => [x['status'], x['reason']]);

  /** Igual que `armed`, pero la conversación tiene responsable (queda «por aceptar»: el agente la sigue atendiendo). */
  async function armedOwned(cfg: unknown): Promise<{ agent: string; conv: string; contact: string }> {
    const agent = await liveAgent();
    expect((await put(agent, cfg)).status).toBe(200);
    const c = await mkConv({ status: 'pending' });
    await inbound(c.id, '¿Tienen cita mañana?');
    expect(await tick()).toBe(1);
    return { agent, conv: c.id, contact: c.contact };
  }

  it('el texto del paso resuelve empresa, asesor, fecha y hora de la próxima cita y campos personalizados', async () => {
    await admin.query(`INSERT INTO custom_field_definitions(id, organization_id, entity, var_key, name, type, position) VALUES (gen_random_uuid(), $1, 'contact', 'curso', 'Curso', 'text', 1)`, [ORG_A]);
    const { conv, contact } = await armedOwned(step('Hola {{primer_nombre}}, soy {{asesor}} de {{empresa}}. {{contact.curso}}: {{fecha_cita}} a las {{hora_cita}}.'));
    const startsAt = new Date(Date.now() + 3 * 86_400_000);
    await admin.query(`INSERT INTO appointments(id, organization_id, contact_id, starts_at, idempotency_key, owner_id, created_by) VALUES (gen_random_uuid(), $1, $2, $3, 'cita-var-1', $4, $4)`, [ORG_A, contact, startsAt, IDS.carol]);
    await admin.query(
      `INSERT INTO custom_field_values(id, organization_id, entity, definition_id, entity_id, value_text) SELECT gen_random_uuid(), organization_id, 'contact', id, $2, 'Barbería inicial' FROM custom_field_definitions WHERE organization_id = $1 AND var_key = 'curso'`,
      [ORG_A, contact],
    );
    expect(await followTick(soon())).toBe(1);
    const when = whenParts(startsAt, 'UTC');
    expect(String((await outMsgs(conv)).at(-1)!['body'])).toBe(`Hola Cliente, soy Carolina Vera de Barbería Norte. Barbería inicial: ${when.fecha} a las ${when.hora}.`);
    expect(await tasksOf(contact)).toEqual([]);
  });

  it('si falta un dato, no se envía: queda el motivo en la conversación y una tarea para el responsable', async () => {
    const { conv, contact } = await armedOwned(step('Te espero el {{fecha_cita}}'));
    const before = (await outMsgs(conv)).length;
    expect(await followTick(soon())).toBe(1);
    expect(await reasons()).toEqual([['skipped', 'missing_variable']]);
    expect(await outMsgs(conv)).toHaveLength(before);
    expect((await notes(conv)).some((n) => n.includes('no se envió: falta el dato {{fecha_cita}}.'))).toBe(true);
    const tasks = await tasksOf(contact);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ assignee_id: IDS.carol, status: 'open' });
    expect(String(tasks[0]!['title'])).toContain('Mensaje automático sin enviar');
    expect(String(tasks[0]!['description'])).toContain('{{fecha_cita}}');
  });

  it('fuera de la ventana sin plantilla deja UNA tarea abierta por contacto', async () => {
    const { conv, contact } = await armedOwned(step('¿Sigues ahí?'));
    expect(await followTick(new Date(Date.now() + 30 * 3_600_000))).toBe(1);
    expect(await reasons()).toEqual([['skipped', 'window_closed']]);
    expect(await tasksOf(contact)).toHaveLength(1);
    expect((await notes(conv)).some((n) => n.includes('No se enviarán los pasos siguientes.'))).toBe(true);
    expect(await followTick(new Date(Date.now() + 31 * 3_600_000))).toBe(0);
    expect(await tasksOf(contact)).toHaveLength(1);
  });

  it('sin responsable no se crea ninguna tarea, pero el motivo queda en la conversación', async () => {
    const { conv, contact } = await armed({ cfg: step('Te espero el {{fecha_cita}}') });
    expect(await followTick(soon())).toBe(1);
    expect((await notes(conv)).some((n) => n.includes('{{fecha_cita}}'))).toBe(true);
    expect(await tasksOf(contact)).toEqual([]);
  });

  it('dos pasadas a la vez envían el paso una sola vez', async () => {
    const { conv } = await armed({ cfg: step('¿Sigues ahí?') });
    const at = soon();
    await Promise.all([followTick(at), followTick(at)]);
    expect((await outMsgs(conv)).filter((m) => m['body'] === '¿Sigues ahí?')).toHaveLength(1);
    expect(await reasons()).toEqual([['sent', null]]);
  });
});

// ADR-100: tope de mensajes automáticos sin respuesta por contacto
describe('tope de mensajes automáticos por contacto', () => {
  const soon = () => new Date(Date.now() + 6 * MINUTE);
  const setLimits = (per_day: number | null, per_week: number | null, token = T.alice) => call('PUT', '/send-limits', token, { per_day, per_week });

  it('GET|PUT /v1/send-limits: solo quien administra las conexiones, y cada empresa ve el suyo', async () => {
    expect(await json(await call('GET', '/send-limits', T.alice))).toEqual({ per_day: null, per_week: null });
    expect((await setLimits(2, 5)).status).toBe(200);
    expect(await json(await call('GET', '/send-limits', T.alice))).toEqual({ per_day: 2, per_week: 5 });
    expect(await json(await call('GET', '/send-limits', T.bob))).toEqual({ per_day: null, per_week: null });
    expect((await call('GET', '/send-limits', T.carol)).status).toBe(403);
    expect((await setLimits(1, null, T.carol)).status).toBe(403);
    for (const bad of [0, 21]) expect((await setLimits(bad, null)).status).toBe(400);
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_logs WHERE entity_type = 'send_limits'`)).rows[0]).toMatchObject({ n: 1 });
  });

  it('con el tope alcanzado el paso siguiente se deja para cuando vuelva a haber cupo, sin gastar créditos', async () => {
    expect((await setLimits(1, null)).status).toBe(200);
    const { conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }, { delay_minutes: 60, mode: 'ai' }] } });
    expect(await followTick(soon())).toBe(1);
    const before = (await outMsgs(conv)).length;
    const calls = ai.calls.length;
    await followTick(new Date(Date.now() + 80 * MINUTE));
    expect((await outMsgs(conv)).length).toBe(before);
    expect(ai.calls.length).toBe(calls);
    const pending = (await runs()).filter((x) => x['status'] === 'pending');
    expect(pending.map((x) => x['step_position'])).toEqual([2]);
    expect(new Date(pending[0]!['due_at'] as string).getTime()).toBeGreaterThan(Date.now() + 23 * 60 * MINUTE);
    // al liberarse el cupo, sale
    expect(await followTick(new Date(Date.now() + 26 * 60 * MINUTE))).toBe(1);
  });

  it('lo que el cliente contesta vuelve a poner la cuenta en cero', async () => {
    expect((await setLimits(1, 1)).status).toBe(200);
    const { conv } = await armed({ cfg: { enabled: true, steps: [{ delay_minutes: 5, mode: 'ai' }] } });
    expect(await followTick(soon())).toBe(1);
    // el envío quedó con la hora simulada de la pasada: se lleva atrás para que la respuesta del cliente sea posterior
    await admin.query(`UPDATE messages SET sent_at = now() - interval '1 second' WHERE meta->>'proactive' = 'true'`);
    await inbound(conv, '¿Me repites el precio?');
    await admin.query('UPDATE conversations SET last_inbound_at = now() WHERE id = $1', [conv]);
    await admin.query('UPDATE ai_conversation_state SET unsupported_streak = 0 WHERE conversation_id = $1', [conv]); // sin documentos, dos respuestas sin respaldo pasarían el chat a una persona
    expect(await tick()).toBe(1);
    const n = (await outMsgs(conv)).length;
    expect(await followTick(new Date(Date.now() + 12 * MINUTE))).toBe(1);
    expect((await outMsgs(conv)).length).toBeGreaterThan(n);
  });
});
