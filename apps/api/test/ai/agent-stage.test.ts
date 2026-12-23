// ADR-96 — el agente de IA conoce la etapa del cliente y puede avanzarla (herramienta move_opportunity_stage). Servidor, base real (RLS) y A↔B.
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { DomainEventBus, type DomainEvent } from '../../src/modules/events';
import { OpportunitiesService } from '../../src/modules/opportunities';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE stage_history, opportunities, pipeline_stages, pipelines, ai_tool_calls, tasks, custom_field_values, custom_field_definitions, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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
const tick = (at: Date = new Date(), org = ORG_A) => inOrg(org, () => runtime().runDue(at));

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
const messagesOf = async (conv: string) => (await admin.query(`SELECT * FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows as Row[];
const aiMessages = async (conv: string) => (await messagesOf(conv)).filter((m) => m['sender_type'] === 'ai');
const notes = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));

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
  ai.chatResult = null;
  ai.requiresCredentials = false;
  ai.tokensPerInput = null;
  ai.chatReply = () => 'Con gusto te ayudo';
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
});


// ── ayudas de esta prueba ────────────────────────────────────────────────────
let n = 0;
const tc = (name: string, args: unknown) => ({ id: `call_${++n}`, name, arguments: JSON.stringify(args) });
/** El modelo pide estas herramientas en su primera respuesta y, al recibir los resultados, contesta `final`. */
const modelCalls = (calls: Array<ReturnType<typeof tc>>, final = 'Perfecto, te cuento'): void => {
  ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: final } : { toolCalls: calls });
};
const move = (code = 'E1') => modelCalls([tc('move_opportunity_stage', { stage: code })]);
const chatCalls = () => ai.calls.filter((c) => c.kind === 'chat') as unknown as Array<{ kind: 'chat'; request: { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string; parameters: { properties: { stage?: { enum: string[] } } } }> } }>;
const systemPrompt = () => chatCalls()[0]!.request.messages.find((m) => m.role === 'system')!.content;
const stageTool = () => chatCalls()[0]!.request.tools?.find((t) => t.name === 'move_opportunity_stage');
const moveCalls = async (conv: string) => (await admin.query(`SELECT * FROM ai_tool_calls WHERE conversation_id = $1 AND tool = 'move_opportunity_stage' ORDER BY created_at, id`, [conv])).rows as Row[];

interface Pipe { id: string; nuevo: string; contactado: string; calificado: string; ganado: string; oculta: string }
async function mkPipeline(org: string, name = 'Ventas'): Promise<Pipe> {
  const id = (await admin.query(`INSERT INTO pipelines(id, organization_id, name, position) VALUES (gen_random_uuid(), $1, $2, 0) RETURNING id`, [org, name])).rows[0].id as string;
  const stage = async (stageName: string, position: number, kind = 'open', hidden = false) =>
    (await admin.query(`INSERT INTO pipeline_stages(id, organization_id, pipeline_id, name, position, kind, is_hidden) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6) RETURNING id`, [org, id, stageName, position, kind, hidden])).rows[0].id as string;
  return { id, nuevo: await stage('Nuevo', 0), contactado: await stage('Contactado', 1), calificado: await stage('Calificado', 2), ganado: await stage('Ganado', 3, 'won'), oculta: await stage('Oculta', 4, 'open', true) };
}
const mkOpp = async (contact: string, pipe: Pipe, stageId: string, status = 'open', org = ORG_A) =>
  (await admin.query(`INSERT INTO opportunities(id, organization_id, pipeline_id, stage_id, contact_id, status, closed_at, lost_reason) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7) RETURNING id`, [org, pipe.id, stageId, contact, status, status === 'open' ? null : new Date(), status === 'lost' ? 'Precio' : null])).rows[0].id as string;
const oppsOf = async (contact: string) => (await admin.query(`SELECT * FROM opportunities WHERE contact_id = $1 ORDER BY created_at, id`, [contact])).rows as Row[];
const historyOf = async (opp: string) => (await admin.query(`SELECT * FROM stage_history WHERE opportunity_id = $1 ORDER BY at, id`, [opp])).rows as Row[];

/** Un agente que puede avanzar a «Contactado» y «Calificado». */
const stageAgent = (pipe: Pipe, patch: Record<string, unknown> = {}) =>
  liveAgent({ patch: { pipeline_enabled: true, pipeline_stages: [{ stage_id: pipe.contactado, when: 'ya conversamos' }, { stage_id: pipe.calificado, when: 'dice su presupuesto' }], ...patch } });

async function talk(opts: { opp?: keyof Pipe; pipe: Pipe } ): Promise<{ id: string; contact: string; opp: string | null }> {
  const c = await mkConv({ status: 'pending' });
  const opp = opts.opp ? await mkOpp(c.contact, opts.pipe, opts.pipe[opts.opp]) : null;
  await inbound(c.id, 'Tengo un presupuesto de 500 dólares');
  return { ...c, opp };
}

describe('configuración del agente', () => {
  it('apagada por omisión; se guarda, se audita sin las condiciones y solo admite etapas abiertas, visibles y de la empresa', async () => {
    const pipe = await mkPipeline(ORG_A);
    const other = await mkPipeline(ORG_B);
    const id = await liveAgent();
    expect(await json<Row>(await call('GET', `/agents/${id}`, T.alice))).toMatchObject({ pipeline_enabled: false, pipeline_stages: [], pipeline_create: false });
    const options = await json<{ pipelines: Array<{ name: string; stages: Array<{ name: string }> }> }>(await call('GET', '/agents/options', T.alice));
    expect(options.pipelines.map((p) => [p.name, p.stages.map((s) => s.name)])).toEqual([['Ventas', ['Nuevo', 'Contactado', 'Calificado']]]);

    const r = await call('PATCH', `/agents/${id}`, T.alice, { pipeline_enabled: true, pipeline_create: true, pipeline_stages: [{ stage_id: pipe.calificado, when: 'dice su presupuesto' }] });
    expect(r.status).toBe(200);
    expect(await json<Row>(r)).toMatchObject({ pipeline_enabled: true, pipeline_create: true, pipeline_stages: [{ stage_id: pipe.calificado, when: 'dice su presupuesto' }] });
    const audit = (await admin.query(`SELECT new_value FROM audit_logs WHERE entity_id = $1 AND field = 'pipeline_stages'`, [id])).rows[0] as Row;
    expect(audit['new_value']).toEqual([pipe.calificado]);
    expect(JSON.stringify(audit)).not.toContain('presupuesto');

    for (const stage of [pipe.ganado, pipe.oculta, other.calificado]) {
      expect((await call('PATCH', `/agents/${id}`, T.alice, { pipeline_stages: [{ stage_id: stage, when: '' }] })).status, stage).toBe(400);
    }
    // una etapa que ya tenía y se ocultó después no impide guardar: se descarta
    await admin.query(`UPDATE pipeline_stages SET is_hidden = true WHERE id = $1`, [pipe.calificado]);
    const again = await call('PATCH', `/agents/${id}`, T.alice, { pipeline_stages: [{ stage_id: pipe.calificado, when: '' }, { stage_id: pipe.contactado, when: '' }] });
    expect(again.status).toBe(200);
    expect(await json<Row>(again)).toMatchObject({ pipeline_stages: [{ stage_id: pipe.contactado, when: '' }] });
    expect((await call('PATCH', `/agents/${id}`, T.carol, { pipeline_enabled: false })).status).toBe(403);
  });
});

describe('en vivo', () => {
  it('con la opción apagada no sabe de etapas ni puede moverlas', async () => {
    const pipe = await mkPipeline(ORG_A);
    await liveAgent();
    await talk({ pipe, opp: 'nuevo' });
    await tick();
    expect(stageTool()).toBeUndefined();
    expect(systemPrompt()).not.toContain('ETAPA DE VENTA');
  });

  it('conoce la etapa y avanza: historial y auditoría «IA», nota, registro y aviso a las automatizaciones', async () => {
    const pipe = await mkPipeline(ORG_A);
    await stageAgent(pipe);
    const c = await talk({ pipe, opp: 'nuevo' });
    const seen: DomainEvent[] = [];
    const off = app.get(DomainEventBus).subscribe(async (_tx, e) => { if (e.type === 'stage_changed') seen.push(e); });
    move('E2');
    await tick();
    off();
    expect(systemPrompt()).toContain('Etapa actual del cliente: «Nuevo» (Ventas)');
    expect(systemPrompt()).toContain('E2 · Calificado (Ventas) — cuando: dice su presupuesto');
    expect(stageTool()!.parameters.properties.stage!.enum).toEqual(['E1', 'E2']);
    expect((await oppsOf(c.contact))[0]).toMatchObject({ stage_id: pipe.calificado, status: 'open' });
    expect(await historyOf(c.opp!)).toMatchObject([{ from_stage_id: pipe.nuevo, to_stage_id: pipe.calificado, origin: 'ai', user_id: null }]);
    expect((await admin.query(`SELECT source FROM audit_logs WHERE entity_type = 'opportunity' AND entity_id = $1 AND field = 'stage_id'`, [c.opp])).rows).toEqual([{ source: 'ai' }]);
    expect((await notes(c.id)).join('|')).toMatch(/movió la oportunidad de «Nuevo» a «Calificado»/);
    expect((await moveCalls(c.id))[0]).toMatchObject({ outcome: 'done', args: { stage: 'Calificado' }, entity_id: c.opp });
    expect(seen).toMatchObject([{ fromStageId: pipe.nuevo, toStageId: pipe.calificado }]);
    expect((await aiMessages(c.id)).map((m) => m['body'])).toEqual(['Perfecto, te cuento']);
  });

  it('nunca retrocede: sigue sabiendo la etapa, pero no se le ofrece moverla y un código inventado se rechaza', async () => {
    const pipe = await mkPipeline(ORG_A);
    await stageAgent(pipe);
    const c = await talk({ pipe, opp: 'calificado' });
    move('E1');
    await tick();
    expect(systemPrompt()).toContain('«Calificado»');
    expect(stageTool()).toBeUndefined();
    expect((await oppsOf(c.contact))[0]).toMatchObject({ stage_id: pipe.calificado });
    expect(await historyOf(c.opp!)).toHaveLength(0);
    const service = app.get(OpportunitiesService);
    const out = await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => service.moveByAi(tx, { contactId: c.contact, stageId: pipe.contactado, create: true, ownerId: null })));
    expect(out).toEqual({ status: 'not_allowed' });
    // otra empresa no puede tocar este contacto
    const foreign = await inOrg(ORG_B, () => app.get(Database).withTenant((tx) => service.moveByAi(tx, { contactId: c.contact, stageId: pipe.calificado, create: true, ownerId: null })));
    expect(foreign).toEqual({ status: 'not_allowed' });
  });

  it('crea la oportunidad solo con la opción puesta y si el cliente nunca tuvo una', async () => {
    const pipe = await mkPipeline(ORG_A);
    const id = await stageAgent(pipe);
    const without = await talk({ pipe });
    move('E2');
    await tick();
    expect(await oppsOf(without.contact)).toHaveLength(0);
    expect(systemPrompt()).not.toContain('ETAPA DE VENTA');

    expect((await call('PATCH', `/agents/${id}`, T.alice, { pipeline_create: true })).status).toBe(200);
    ai.calls.length = 0;
    const fresh = await talk({ pipe });
    move('E2');
    await tick();
    expect(systemPrompt()).toContain('El cliente todavía no tiene una oportunidad de venta.');
    const opp = (await oppsOf(fresh.contact))[0]!;
    expect(opp).toMatchObject({ stage_id: pipe.calificado, status: 'open', owner_id: IDS.carol, created_by: null });
    expect(await historyOf(opp['id'] as string)).toMatchObject([{ from_stage_id: null, to_stage_id: pipe.calificado, origin: 'ai' }]);
    expect((await notes(fresh.id)).join('|')).toMatch(/creó una oportunidad en «Calificado»/);

    ai.calls.length = 0;
    const lost = await mkConv({ status: 'pending' });
    await mkOpp(lost.contact, pipe, pipe.nuevo, 'lost');
    await inbound(lost.id, 'Hola otra vez');
    move('E1');
    await tick();
    expect(await oppsOf(lost.contact)).toHaveLength(1);
    expect(systemPrompt()).toContain('se dio por perdida');
  });

  it('no toca a quien pidió no recibir mensajes', async () => {
    const pipe = await mkPipeline(ORG_A);
    await stageAgent(pipe);
    const c = await talk({ pipe, opp: 'nuevo' });
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [c.contact]);
    move('E1');
    await tick();
    expect((await oppsOf(c.contact))[0]).toMatchObject({ stage_id: pipe.nuevo });
  });

  it('en el simulador solo dice qué haría', async () => {
    const pipe = await mkPipeline(ORG_A);
    const id = await stageAgent(pipe);
    move('E1');
    const r = await call('POST', `/agents/${id}/test`, T.alice, { message: 'Hola' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain('movería la oportunidad a «Contactado»');
    expect((await admin.query(`SELECT 1 FROM opportunities`)).rowCount).toBe(0);
    expect((await admin.query(`SELECT 1 FROM ai_tool_calls`)).rowCount).toBe(0);
  });
});
