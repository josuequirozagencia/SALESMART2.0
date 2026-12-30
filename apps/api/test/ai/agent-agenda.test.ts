// V28 · PR 6 — La IA agenda citas (ADR-79): herramientas check_availability y book_appointment, ajustes del agente (agenda y tipos permitidos), reglas del tipo exigidas en el servidor,
// tope de acciones por conversación, simulador sin escrituras, idempotencia, concurrencia con una persona y aislamiento A↔B.
//   PATCH /v1/agents/:id  (agenda_enabled, agenda_mode, agenda_id)
//   PUT /v1/agents/:id/appointment-types
//   POST /v1/agents/:id/test  (en seco)
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgendasModule } from '../../src/modules/agendas';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider } from '../../src/modules/ai';
import { AiBookingService, AppointmentsModule } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiLimitsService, AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, OpportunitiesModule, AttributionModule.register(), TemplatesModule, InboxModule, AgendasModule, AppointmentsModule, AiModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  eve: 'e0000000-0000-4000-8000-0000000000e5', // otra asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = 'America/Guayaquil';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let ai: FakeAiProvider;
let T: Record<'alice' | 'bob', string>;
let channelA = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE ai_tool_calls, appointment_reminders, appointments, appointment_types, agendas, business_hours, response_timers, agent_appointment_types, ai_conversation_state, agent_channels, agent_documents, agents, messages, conversations, contact_phones, contacts, channel_accounts, queues, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query(`UPDATE ai_pricing SET usd_per_credit = 0.01, global_margin_pct = 100`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`);
  await admin.query(`UPDATE ai_limits SET agenda_actions_per_conversation = 2`);
  await admin.query(`UPDATE trial_config SET welcome_credits = 1000`);
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,$4)`, [id, kind, name, TZ]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.eve, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
  channelA = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
  await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas B')`, [ORG_B]);
  // Horario de atención de A: de 9:00 a 18:00 todos los días (minutos desde la medianoche)
  await admin.query(`INSERT INTO business_hours(id, organization_id, scope, days) VALUES (gen_random_uuid(), $1, 'org', $2::jsonb)`, [ORG_A, JSON.stringify(Array.from({ length: 7 }, () => [[540, 1080]]))]);
}

type Row = Record<string, unknown>;
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);
const tick = (at: Date = new Date(), org = ORG_A) => inOrg(org, () => app.get(AgentRuntimeService).runDue(at));
const later = (seconds: number): Date => new Date(Date.now() + seconds * 1000);

const mkType = async (body: Record<string, unknown> = {}, token = T.alice): Promise<string> => {
  const r = await call('POST', '/appointment-types', token, { name: `Consulta ${randomUUID().slice(0, 4)}`, duration_minutes: 30, min_notice_minutes: 60, ai_can_book: true, ...body });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await json<{ id: string }>(r)).id;
};
const mkAgenda = async (body: Record<string, unknown> = {}, token = T.alice): Promise<string> => {
  const r = await call('POST', '/agendas', token, { name: `Sala ${randomUUID().slice(0, 4)}`, ...body });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await json<{ id: string }>(r)).id;
};
async function agenticAgent(types: string[], patch: Record<string, unknown> = {}, token = T.alice, channel = channelA): Promise<string> {
  const id = (await json<{ id: string }>(await call('POST', '/agents', token, { name: 'Sofía' }))).id;
  expect((await call('PATCH', `/agents/${id}`, token, { personality: 'Cálida.', objective: 'Agendar citas', active: true, agenda_enabled: true, transfer_enabled: true, ...patch })).status).toBe(200);
  expect((await call('PUT', `/agents/${id}/channels`, token, { channel_ids: [channel] })).status).toBe(200);
  const r = await call('PUT', `/agents/${id}/appointment-types`, token, { type_ids: types });
  expect(r.status, await r.clone().text()).toBe(200);
  return id;
}
let seq = 0;
/** Una conversación de A. Con `owner`, queda «pendiente» para esa persona; sin él, «sin asignar». */
async function mkConv(owner: string | null = IDS.carol): Promise<{ id: string; contact: string }> {
  seq += 1;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [ORG_A, `Cliente ${seq}`, owner])).rows[0].id as string;
  const id = (
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), now(), 0, $7) RETURNING id`,
      [ORG_A, contact, channelA, owner ? 'pending' : 'unassigned', owner, owner ? new Date() : null, `5939881${String(seq).padStart(4, '0')}`],
    )
  ).rows[0].id as string;
  return { id, contact };
}
let extSeq = 0;
async function inbound(conv: string, text: string, at: Date = new Date(Date.now() + 500)): Promise<void> {
  extSeq += 1;
  await admin.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', $5, 'received', $6)`, [ORG_A, conv, channelA, `wamid.AG${extSeq}`, text, at]);
}
const messagesOf = async (conv: string) => (await admin.query(`SELECT * FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows as Row[];
const notes = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));
const toolRows = async (conv: string) => (await admin.query(`SELECT * FROM ai_tool_calls WHERE conversation_id = $1 ORDER BY created_at, id`, [conv])).rows as Row[];
const state = async (conv: string) => (await admin.query(`SELECT * FROM ai_conversation_state WHERE conversation_id = $1`, [conv])).rows[0] as Row;
const appts = async (where = 'true') => (await admin.query(`SELECT * FROM appointments WHERE ${where} ORDER BY starts_at`)).rows as Row[];

let n = 0;
const tc = (name: string, args: unknown) => ({ id: `call_${++n}`, name, arguments: JSON.stringify(args) });
interface ChatCall { kind: 'chat'; request: { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string }> } }
const chatCalls = () => ai.calls.filter((c) => c.kind === 'chat') as unknown as ChatCall[];
const offered = () => (chatCalls()[0]?.request.tools ?? []).map((t) => t.name);
const toolReplies = () => chatCalls().at(-1)!.request.messages.filter((m) => m.role === 'tool').map((m) => m.content);
/** Las horas libres (ISO) que devolvió la herramienta de consulta. */
/** Una hora como la escribe el modelo: la de la empresa (Guayaquil, UTC-5), sin zona. */
const wall = (d: Date): string => new Date(d.getTime() - 5 * 3_600_000).toISOString().slice(0, 16);
const slotsIn = (text: string): string[] => [...text.matchAll(/^- .+ \((\d{4}-\d{2}-\d{2})\): (.+)$/gm)].flatMap((m) => m[2]!.split(', ').map((h) => `${m[1]!}T${h}`));
/** El modelo consulta las horas, agenda la `pick`-ésima libre (con `extra`) y contesta `final`. */
const modelBooks = (type = 'T1', pick = 0, final = 'Listo, quedó agendada.', extra: Record<string, unknown> = {}): void => {
  ai.chatResult = (req) => {
    const results = req.messages.filter((m) => m.role === 'tool');
    if (results.length === 0) return { toolCalls: [tc('check_availability', { appointment_type: type, days: 3 })] };
    if (results.length === 1) return { toolCalls: [tc('book_appointment', { appointment_type: type, starts_at: slotsIn(results[0]!.content)[pick], ...extra })] };
    return { text: final };
  };
};
/** El modelo pide estas herramientas de una vez y contesta `final`. */
const modelCalls = (calls: Array<ReturnType<typeof tc>>, final = 'Voy a revisar.'): void => {
  ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: final } : { toolCalls: calls });
};

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AI_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  ai = app.get<FakeAiProvider>(AI_PROVIDER);
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  app.get(OrgDirectoryService).invalidate();
  app.get(AiPricingService).invalidate();
  app.get(AiModelPricesService).invalidate();
  app.get(AiLimitsService).invalidate();
  ai.calls.length = 0;
  ai.clearFailures();
  ai.chatResult = null;
  ai.requiresCredentials = false;
  ai.tokensPerInput = null;
  ai.chatReply = () => 'Con gusto te ayudo';
  T = { alice: await login('alice@a.test'), bob: await login('bob@b.test') };
});

describe('ajustes del agente: agenda y tipos permitidos', () => {
  it('un tipo que no permite a la IA agendar se rechaza con 409; uno de otra empresa o inexistente, con 400; con uno válido queda guardado y auditado', async () => {
    const off = await mkType({ name: 'Solo personas', ai_can_book: false });
    const ok = await mkType({ name: 'Con IA' });
    const theirs = await mkType({ name: 'De B' }, T.bob);
    const agent = await agenticAgent([]);
    const refused = await call('PUT', `/agents/${agent}/appointment-types`, T.alice, { type_ids: [off] });
    expect(refused.status).toBe(409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe('APPOINTMENT_TYPE_AI_OFF');
    for (const bad of [theirs, randomUUID()]) expect((await call('PUT', `/agents/${agent}/appointment-types`, T.alice, { type_ids: [bad] })).status).toBe(400);
    const done = await call('PUT', `/agents/${agent}/appointment-types`, T.alice, { type_ids: [ok] });
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ agenda_enabled: true, agenda_mode: 'owner', agenda_id: null, appointment_type_ids: [ok] });
    const audits = (await admin.query(`SELECT field FROM audit_logs WHERE entity_type = 'agent' AND entity_id = $1 AND field = 'appointment_types'`, [agent])).rows;
    expect(audits).toHaveLength(1);
    // Las opciones traen los tipos vigentes y si la IA puede agendarlos (solo de la empresa)
    const options = await json<{ agenda: { agendas: Array<{ id: string }>; types: Array<{ id: string; ai_can_book: boolean }> } }>(await call('GET', '/agents/options', T.alice));
    expect(options.agenda.types.map((t) => [t.id, t.ai_can_book]).sort()).toEqual([[off, false], [ok, true]].sort());
    expect(options.agenda.types.some((t) => t.id === theirs)).toBe(false);
  });

  it('la agenda: «compartida» exige una agenda vigente de la empresa y «de la persona» no lleva agenda', async () => {
    const agent = await agenticAgent([]);
    const shared = await mkAgenda();
    const theirs = await mkAgenda({}, T.bob);
    const patch = (b: Record<string, unknown>) => call('PATCH', `/agents/${agent}`, T.alice, b);
    expect((await patch({ agenda_mode: 'shared' })).status).toBe(400); // sin agenda
    expect((await patch({ agenda_mode: 'shared', agenda_id: theirs })).status).toBe(400); // de otra empresa
    expect((await patch({ agenda_id: shared })).status).toBe(400); // el modo actual es «de la persona»
    const done = await patch({ agenda_mode: 'shared', agenda_id: shared });
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ agenda_mode: 'shared', agenda_id: shared });
    expect((await call('POST', `/agendas/${shared}/archive`, T.alice)).status).toBeLessThan(300);
    expect((await patch({ agenda_mode: 'shared', agenda_id: shared })).status).toBe(400); // archivada
    const back = await patch({ agenda_mode: 'owner' });
    expect(await json(back)).toMatchObject({ agenda_mode: 'owner', agenda_id: null });
  });

  it('aislamiento A↔B: la otra empresa no ve ni cambia los tipos del agente', async () => {
    const agent = await agenticAgent([await mkType()]);
    expect((await call('PUT', `/agents/${agent}/appointment-types`, T.bob, { type_ids: [] })).status).toBe(404);
    expect((await call('GET', `/agents/${agent}`, T.bob)).status).toBe(404);
  });
});

describe('en vivo: la IA consulta las horas y agenda', () => {
  it('agenda por el mismo camino que una persona: cita del responsable, auditada con origen IA, nota interna y registro de herramientas', async () => {
    const type = await mkType({ name: 'Consulta' });
    const agent = await agenticAgent([type]);
    const conv = await mkConv();
    await inbound(conv.id, 'Quiero una cita');
    modelBooks();
    expect(await tick(later(2))).toBeDefined();
    expect(offered()).toEqual(expect.arrayContaining(['check_availability', 'book_appointment']));
    const rows = await appts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner_id: IDS.carol, type_id: type, status: 'scheduled', created_via: 'ai', contact_id: conv.contact });
    expect(toolReplies().join('\n')).toContain('Cita agendada');
    expect((await toolRows(conv.id)).map((r) => [r['tool'], r['outcome']])).toEqual([['check_availability', 'done'], ['book_appointment', 'done']]);
    expect((await notes(conv.id)).some((x) => x.includes('agendó la cita'))).toBe(true);
    const audit = (await admin.query(`SELECT source, new_value FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1`, [rows[0]!['id']])).rows[0];
    expect(audit).toMatchObject({ source: 'ai' });
    expect(audit.new_value).toMatchObject({ agent_id: agent });
    expect(await state(conv.id)).toMatchObject({ status: 'active' });
  });

  it('las reglas se exigen en el servidor aunque el modelo insista: muy pronto, fuera de horario y fuera de la rejilla de 15 minutos', async () => {
    const type = await mkType({ name: 'Consulta', min_notice_minutes: 120 });
    await agenticAgent([type]);
    const conv = await mkConv();
    await inbound(conv.id, 'Agéndame ya');
    const day = new Date(Date.now() + 3 * 24 * HOUR - 5 * HOUR).toISOString().slice(0, 10);
    const soon = wall(new Date(Date.now() + 10 * MIN));
    const night = wall(new Date(`${day}T03:00:00-05:00`));
    const offGrid = wall(new Date(`${day}T10:07:00-05:00`));
    modelCalls([tc('book_appointment', { appointment_type: 'T1', starts_at: soon }), tc('book_appointment', { appointment_type: 'T1', starts_at: night }), tc('book_appointment', { appointment_type: 'T1', starts_at: offGrid })]);
    await tick(later(2));
    expect(await appts()).toHaveLength(0);
    expect((await toolRows(conv.id)).map((r) => r['outcome'])).toEqual(['rejected', 'rejected', 'rejected']);
    expect(toolReplies()).toHaveLength(3);
  });

  it('una hora sin libre: la herramienta recibe «horas cercanas» y la cita no se crea dos veces en la misma hora', async () => {
    const type = await mkType({ name: 'Consulta' });
    await agenticAgent([type]);
    const first = await mkConv();
    const second = await mkConv(IDS.carol); // el mismo asesor: no puede estar en dos citas a la vez
    await inbound(first.id, 'Quiero una cita');
    modelBooks();
    await tick(later(2));
    const taken = (await appts())[0]!['starts_at'] as Date;
    await inbound(second.id, 'Yo también');
    ai.calls.length = 0;
    ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: 'Esa hora ya no está.' } : { toolCalls: [tc('book_appointment', { appointment_type: 'T1', starts_at: wall(taken) })] });
    await tick(later(4));
    expect(await appts()).toHaveLength(1);
    expect(toolReplies().join('\n')).toContain('Horas libres cercanas');
  });

  it('sin responsable y con la agenda «de la persona» no hay horas que ofrecer: la herramienta lo dice y la conversación pasa a una persona', async () => {
    const type = await mkType();
    await agenticAgent([type]);
    const conv = await mkConv(null);
    await inbound(conv.id, 'Quiero una cita');
    modelCalls([tc('check_availability', { appointment_type: 'T1' })], 'Te paso con una persona.');
    await tick(later(2));
    expect(await appts()).toHaveLength(0);
    expect(toolReplies().join('\n')).toContain('todavía no tiene responsable');
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('con una agenda compartida sí ofrece horas aunque la conversación no tenga responsable, y la cita queda sin asesor', async () => {
    const type = await mkType();
    const shared = await mkAgenda();
    await agenticAgent([type], { agenda_mode: 'shared', agenda_id: shared });
    const conv = await mkConv(null);
    await inbound(conv.id, 'Quiero una cita');
    modelBooks();
    await tick(later(2));
    const rows = await appts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner_id: null, agenda_id: shared, created_via: 'ai' });
    expect(toolReplies().join('\n')).toContain('Todavía no tiene asesor');
  });

  it('el tope de acciones por conversación lo fija la plataforma: pasado el tope, la herramienta rechaza y la conversación pasa a una persona', async () => {
    await admin.query(`UPDATE ai_limits SET agenda_actions_per_conversation = 1`);
    app.get(AiLimitsService).invalidate();
    const type = await mkType({ name: 'Consulta', max_active_per_contact: 5 });
    await agenticAgent([type]);
    const conv = await mkConv();
    await inbound(conv.id, 'Quiero una cita');
    modelBooks();
    await tick(later(2));
    expect(await appts()).toHaveLength(1);
    await inbound(conv.id, 'Mejor otra más', new Date(Date.now() + 3000));
    ai.calls.length = 0;
    modelBooks('T1', 3);
    await tick(later(6));
    expect(await appts()).toHaveLength(1);
    expect(toolReplies().join('\n')).toContain('pásala a una persona');
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('el máximo de citas activas del tipo por contacto también lo exige el servidor', async () => {
    const type = await mkType({ name: 'Consulta', max_active_per_contact: 1 });
    await agenticAgent([type]);
    const conv = await mkConv();
    await inbound(conv.id, 'Quiero una cita');
    modelBooks();
    await tick(later(2));
    await inbound(conv.id, 'Otra por favor', new Date(Date.now() + 3000));
    ai.calls.length = 0;
    modelBooks('T1', 4);
    await tick(later(6));
    expect(await appts()).toHaveLength(1);
    expect(toolReplies().join('\n')).toContain('ya tiene una cita');
  });

  it('un tipo al que se le quita el permiso de la IA deja de ofrecerse: sin tipos permitidos no hay herramientas de agenda', async () => {
    const type = await mkType();
    await agenticAgent([type]);
    expect((await call('PATCH', `/appointment-types/${type}`, T.alice, { ai_can_book: false })).status).toBe(200);
    const conv = await mkConv();
    await inbound(conv.id, 'Quiero una cita');
    await tick(later(2));
    expect(offered()).not.toContain('book_appointment');
    expect(offered()).not.toContain('check_availability');
    expect(await appts()).toHaveLength(0);
  });

  it('con la agenda apagada el agente no recibe herramientas de agenda', async () => {
    await agenticAgent([await mkType()], { agenda_enabled: false });
    const conv = await mkConv();
    await inbound(conv.id, 'Quiero una cita');
    await tick(later(2));
    expect(offered()).not.toContain('check_availability');
    expect(offered()).not.toContain('book_appointment');
  });
});

describe('simulador: «Probar» no escribe nada', () => {
  it('consulta y «agenda» en seco: no hay citas ni registro de herramientas, y lo que habría hecho se ve en el rastro', async () => {
    const type = await mkType();
    const agent = await agenticAgent([type]);
    modelBooks();
    const r = await call('POST', `/agents/${agent}/test`, T.alice, { message: 'Quiero una cita' });
    expect(r.status, await r.clone().text()).toBe(200);
    const body = await json<{ trace: { tool_calls: Array<{ tool: string; outcome: string; detail: string }> } }>(r);
    expect(body.trace.tool_calls.map((c) => [c.tool, c.outcome])).toEqual([['check_availability', 'simulated'], ['book_appointment', 'simulated']]);
    expect(body.trace.tool_calls[1]!.detail).toContain('agendaría');
    expect(await appts()).toHaveLength(0);
    expect((await admin.query(`SELECT count(*)::int AS n FROM ai_tool_calls`)).rows[0].n).toBe(0);
  });
});

describe('el día que nombra el cliente: la fecha la pone el servidor, aunque el modelo se equivoque', () => {
  /** Un día dentro de tres (nunca hoy, mañana ni pasado) y otro que no es ese; con las palabras y fechas de Guayaquil. */
  const dayAt = (delta: number): string => new Date(Date.now() - 5 * 3_600_000 + delta * 86_400_000).toISOString().slice(0, 10);
  const wordOf = (day: string): string => ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][new Date(`${day}T00:00:00Z`).getUTCDay()]!;
  const right = dayAt(3);
  const wrong = dayAt(5);
  const word = wordOf(right);
  interface Trace { trace: { tool_calls: Array<{ tool: string; outcome: string; detail: string }> } }
  const probe = async (message: string, calls: Array<ReturnType<typeof tc>>) => {
    const agent = await agenticAgent([await mkType({ min_notice_minutes: 0 })]);
    modelCalls(calls, 'Listo.');
    const r = await call('POST', `/agents/${agent}/test`, T.alice, { message });
    expect(r.status, await r.clone().text()).toBe(200);
    return { calls: (await json<Trace>(r)).trace.tool_calls, system: chatCalls()[0]!.request.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') };
  };

  it('le da la fecha hecha al modelo, y la palabra manda sobre una fecha mal calculada', async () => {
    const { calls, system } = await probe(`Quiero una cita el ${word}`, [tc('check_availability', { appointment_type: 'T1', day: word, from_date: wrong })]);
    expect(system).toContain(`el cliente dice «${word}»`);
    expect(system).toContain(right);
    expect(new Set(slotsIn(calls[0]!.detail).map((s) => s.slice(0, 10)))).toEqual(new Set([right]));
  });

  it('contesta si la hora pedida está libre', async () => {
    const { calls } = await probe(`¿Se puede el ${word} a las 11:15?`, [tc('check_availability', { appointment_type: 'T1', day: word, time: '11:15' }), tc('check_availability', { appointment_type: 'T1', day: word, time: '99:15' }), tc('check_availability', { appointment_type: 'T1', day: 'algún día' })]);
    expect(calls[0]!.detail).toContain(`a las 11:15 SÍ está libre (${right}T11:15)`);
    expect(calls.slice(1).map((c) => c.outcome)).toEqual(['rejected', 'rejected']);
  });

  it('si el modelo mira otras fechas y no la palabra, el día del cliente se añade a la respuesta', async () => {
    const { calls } = await probe(`¿Se puede el ${word} a las 11:15?`, [tc('check_availability', { appointment_type: 'T1', from_date: wrong, days: 1, time: '11:15' })]);
    expect(calls[0]!.detail).toContain(`El cliente dijo «${word}»`);
    expect(calls[0]!.detail).toContain(`${right}T11:15`);
    expect(new Set(slotsIn(calls[0]!.detail).map((s) => s.slice(0, 10)))).toEqual(new Set([right, wrong]));
  });

  it('no agenda en un día que no es el que dijo el cliente; en el correcto, sí', async () => {
    const { calls } = await probe(`Agéndame el ${word} a las 11:15`, [tc('book_appointment', { appointment_type: 'T1', starts_at: `${wrong}T11:15` }), tc('book_appointment', { appointment_type: 'T1', starts_at: `${right}T11:15` })]);
    expect(calls.map((c) => c.outcome)).toEqual(['rejected', 'simulated']);
    expect(calls[0]!.detail).toContain(right);
  });
});

describe('servicio: idempotencia y concurrencia', () => {
  it('repetir la misma llave devuelve la misma cita y no crea otra', async () => {
    const type = await mkType();
    const agent = await agenticAgent([type]);
    const conv = await mkConv();
    const startsAt = new Date(Date.now() + 3 * 24 * HOUR);
    startsAt.setUTCMinutes(0, 0, 0);
    const day = startsAt.toISOString().slice(0, 10);
    const at = new Date(`${day}T15:00:00Z`); // 10:00 en Guayaquil
    const book = (key: string) => inOrg(ORG_A, () => app.get(AiBookingService).book({ conversationId: conv.id, agentId: agent, key, typeId: type, allowedTypeIds: [type], agenda: { mode: 'owner', agendaId: null }, startsAt: at, durationMinutes: null, notes: null }));
    const one = await book('ai:test:1');
    const two = await book('ai:test:1');
    expect(one).toMatchObject({ status: 'booked', created: true });
    expect(two).toMatchObject({ status: 'booked', created: false, appointmentId: (one as { appointmentId: string }).appointmentId });
    expect(await appts()).toHaveLength(1);
  });

  it('dos reservas de la IA y una de una persona a la vez en la misma hora de una agenda con cupo 1: gana una sola', async () => {
    const type = await mkType();
    const shared = await mkAgenda({ capacity: 1 });
    const agent = await agenticAgent([type], { agenda_mode: 'shared', agenda_id: shared });
    const [c1, c2, c3] = [await mkConv(IDS.carol), await mkConv(IDS.eve), await mkConv(IDS.carol)];
    const day = new Date(Date.now() + 3 * 24 * HOUR).toISOString().slice(0, 10);
    const at = new Date(`${day}T15:00:00Z`);
    const aiBook = (conv: string) => inOrg(ORG_A, () => app.get(AiBookingService).book({ conversationId: conv, agentId: agent, key: `ai:race:${conv}`, typeId: type, allowedTypeIds: [type], agenda: { mode: 'shared', agendaId: shared }, startsAt: at, durationMinutes: null, notes: null }));
    const person = call('POST', '/appointments', T.alice, { conversation_id: c3.id, starts_at: at.toISOString(), agenda_id: shared }, { 'idempotency-key': `k-${randomUUID()}` });
    const results = await Promise.all([aiBook(c1.id), aiBook(c2.id), person]);
    const wins = results.filter((r) => (r instanceof Response ? r.status === 201 : r.status === 'booked' && r.created)).length;
    expect(wins).toBe(1);
    expect(await appts(`agenda_id = '${shared}'`)).toHaveLength(1);
  });

  it('aislamiento A↔B: un tipo de otra empresa no se puede agendar aunque el servicio lo reciba', async () => {
    const mine = await mkType();
    const theirs = await mkType({}, T.bob);
    const agent = await agenticAgent([mine]);
    const conv = await mkConv();
    const at = new Date(`${new Date(Date.now() + 3 * 24 * HOUR).toISOString().slice(0, 10)}T15:00:00Z`);
    const r = await inOrg(ORG_A, () => app.get(AiBookingService).book({ conversationId: conv.id, agentId: agent, key: 'ai:iso:1', typeId: theirs, allowedTypeIds: [theirs], agenda: { mode: 'owner', agendaId: null }, startsAt: at, durationMinutes: null, notes: null }));
    expect(r).toMatchObject({ status: 'refused', reason: 'type_not_allowed' });
    expect(await appts()).toHaveLength(0);
  });
});
