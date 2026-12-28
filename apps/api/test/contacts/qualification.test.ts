// ADR-102 — Prospecto calificado: interés + horarios o precios. Marcar y quitar a mano, la herramienta `qualify_prospect` del agente, permisos y A↔B. Rutas que usa:
//   GET /v1/contacts/:id/qualification
//   PUT /v1/contacts/:id/qualification
//   DELETE /v1/contacts/:id/qualification
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { AutomationsJob, AutomationsModule } from '../../src/modules/automations';
import { InboxModule } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { PipelinesModule } from '../../src/modules/pipelines';
import { PushService } from '../../src/modules/push';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { QualificationModule } from '../../src/modules/qualification';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, QualificationModule, InboxModule, PipelinesModule, OpportunitiesModule, AutomationsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE notifications, automation_run_steps, automation_runs, automations, contact_lists, stage_history, opportunities, pipeline_stages, pipelines, contact_qualifications, ai_tool_calls, tasks, custom_field_values, custom_field_definitions, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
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



let n = 0;
const tc = (args: unknown) => ({ id: `call_${++n}`, name: 'qualify_prospect', arguments: JSON.stringify(args) });
/** El modelo pide calificar en su primera respuesta y, al recibir el resultado, contesta. */
const qualifies = (args: Record<string, unknown> = { interest: 'Curso de barbería', wants_schedule: true, wants_price: false }): void => {
  ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'Con gusto te cuento' } : { toolCalls: [tc(args)] });
};
const chatCalls = () => ai.calls.filter((c) => c.kind === 'chat') as unknown as Array<{ kind: 'chat'; request: { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string }> } }>;
const offered = () => chatCalls()[0]!.request.tools?.some((t) => t.name === 'qualify_prospect') === true;
const systemPrompt = () => chatCalls()[0]!.request.messages.find((m) => m.role === 'system')!.content;
const rows = async (contact: string) => (await admin.query(`SELECT * FROM contact_qualifications WHERE contact_id = $1 ORDER BY created_at, id`, [contact])).rows as Row[];
const audits = async (contact: string) => (await admin.query(`SELECT source, old_value, new_value FROM audit_logs WHERE entity_id = $1 AND field = 'qualification' ORDER BY at, id`, [contact])).rows as Row[];
const view = async (contact: string, token = T.alice) => ((await json<{ qualification: Row | null }>(await call('GET', `/contacts/${contact}/qualification`, token))).qualification);
const put = (contact: string, token: string, body: Record<string, unknown> = { interest: 'Blanqueamiento', wants_schedule: false, wants_price: true }) => call('PUT', `/contacts/${contact}/qualification`, token, body);
/** Una conversación de Carol, pendiente, en la que el cliente acaba de escribir. */
async function talk(text = 'Me interesa el curso de barbería, ¿qué horarios tienen?'): Promise<{ id: string; contact: string }> {
  const c = await mkConv({ status: 'pending' });
  await inbound(c.id, text);
  return c;
}
const qualifyAgent = (patch: Record<string, unknown> = {}) => liveAgent({ patch: { qualify_enabled: true, ...patch } });

describe('a mano', () => {
  it('marca, corrige y quita: queda el historial, la auditoría y la fecha de actualización', async () => {
    const c = await talk();
    await admin.query(`UPDATE contacts SET updated_at = '2026-01-01' WHERE id = $1`, [c.contact]);
    expect(await view(c.contact)).toBeNull();

    const r = await put(c.contact, T.carol);
    expect(r.status).toBe(200);
    expect((await json<{ qualification: Row }>(r)).qualification).toMatchObject({ interest: 'Blanqueamiento', wants_price: true, wants_schedule: false, source: 'manual', by: { id: IDS.carol, name: 'Carolina Vera' }, agent: null, conversation_id: null });
    expect((await admin.query(`SELECT updated_at > '2026-06-01' AS moved FROM contacts WHERE id = $1`, [c.contact])).rows[0].moved).toBe(true);
    expect((await put(c.contact, T.carol)).status).toBe(200); // igual: no cambia nada
    expect(await audits(c.contact)).toHaveLength(1);

    expect((await put(c.contact, T.alice, { interest: 'Ortodoncia', wants_schedule: true, wants_price: true })).status).toBe(200);
    expect(await view(c.contact)).toMatchObject({ interest: 'Ortodoncia', wants_schedule: true, by: { name: 'Alicia Torres' } });
    expect(await rows(c.contact)).toHaveLength(1);

    expect((await call('DELETE', `/contacts/${c.contact}/qualification`, T.carol)).status).toBe(200);
    expect((await call('DELETE', `/contacts/${c.contact}/qualification`, T.carol)).status).toBe(200); // repetir no falla
    expect(await view(c.contact)).toBeNull();
    expect(await rows(c.contact)).toMatchObject([{ removed_by: IDS.carol }]);
    expect((await audits(c.contact)).map((a) => [a['source'], a['new_value'] === null])).toEqual([['manual', false], ['manual', false], ['manual', true]]);

    expect((await put(c.contact, T.carol)).status).toBe(200); // una persona sí puede volver a marcar
    expect(await rows(c.contact)).toHaveLength(2);
  });

  it('exige el interés y horarios o precios, y no marca a quien pidió no ser contactado', async () => {
    const c = await talk();
    for (const bad of [{ interest: '', wants_schedule: true, wants_price: false }, { interest: 'Uñas', wants_schedule: false, wants_price: false }, { interest: 'x'.repeat(121), wants_schedule: true, wants_price: false }, { interest: 'Uñas', wants_schedule: true, wants_price: false, extra: 1 }]) {
      expect((await put(c.contact, T.alice, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [c.contact]);
    const r = await put(c.contact, T.alice);
    expect(r.status).toBe(409);
    expect((await json<{ error: { code: string } }>(r)).error.code).toBe('CONTACT_OPTED_OUT');
    expect(await rows(c.contact)).toHaveLength(0);
  });

  it('el asesor solo sobre sus contactos, y otra empresa no ve ni toca nada (A↔B)', async () => {
    const mine = await talk();
    const notMine = await mkConv({ status: 'pending', owner: IDS.alice });
    expect((await put(notMine.contact, T.carol)).status).toBe(404);
    expect((await call('GET', `/contacts/${notMine.contact}/qualification`, T.carol)).status).toBe(404);
    expect((await put(mine.contact, T.carol)).status).toBe(200);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await call(method, `/contacts/${mine.contact}/qualification`, T.bob, method === 'PUT' ? { interest: 'x', wants_schedule: true, wants_price: false } : undefined);
      expect(r.status, method).toBe(404);
    }
    expect(await rows(mine.contact)).toMatchObject([{ interest: 'Blanqueamiento', removed_at: null }]);
    expect((await call('GET', `/contacts/${mine.contact}/qualification`)).status).toBe(401);
  });
});

describe('el agente de IA', () => {
  it('se configura por agente, apagado por omisión, y la aclaración no queda en la auditoría', async () => {
    const id = await liveAgent();
    expect(await json<Row>(await call('GET', `/agents/${id}`, T.alice))).toMatchObject({ qualify_enabled: false, qualify_notes: '' });
    await talk();
    qualifies();
    await tick();
    expect(offered()).toBe(false);
    expect(systemPrompt()).not.toContain('prospecto calificado');

    const r = await call('PATCH', `/agents/${id}`, T.alice, { qualify_enabled: true, qualify_notes: 'No cuentan las consultas de empleo' });
    expect(r.status).toBe(200);
    expect(await json<Row>(r)).toMatchObject({ qualify_enabled: true, qualify_notes: 'No cuentan las consultas de empleo' });
    expect((await call('PATCH', `/agents/${id}`, T.alice, { qualify_notes: 'x'.repeat(301) })).status).toBe(400);
    expect((await call('PATCH', `/agents/${id}`, T.carol, { qualify_enabled: false })).status).toBe(403);
    expect(JSON.stringify((await admin.query(`SELECT * FROM audit_logs WHERE entity_id = $1 AND field = 'qualify_notes'`, [id])).rows)).not.toContain('empleo');
  });

  it('marca al cliente con el mensaje que lo originó, lo anota, y después completa lo que faltaba sin cambiar el interés', async () => {
    const agent = await qualifyAgent({ qualify_notes: 'No cuentan las consultas de empleo' });
    const c = await talk();
    const first = (await messagesOf(c.id))[0]!;
    qualifies();
    await tick();
    expect(offered()).toBe(true);
    expect(systemPrompt()).toContain('Un saludo, «info» a secas o preguntar a qué hora abre el local NO califican');
    expect(systemPrompt()).toContain('No cuentan las consultas de empleo');
    expect(await rows(c.contact)).toMatchObject([{ interest: 'Curso de barbería', wants_schedule: true, wants_price: false, source: 'ai', agent_id: agent, conversation_id: c.id, message_id: first['id'], marked_by: null }]);
    expect(await view(c.contact)).toMatchObject({ source: 'ai', by: null, agent: { id: agent, name: 'Sofía (IA)' }, conversation_id: c.id });
    expect((await notes(c.id)).join('|')).toContain('marcó como prospecto calificado: «Curso de barbería» (quiere horarios)');
    expect(await audits(c.contact)).toMatchObject([{ source: 'ai', new_value: { interest: 'Curso de barbería', wants_schedule: true, wants_price: false } }]);
    expect((await aiMessages(c.id)).map((m) => m['body'])).toEqual(['Con gusto te cuento']);

    await inbound(c.id, '¿Y cuánto cuesta?', { at: new Date(Date.now() + 1000) });
    qualifies({ interest: 'Otra cosa', wants_schedule: false, wants_price: true });
    await tick(new Date(Date.now() + 5000));
    expect(await rows(c.contact)).toMatchObject([{ interest: 'Curso de barbería', wants_schedule: true, wants_price: true }]);
    expect((await notes(c.id)).join('|')).toContain('completó la calificación: «Curso de barbería» (quiere horarios y precios)');
    expect((await admin.query(`SELECT outcome FROM ai_tool_calls WHERE tool = 'qualify_prospect' ORDER BY created_at, id`)).rows).toEqual([{ outcome: 'done' }, { outcome: 'done' }]);
  });

  it('sin horarios ni precios no califica', async () => {
    await qualifyAgent();
    const c = await talk('Info');
    qualifies({ interest: 'Barbería', wants_schedule: false, wants_price: false });
    await tick();
    expect(await rows(c.contact)).toHaveLength(0);
    expect((await admin.query(`SELECT outcome, detail FROM ai_tool_calls`)).rows).toMatchObject([{ outcome: 'rejected', detail: expect.stringContaining('todavía no califica') }]);
  });

  it('si una persona quitó la marca no la vuelve a poner en 30 días; tampoco a quien pidió no ser contactado', async () => {
    await qualifyAgent();
    const c = await talk();
    expect((await put(c.contact, T.alice)).status).toBe(200);
    expect((await call('DELETE', `/contacts/${c.contact}/qualification`, T.alice)).status).toBe(200);
    qualifies();
    await tick();
    expect(offered()).toBe(false);
    expect((await rows(c.contact)).filter((r) => r['removed_at'] === null)).toHaveLength(0);

    await admin.query(`UPDATE contact_qualifications SET removed_at = now() - interval '31 days'`);
    await inbound(c.id, '¿Qué horarios hay?', { at: new Date(Date.now() + 1000) });
    ai.calls.length = 0;
    qualifies();
    await tick(new Date(Date.now() + 5000));
    expect(offered()).toBe(true);
    expect((await rows(c.contact)).filter((r) => r['removed_at'] === null)).toHaveLength(1);

    const blocked = await talk();
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [blocked.contact]);
    ai.calls.length = 0;
    qualifies();
    await tick(new Date(Date.now() + 9000));
    expect(await rows(blocked.contact)).toHaveLength(0);
  });

  it('en el simulador solo dice qué haría', async () => {
    const id = await qualifyAgent();
    qualifies();
    const r = await call('POST', `/agents/${id}/test`, T.alice, { message: 'Quiero el curso de barbería, ¿horarios?' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain('marcaría como prospecto calificado: «Curso de barbería» (quiere horarios)');
    expect((await admin.query(`SELECT 1 FROM contact_qualifications`)).rowCount).toBe(0);
    expect((await admin.query(`SELECT 1 FROM ai_tool_calls`)).rowCount).toBe(0);
  });
});

describe('dónde se ve y qué dispara (entrega 1a-2)', () => {
  interface Listed { id: string; qualification: Row | null }
  const listed = async (query: string, token = T.alice) => (await json<{ items: Listed[] }>(await call('GET', `/contacts?${query}`, token))).items;
  const ids = async (query: string, token = T.alice) => (await listed(query, token)).map((c) => c.id).sort();
  const SUMMARY = { interest: 'Blanqueamiento', wants_schedule: false, wants_price: true };
  const notifications = async (token: string) => (await json<{ items: Array<{ type: string; conversation: { id: string } | null; qualification: Row | null }> }>(await call('GET', '/notifications', token))).items.filter((n) => n.type === 'contact_qualified');
  const drain = async () => {
    const job = app.get(AutomationsJob, { strict: false });
    for (let i = 0; i < 5 && (await job.run(new Date())) > 0; i += 1);
  };
  const liveRule = async (filter: Record<string, unknown>, title: string) => {
    const r = await call('POST', '/automations', T.alice, { name: title, trigger: { type: 'contact_qualified', filter }, conditions: [], actions: [{ type: 'create_task', title }] });
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
    expect((await call('POST', `/automations/${(await json<{ id: string }>(r)).id}/activate`, T.alice)).status).toBe(200);
  };
  const tasks = async () => (await admin.query(`SELECT title FROM tasks ORDER BY title`)).rows.map((r) => r.title as string);

  it('Contactos: filtra por calificados y por periodo, lo guarda en listas y lo exporta (A↔B)', async () => {
    const yes = await talk();
    const old = await talk();
    const no = await talk();
    const other = await mkConv({ org: ORG_B, status: 'pending', owner: IDS.bob });
    expect((await put(yes.contact, T.alice)).status).toBe(200);
    expect((await put(old.contact, T.alice)).status).toBe(200);
    expect((await put(other.contact, T.bob)).status).toBe(200);
    await admin.query(`UPDATE contact_qualifications SET created_at = '2026-03-10T12:00:00Z' WHERE contact_id = $1`, [old.contact]);

    expect((await listed('qualified=yes')).map((c) => c.qualification)).toEqual([SUMMARY, SUMMARY]);
    expect(await ids('qualified=yes')).toEqual([yes.contact, old.contact].sort());
    expect(await ids('qualified=no')).toEqual([no.contact]);
    expect((await listed('qualified=no'))[0]!.qualification).toBeNull();
    expect(await ids('qualified_from=2026-03-01&qualified_to=2026-03-31')).toEqual([old.contact]);
    expect(await ids('qualified=yes&qualified_preset=today')).toEqual([yes.contact]);
    expect((await call('GET', '/contacts?qualified=no&qualified_preset=today', T.alice)).status).toBe(400);
    expect((await call('GET', '/contacts?qualified=quizas', T.alice)).status).toBe(400);

    expect((await call('DELETE', `/contacts/${yes.contact}/qualification`, T.alice)).status).toBe(200); // quitada: deja de contar
    expect(await ids('qualified=yes')).toEqual([old.contact]);

    const list = await call('POST', '/contact-lists', T.alice, { name: 'Calificados de marzo', kind: 'dynamic', filters: { qualified: 'yes', qualified_from: '2026-03-01' }, columns: ['name', 'qualification'] });
    expect(list.status, JSON.stringify(await list.clone().json())).toBe(201);
    expect(await ids(`list=${(await json<{ id: string }>(list)).id}`)).toEqual([old.contact]);

    const csv = await call('POST', '/contacts/export', T.alice, { scope: 'view', columns: ['name', 'qualification'], qualified: 'yes' });
    expect(csv.status).toBe(200);
    const text = await csv.text();
    expect(text).toContain('Prospecto calificado');
    expect(text).toContain('Blanqueamiento (quiere precios)');
    expect(text.trim().split(/\r?\n/)).toHaveLength(2);

    // Las columnas que ofrece la tabla se pueden exportar todas
    const every = await call('POST', '/contacts/export', T.alice, { scope: 'all', columns: ['name', 'channel', 'follow_up', 'qualification'] });
    expect(every.status).toBe(200);
    expect((await every.text()).split(/\r?\n/)[0]).toContain('Nombre,Canal,Seguimiento,Prospecto calificado');
  });

  it('la marca aparece en la fila del Inbox y en la tarjeta del tablero', async () => {
    const yes = await talk();
    const no = await talk();
    expect((await put(yes.contact, T.alice)).status).toBe(200);
    const convs = (await json<{ items: Array<{ id: string; qualification: Row | null }> }>(await call('GET', '/conversations?tab=pending', T.alice))).items;
    expect(convs.find((c) => c.id === yes.id)!.qualification).toEqual(SUMMARY);
    expect(convs.find((c) => c.id === no.id)!.qualification).toBeNull();
    expect((await json<{ qualification: Row }>(await call('GET', `/conversations/${yes.id}`, T.carol))).qualification).toEqual(SUMMARY);

    const opp = await call('POST', '/opportunities', T.alice, { contact_id: yes.contact });
    expect(opp.status, JSON.stringify(await opp.clone().json())).toBe(201);
    const board = (await json<{ items: Array<{ contact: { id: string; qualification: Row | null } }> }>(await call('GET', '/opportunities', T.alice))).items;
    expect(board.map((o) => [o.contact.id, o.contact.qualification])).toEqual([[yes.contact, SUMMARY]]);
  });

  it('dispara la regla una sola vez por calificación nueva y respeta «quién lo marcó»', async () => {
    await liveRule({}, 'Cualquiera');
    await liveRule({ by: 'ai' }, 'Solo IA');
    await liveRule({ by: 'manual' }, 'Solo persona');
    const c = await talk();
    expect((await put(c.contact, T.alice)).status).toBe(200);
    expect((await put(c.contact, T.alice, { interest: 'Ortodoncia', wants_schedule: true, wants_price: true })).status).toBe(200); // corregir no vuelve a disparar
    await drain();
    expect(await tasks()).toEqual(['Cualquiera', 'Solo persona']);

    await admin.query('TRUNCATE tasks CASCADE');
    await qualifyAgent();
    const byAi = await talk();
    qualifies();
    await tick(new Date(Date.now() + 5000));
    expect(await rows(byAi.contact)).toHaveLength(1);
    await drain();
    expect(await tasks()).toEqual(['Cualquiera', 'Solo IA']);
  });

  it('cuando marca la IA avisa a quien atiende; sin persona, a la administración; una marca a mano no avisa', async () => {
    const push = vi.spyOn(app.get(PushService, { strict: false }), 'notifyQualified');
    await qualifyAgent();
    const owned = await talk();
    qualifies();
    await tick();
    await expect.poll(async () => (await notifications(T.carol)).length).toBe(1);
    expect((await notifications(T.carol))[0]).toMatchObject({ conversation: { id: owned.id }, qualification: { interest: 'Curso de barbería', wants_schedule: true, wants_price: false } });
    expect(await notifications(T.alice)).toHaveLength(0);
    expect(await notifications(T.bob)).toHaveLength(0);
    await expect.poll(() => push.mock.calls.length).toBe(1);

    const unowned = await mkConv();
    await inbound(unowned.id, '¿Qué horarios tiene el curso de barbería?');
    qualifies();
    await tick(new Date(Date.now() + 5000));
    await expect.poll(async () => (await notifications(T.alice)).length).toBe(1);
    expect((await notifications(T.alice))[0]!.conversation!.id).toBe(unowned.id);
    expect(await notifications(T.carol)).toHaveLength(1);

    const byHand = await talk();
    expect((await put(byHand.contact, T.alice)).status).toBe(200);
    expect((await admin.query(`SELECT 1 FROM notifications WHERE conversation_id = $1`, [byHand.id])).rowCount).toBe(0);
    push.mockRestore();
  });
});
