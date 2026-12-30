// V28 · PR 7 — La IA reprograma y cancela citas que el cliente ya tiene (ADR-79): herramientas reschedule_appointment y cancel_appointment según las reglas de cada tipo (permiso, anticipación mínima,
// máximo de reprogramaciones, motivo), alcance solo del contacto de la conversación (404 uniforme), tope de acciones, aviso al asesor, marcas «por IA» y concurrencia.
//   PUT /v1/agents/:id/appointment-types
//   GET /v1/appointments/:id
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
afterAll(async () => {
  await app.close();
  // Otras pruebas (p. ej. la vista previa de eliminar empresa) cuentan los créditos de IA de la empresa A: que no queden monederos de esta prueba
  await admin.query('TRUNCATE ai_tool_calls, ai_holds, ai_ledger, ai_wallets CASCADE');
  await admin.end();
  process.env = saved;
});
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

const DAY = 24 * HOUR;
const reschedulable = { ai_can_reschedule: true, ai_can_cancel: true };

/** Una cita ya agendada del contacto (como si la hubiera hecho una persona), a `hours` horas de ahora. */
async function mkAppt(conv: { id: string; contact: string }, type: string, hours: number, o: { owner?: string | null; rescheduleCount?: number; org?: string; status?: string } = {}): Promise<string> {
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const startsAt = new Date(Date.now() + hours * HOUR);
  const row = await admin.query(
    `INSERT INTO appointments(id, organization_id, contact_id, conversation_id, owner_id, starts_at, duration_minutes, kind, type_id, status, reminder_offsets, idempotency_key, created_by, created_via, reschedule_count)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 30, 'Consulta', $6, $7, '[]'::jsonb, $8, $9, 'manual', $10) RETURNING id`,
    [o.org ?? ORG_A, conv.contact, conv.id, owner, startsAt, type, o.status ?? 'scheduled', `seed-${randomUUID()}`, IDS.alice, o.rescheduleCount ?? 0],
  );
  return row.rows[0].id as string;
}
const apptRow = async (id: string) => (await admin.query(`SELECT * FROM appointments WHERE id = $1`, [id])).rows[0] as Row;
/** El modelo consulta las horas libres del tipo y mueve la cita `code` a la `pick`-ésima. */
const modelReschedules = (code = 'A1', pick = 0, final = 'Listo, la moví.'): void => {
  ai.chatResult = (req) => {
    const results = req.messages.filter((m) => m.role === 'tool');
    if (results.length === 0) return { toolCalls: [tc('check_availability', { appointment_type: 'T1', days: 3 })] };
    if (results.length === 1) return { toolCalls: [tc('reschedule_appointment', { appointment: code, starts_at: slotsIn(results[0]!.content)[pick] })] };
    return { text: final };
  };
};
const modelCancels = (code = 'A1', reason: string | null = 'Ya no la necesito', final = 'Listo, quedó cancelada.'): void => {
  ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: final } : { toolCalls: [tc('cancel_appointment', { appointment: code, ...(reason !== null ? { reason } : {}) })] });
};
const noticesOf = async (type: string) => (await admin.query(`SELECT user_id, appointment_id, read_at FROM notifications WHERE type = $1`, [type])).rows as Row[];

describe('en vivo: la IA reprograma', () => {
  it('mueve la cita del cliente a una hora libre: mismo asesor, conteo +1, auditoría con origen IA, aviso al asesor, nota interna y marca «por IA»', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    const before = await apptRow(id);
    await inbound(conv.id, 'Quiero cambiar mi cita');
    modelReschedules();
    await tick(later(2));
    expect(offered()).toEqual(expect.arrayContaining(['reschedule_appointment', 'cancel_appointment']));
    const guidance = chatCalls()[0]!.request.messages.map((m) => m.content).join('\n');
    expect(guidance).toContain('A1 · Consulta');
    const after = await apptRow(id);
    expect((after['starts_at'] as Date).getTime()).not.toBe((before['starts_at'] as Date).getTime());
    expect(after).toMatchObject({ owner_id: IDS.carol, status: 'scheduled', reschedule_count: 1, agenda_id: null, created_via: 'manual' });
    expect(toolReplies().join('\n')).toContain('Cita reprogramada');
    expect((await toolRows(conv.id)).map((r) => [r['tool'], r['outcome']])).toEqual([['check_availability', 'done'], ['reschedule_appointment', 'done']]);
    expect((await notes(conv.id)).some((x) => x.includes('reprogramó la cita'))).toBe(true);
    const audits = (await admin.query(`SELECT field, source FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1 ORDER BY at`, [id])).rows;
    expect(audits).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'starts_at', source: 'ai' }), expect.objectContaining({ field: 'reschedule_count', source: 'ai' })]));
    expect(await noticesOf('appointment_changed')).toEqual([expect.objectContaining({ user_id: IDS.carol, appointment_id: id, read_at: null })]);
    const view = await json<{ origin: Record<string, unknown>; starts_at: string }>(await call('GET', `/appointments/${id}`, T.alice));
    expect(view.origin).toMatchObject({ created_via: 'manual', rescheduled_by_ai: true, cancelled_by_ai: false, reschedule_count: 1 });
    expect(new Date(view.starts_at).getTime()).toBe((after['starts_at'] as Date).getTime());
  });

  it('los recordatorios se rehacen con la hora nueva (los pendientes de antes se cancelan)', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await admin.query(`UPDATE appointments SET reminder_offsets = '[60]'::jsonb WHERE id = $1`, [id]);
    await admin.query(`INSERT INTO appointment_reminders(id, organization_id, appointment_id, offset_minutes, send_at, status) SELECT gen_random_uuid(), organization_id, id, 60, starts_at - interval '60 minutes', 'scheduled' FROM appointments WHERE id = $1`, [id]);
    await inbound(conv.id, 'Cámbiala por favor');
    modelReschedules();
    await tick(later(2));
    const reminders = (await admin.query(`SELECT status, reason, send_at FROM appointment_reminders WHERE appointment_id = $1 ORDER BY send_at`, [id])).rows as Row[];
    const moved = await apptRow(id);
    expect(reminders.filter((r) => r['status'] === 'cancelled').map((r) => r['reason'])).toEqual(['rescheduled']);
    // Los que salen sin plantilla solo caben dentro de la ventana de 24 h: lo que queda abierto está a una hora de la cita nueva
    for (const r of reminders.filter((x) => x['status'] === 'scheduled')) expect((r['send_at'] as Date).getTime()).toBe((moved['starts_at'] as Date).getTime() - HOUR);
  });

  it('según el tipo: sin permiso de reprogramar la herramienta no se ofrece (y aun si el modelo la pidiera, el servidor la rechaza)', async () => {
    const type = await mkType({ name: 'Consulta', ai_can_reschedule: false, ai_can_cancel: true });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await inbound(conv.id, 'Quiero cambiar mi cita');
    modelCalls([tc('reschedule_appointment', { appointment: 'A1', starts_at: wall(new Date(Date.now() + 3 * DAY)) })]);
    await tick(later(2));
    expect(offered()).toContain('cancel_appointment');
    expect(offered()).not.toContain('reschedule_appointment');
    expect((await apptRow(id))['reschedule_count']).toBe(0);
    expect((await toolRows(conv.id)).map((r) => r['outcome'])).toEqual(['rejected']);
  });

  it('anticipación mínima: una cita demasiado cercana no se cambia por aquí y la conversación pasa a una persona', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable, ai_min_notice_minutes: 180 });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 2); // faltan 2 h y la regla pide 3
    const before = (await apptRow(id))['starts_at'] as Date;
    await inbound(conv.id, 'Quiero cambiar mi cita');
    modelCalls([tc('reschedule_appointment', { appointment: 'A1', starts_at: wall(new Date(Date.now() + 3 * DAY)) })]);
    await tick(later(2));
    expect(((await apptRow(id))['starts_at'] as Date).getTime()).toBe(before.getTime());
    expect(toolReplies().join('\n')).toContain('Falta menos de 3 horas');
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('máximo de reprogramaciones: con el tope alcanzado no se mueve más y pasa a una persona', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable, ai_max_reschedules: 2 });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30, { rescheduleCount: 2 });
    await inbound(conv.id, 'Otra vez quiero cambiarla');
    modelCalls([tc('reschedule_appointment', { appointment: 'A1', starts_at: wall(new Date(Date.now() + 3 * DAY)) })]);
    await tick(later(2));
    expect((await apptRow(id))['reschedule_count']).toBe(2);
    expect(toolReplies().join('\n')).toContain('lo máximo por aquí');
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('la hora nueva cumple las reglas del tipo como al agendar (fuera de horario o ya pasada no se acepta) y la cita no cambia', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    const before = (await apptRow(id))['starts_at'] as Date;
    await inbound(conv.id, 'Quiero cambiar mi cita');
    const day = new Date(Date.now() + 3 * DAY - 5 * HOUR).toISOString().slice(0, 10);
    const night = wall(new Date(`${day}T03:00:00-05:00`));
    modelCalls([tc('reschedule_appointment', { appointment: 'A1', starts_at: night }), tc('reschedule_appointment', { appointment: 'A1', starts_at: wall(new Date(Date.now() - HOUR)) })]);
    await tick(later(2));
    expect(((await apptRow(id))['starts_at'] as Date).getTime()).toBe(before.getTime());
    expect((await toolRows(conv.id)).map((r) => r['outcome'])).toEqual(['rejected', 'rejected']);
  });

  it('pedir la misma hora que ya tiene no cambia nada ni gasta el conteo', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    const at = wall(((await apptRow(id))['starts_at'] as Date));
    await inbound(conv.id, 'Déjala como está');
    modelCalls([tc('reschedule_appointment', { appointment: 'A1', starts_at: at })]);
    await tick(later(2));
    expect((await apptRow(id))['reschedule_count']).toBe(0);
    expect(toolReplies().join('\n')).toContain('ya está a esa hora');
  });
});

describe('en vivo: la IA cancela', () => {
  it('cancela con el motivo del cliente: sin autor, recordatorios cancelados, auditoría IA, aviso al asesor, nota y marca «Cancelada por IA»', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await admin.query(`INSERT INTO appointment_reminders(id, organization_id, appointment_id, offset_minutes, send_at, status) SELECT gen_random_uuid(), organization_id, id, 60, starts_at - interval '60 minutes', 'scheduled' FROM appointments WHERE id = $1`, [id]);
    await inbound(conv.id, 'Cancela mi cita');
    modelCancels('A1', 'Me surgió un viaje');
    await tick(later(2));
    expect(await apptRow(id)).toMatchObject({ status: 'cancelled', cancelled_by: null, cancel_reason: 'Me surgió un viaje' });
    expect((await admin.query(`SELECT status, reason FROM appointment_reminders WHERE appointment_id = $1`, [id])).rows).toEqual([{ status: 'cancelled', reason: 'appointment_cancelled' }]);
    expect((await admin.query(`SELECT source FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1 AND field = 'status'`, [id])).rows).toEqual([{ source: 'ai' }]);
    expect(await noticesOf('appointment_changed')).toEqual([expect.objectContaining({ user_id: IDS.carol, appointment_id: id })]);
    expect((await notes(conv.id)).some((x) => x.includes('canceló la cita'))).toBe(true);
    const view = await json<{ status: string; origin: Record<string, unknown> }>(await call('GET', `/appointments/${id}`, T.alice));
    expect(view).toMatchObject({ status: 'cancelled', origin: { cancelled_by_ai: true, rescheduled_by_ai: false } });
  });

  it('si el tipo exige motivo y el modelo no lo da, no cancela y le pide el motivo (no pasa a una persona); con motivo, sí', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable, ai_cancel_requires_reason: true });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await inbound(conv.id, 'Cancela mi cita');
    modelCancels('A1', null, '¿Me cuentas por qué la cancelas?');
    await tick(later(2));
    expect((await apptRow(id))['status']).toBe('scheduled');
    expect(toolReplies().join('\n')).toContain('hace falta el motivo');
    expect(await state(conv.id)).toMatchObject({ status: 'active' });
    await inbound(conv.id, 'Porque me mudo', new Date(Date.now() + 5000));
    ai.calls.length = 0;
    modelCancels('A1', 'Me mudo');
    await tick(later(8));
    expect(await apptRow(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'Me mudo' });
  });

  it('si el tipo no exige motivo, cancela sin él con un motivo por omisión', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable, ai_cancel_requires_reason: false });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await inbound(conv.id, 'Cancela mi cita');
    modelCancels('A1', null);
    await tick(later(2));
    expect(await apptRow(id)).toMatchObject({ status: 'cancelled' });
    expect(String((await apptRow(id))['cancel_reason'])).toContain('a pedido del cliente');
  });

  it('según el tipo: sin permiso de cancelar la herramienta no se ofrece; y una cita demasiado cercana no se cancela por aquí', async () => {
    const noCancel = await mkType({ name: 'Solo mover', ai_can_reschedule: true, ai_can_cancel: false });
    await agenticAgent([noCancel]);
    const conv = await mkConv();
    await mkAppt(conv, noCancel, 30);
    await inbound(conv.id, 'Cancela mi cita');
    await tick(later(2));
    expect(offered()).toContain('reschedule_appointment');
    expect(offered()).not.toContain('cancel_appointment');
    // Anticipación
    const near = await mkType({ name: 'Cercana', ...reschedulable, ai_min_notice_minutes: 240 });
    await call('PUT', `/agents/${(await admin.query(`SELECT id FROM agents LIMIT 1`)).rows[0].id as string}/appointment-types`, T.alice, { type_ids: [near] });
    const conv2 = await mkConv();
    const soon = await mkAppt(conv2, near, 3);
    await inbound(conv2.id, 'Cancela mi cita', new Date(Date.now() + 3000));
    ai.calls.length = 0;
    modelCancels('A1', 'Ya no puedo');
    await tick(later(6));
    expect((await apptRow(soon))['status']).toBe('scheduled');
    expect(toolReplies().join('\n')).toContain('Falta menos de 4 horas');
    expect(await state(conv2.id)).toMatchObject({ status: 'handed_off' });
  });
});

describe('alcance y aislamiento: solo las citas del contacto de la conversación', () => {
  it('las citas de otro contacto no aparecen ni se pueden nombrar: un código inventado se rechaza igual que una cita ajena', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const mine = await mkConv();
    const other = await mkConv(IDS.eve);
    const own = await mkAppt(mine, type, 30);
    const theirs = await mkAppt(other, type, 31, { owner: IDS.eve });
    await inbound(mine.id, 'Cancela la de mi vecino');
    modelCalls([tc('cancel_appointment', { appointment: 'A2', reason: 'x' }), tc('cancel_appointment', { appointment: 'A1', reason: 'Ya no la necesito' })]);
    await tick(later(2));
    const guidance = chatCalls()[0]!.request.messages.map((m) => m.content).join('\n');
    expect(guidance).toContain('A1 ·');
    expect(guidance).not.toContain('A2 ·');
    expect((await apptRow(own))['status']).toBe('cancelled');
    expect((await apptRow(theirs))['status']).toBe('scheduled');
    expect((await toolRows(mine.id)).map((r) => r['outcome'])).toEqual(['rejected', 'done']);
    expect(toolReplies().join('\n')).toContain('no encontré esa cita');
  });

  it('el servicio responde «no encontré» igual para una cita de otro contacto, de otra empresa, inexistente o de un tipo que el agente no tiene', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    const otherType = await mkType({ name: 'Otra', ...reschedulable });
    const bType = await mkType({ name: 'De B', ...reschedulable }, T.bob);
    const mine = await mkConv();
    const other = await mkConv(IDS.eve);
    const bContact = (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente B') RETURNING id`, [ORG_B])).rows[0].id as string;
    const bChannel = (await admin.query(`SELECT id FROM channel_accounts WHERE organization_id = $1`, [ORG_B])).rows[0].id as string;
    const bConv = (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, last_message_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'unassigned', now(), 0, '59300000001') RETURNING id`, [ORG_B, bContact, bChannel])).rows[0].id as string;
    const ids = {
      otherContact: await mkAppt(other, type, 30, { owner: IDS.eve }),
      otherOrg: await mkAppt({ id: bConv, contact: bContact }, bType, 30, { owner: IDS.bob, org: ORG_B }),
      missing: randomUUID(),
      otherType: await mkAppt(mine, otherType, 30),
    };
    const svc = app.get(AiBookingService);
    const when = new Date(Date.now() + 2 * DAY);
    for (const [name, id] of Object.entries(ids)) {
      const r = await inOrg(ORG_A, () => svc.reschedule({ conversationId: mine.id, appointmentId: id, allowedTypeIds: [type], startsAt: when }));
      const c = await inOrg(ORG_A, () => svc.cancel({ conversationId: mine.id, appointmentId: id, allowedTypeIds: [type], reason: 'x' }));
      expect(r, name).toMatchObject({ status: 'refused', reason: 'not_found' });
      expect(c, name).toMatchObject({ status: 'refused', reason: 'not_found' });
    }
    expect((await apptRow(ids.otherContact))['status']).toBe('scheduled');
    expect((await apptRow(ids.otherOrg))['status']).toBe('scheduled');
    expect((await apptRow(ids.otherType))['status']).toBe('scheduled');
  });

  it('una cita ya cancelada, completada o que ya empezó no se ofrece ni se puede cambiar', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const past = await mkAppt(conv, type, -2);
    await admin.query(`INSERT INTO appointments(id, organization_id, contact_id, conversation_id, owner_id, starts_at, duration_minutes, kind, type_id, status, cancelled_at, cancel_reason, reminder_offsets, idempotency_key, created_via) VALUES (gen_random_uuid(), $1, $2, $3, $4, now() + interval '2 days', 30, 'Consulta', $5, 'cancelled', now(), 'x', '[]'::jsonb, $6, 'manual')`, [ORG_A, conv.contact, conv.id, IDS.carol, type, `seed-${randomUUID()}`]);
    await inbound(conv.id, 'Quiero cambiar mi cita');
    await tick(later(2));
    expect(offered()).not.toContain('reschedule_appointment');
    expect(offered()).not.toContain('cancel_appointment');
    const svc = app.get(AiBookingService);
    const r = await inOrg(ORG_A, () => svc.cancel({ conversationId: conv.id, appointmentId: past, allowedTypeIds: [type], reason: 'x' }));
    expect(r).toMatchObject({ status: 'refused', reason: 'not_found' });
  });
});

describe('tope de acciones y concurrencia', () => {
  it('reprogramar y cancelar cuentan para el tope de acciones de agenda de la conversación', async () => {
    await admin.query(`UPDATE ai_limits SET agenda_actions_per_conversation = 1`);
    app.get(AiLimitsService).invalidate();
    const type = await mkType({ name: 'Consulta', ...reschedulable, max_active_per_contact: 5 });
    await agenticAgent([type]);
    const conv = await mkConv();
    const first = await mkAppt(conv, type, 30);
    const second = await mkAppt(conv, type, 50);
    await inbound(conv.id, 'Cancela la primera');
    modelCancels('A1', 'Ya no');
    await tick(later(2));
    expect((await apptRow(first))['status']).toBe('cancelled');
    await inbound(conv.id, 'Y la otra también', new Date(Date.now() + 3000));
    ai.calls.length = 0;
    modelCancels('A1', 'Ya no');
    await tick(later(6));
    expect((await apptRow(second))['status']).toBe('scheduled');
    expect(toolReplies().join('\n')).toContain('pásala a una persona');
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('dos reprogramaciones a la última hora libre del mismo asesor dejan una sola: la otra recibe «ocupada» con alternativas', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    const one = await mkConv();
    const two = await mkConv();
    const a = await mkAppt(one, type, 30);
    const b = await mkAppt(two, type, 40);
    const svc = app.get(AiBookingService);
    const slots = await inOrg(ORG_A, () => svc.slots({ conversationId: one.id, queueId: null, typeId: type, allowedTypeIds: [type], agenda: { mode: 'owner', agendaId: null }, days: 3, durationMinutes: null }));
    if (slots.status !== 'ok') throw new Error('sin horas libres');
    const target = slots.slots[3]!.startsAt;
    const [r1, r2] = await Promise.all([
      inOrg(ORG_A, () => svc.reschedule({ conversationId: one.id, appointmentId: a, allowedTypeIds: [type], startsAt: target })),
      inOrg(ORG_A, () => svc.reschedule({ conversationId: two.id, appointmentId: b, allowedTypeIds: [type], startsAt: target })),
    ]);
    const done = [r1, r2].filter((r) => r.status === 'rescheduled');
    const lost = [r1, r2].filter((r) => r.status === 'refused');
    expect(done).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ reason: expect.stringMatching(/slot_unavailable|busy/) });
    const atTarget = (await appts(`status = 'scheduled' AND starts_at = '${target.toISOString()}'`)).length;
    expect(atTarget).toBe(1);
  });

  it('un agente sin documentos que agenda y luego cancela NO pasa la conversación a una persona por «falta de respaldo»: una respuesta con una cita hecha de verdad tiene respaldo', async () => {
    await admin.query(`UPDATE ai_limits SET agenda_actions_per_conversation = 5`);
    app.get(AiLimitsService).invalidate();
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    await inbound(conv.id, 'Cámbiala por favor');
    modelReschedules();
    await tick(later(2));
    expect((await apptRow(id))['reschedule_count']).toBe(1);
    await inbound(conv.id, 'Mejor cancélala', new Date(Date.now() + 5000));
    ai.calls.length = 0;
    modelCancels('A1', 'Ya no puedo');
    await tick(later(8));
    expect((await apptRow(id))['status']).toBe('cancelled');
    expect(await state(conv.id)).toMatchObject({ status: 'active', unsupported_streak: 0 });
  });

  it('reprogramar conversando: las preguntas de la IA (sin documentos) no pasan la conversación a una persona, y al dar la hora se mueve LA MISMA cita', async () => {
    const type = await mkType({ name: 'Reunión virtual', ...reschedulable });
    await agenticAgent([type], { transfer_enabled: false });
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 30);
    const before = (await apptRow(id))['starts_at'] as Date;
    let at = 0;
    const says = async (text: string) => {
      at += 5;
      await inbound(conv.id, text, new Date(Date.now() + at * 1000));
      await tick(later(at + 3));
    };
    ai.chatReply = () => '¿Podrías decirme la razón?';
    await says('Quiero reprogramar la reunión');
    ai.chatReply = () => '¿Qué horario te gustaría?';
    await says('No puedo a esa hora');
    expect(await state(conv.id)).toMatchObject({ status: 'active' });
    modelReschedules();
    await says('10:45');
    expect(await appts()).toHaveLength(1);
    const after = await apptRow(id);
    expect(after).toMatchObject({ status: 'scheduled', reschedule_count: 1 });
    expect((after['starts_at'] as Date).getTime()).not.toBe(before.getTime());
  });

  /** La cita del cliente, pasado mañana a las 10:00 de la empresa. */
  const at10 = async (id: string): Promise<string> => {
    const day = wall(new Date(Date.now() + 2 * DAY)).slice(0, 10);
    await admin.query('UPDATE appointments SET starts_at = $2, duration_minutes = 60 WHERE id = $1', [id, `${day}T10:00:00-05:00`]);
    return day;
  };

  it('al mover una cita ofrece TODAS las horas del día, sin que ella misma se estorbe, y una hora ofrecida se acepta', async () => {
    const type = await mkType({ name: 'Reunión virtual', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 48);
    const day = await at10(id);
    await inbound(conv.id, 'Quiero reprogramar la reunión para las 10:45');
    ai.chatResult = (req) => {
      const results = req.messages.filter((m) => m.role === 'tool');
      if (results.length === 0) return { toolCalls: [tc('check_availability', { appointment_type: 'T1', from_date: day, days: 1 })] };
      if (results.length === 1) return { toolCalls: [tc('reschedule_appointment', { appointment: 'A1', starts_at: `${day}T10:45` })] };
      return { text: 'Listo, quedó a las 10:45.' };
    };
    await tick(later(2));
    const offeredTimes = slotsIn(toolReplies().find((t) => t.includes('Horas libres'))!);
    expect(offeredTimes).toEqual(expect.arrayContaining([`${day}T10:15`, `${day}T10:45`, `${day}T11:00`, `${day}T16:00`]));
    expect(await appts()).toHaveLength(1);
    expect(((await apptRow(id))['starts_at'] as Date).toISOString()).toBe(new Date(`${day}T10:45:00-05:00`).toISOString());
    // El modelo sabe qué día y qué hora es, y la fecha completa de la cita
    const system = String(chatCalls()[0]!.request.messages[0]!.content);
    expect(system).toContain(`(${wall(new Date()).slice(0, 10)}) a las`);
    expect(system).toContain(`(${day}) a las 10:00`);
  });

  it('si el modelo se equivoca de día, se le dice qué día entendió el servidor y se corrige en el mismo turno', async () => {
    const type = await mkType({ name: 'Reunión virtual', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    const id = await mkAppt(conv, type, 48);
    const day = await at10(id);
    const wrong = wall(new Date(Date.now() - DAY)).slice(0, 10);
    await inbound(conv.id, 'Quiero mover la cita a las 11');
    ai.chatResult = (req) => {
      const results = req.messages.filter((m) => m.role === 'tool');
      if (results.length === 0) return { toolCalls: [tc('reschedule_appointment', { appointment: 'A1', starts_at: `${wrong}T11:00` })] };
      if (results.length === 1) return { toolCalls: [tc('reschedule_appointment', { appointment: 'A1', starts_at: `${day}T11:00` })] };
      return { text: 'Listo, quedó a las 11:00.' };
    };
    await tick(later(2));
    expect(toolReplies()[0]).toContain(`(${wrong}) a las 11:00; ahora es`);
    expect(((await apptRow(id))['starts_at'] as Date).toISOString()).toBe(new Date(`${day}T11:00:00-05:00`).toISOString());
  });

  it('hablar de otra cosa sin respaldo sigue pasando a una persona, aunque el agente tenga agenda', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    await inbound(conv.id, 'Cuéntame sobre la garantía');
    await tick(later(2));
    await inbound(conv.id, 'Y sobre los repuestos', new Date(Date.now() + 5000));
    await tick(later(8));
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off', reason: 'no_support' });
  });

  /** El modelo se equivoca: en vez de mover la cita, agenda otra del tipo `code`. */
  const modelBooks = (code: string): void => {
    ai.chatResult = (req) => {
      const results = req.messages.filter((m) => m.role === 'tool');
      if (results.length === 0) return { toolCalls: [tc('check_availability', { appointment_type: code, days: 3 })] };
      if (results.length === 1) return { toolCalls: [tc('book_appointment', { appointment_type: code, starts_at: slotsIn(results[0]!.content)[0] })] };
      return { text: 'Un momento.' };
    };
  };

  it('si el cliente pide cambiar su cita, el servidor no deja agendar otra (ni de otro tipo, ni con cupo para varias) y le dice al modelo cuál mover', async () => {
    const other = await mkType({ name: 'A otro tipo', ...reschedulable, max_active_per_contact: 5 });
    const type = await mkType({ name: 'Z reunión', ...reschedulable, max_active_per_contact: 5 });
    await agenticAgent([other, type]);
    for (const code of ['T1', 'T2']) {
      const conv = await mkConv();
      const id = await mkAppt(conv, type, 30);
      await inbound(conv.id, 'Quiero reprogramar la reunión');
      modelBooks(code);
      await tick(later(2));
      expect(await appts(`contact_id = '${conv.contact}'`)).toEqual([expect.objectContaining({ id })]);
      expect(toolReplies().join('\n')).toContain('quedarían las dos');
      expect(toolReplies().join('\n')).toContain('reschedule_appointment (A1 · Z reunión');
      expect(await state(conv.id)).toMatchObject({ status: 'active' });
    }
  });

  it('si esa cita no se puede mover por aquí, tampoco agenda otra: pasa a una persona', async () => {
    const fixed = await mkType({ name: 'Fija', ai_can_reschedule: false, ai_can_cancel: false });
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    await mkAppt(conv, fixed, 30);
    await inbound(conv.id, 'Quiero cambiar mi cita');
    modelBooks('T1');
    await tick(later(2));
    expect(await appts(`contact_id = '${conv.contact}'`)).toHaveLength(1);
    expect(await state(conv.id)).toMatchObject({ status: 'handed_off' });
  });

  it('una cita nueva que no es un cambio se sigue agendando aunque ya tenga otra', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable, max_active_per_contact: 2 });
    await agenticAgent([type]);
    const conv = await mkConv();
    await mkAppt(conv, type, 30);
    await inbound(conv.id, 'Quiero agendar una cita para mi hermana');
    modelBooks('T1');
    await tick(later(2));
    expect(await appts(`contact_id = '${conv.contact}'`)).toHaveLength(2);
  });

  it('el simulador «Probar» no ofrece reprogramar ni cancelar (no hay un cliente con citas) y no escribe nada', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    const agent = await agenticAgent([type]);
    modelCalls([tc('check_availability', { appointment_type: 'T1' })], 'Hay horas.');
    const r = await call('POST', `/agents/${agent}/test`, T.alice, { message: 'Quiero cambiar mi cita' });
    expect(r.status, await r.clone().text()).toBe(200);
    expect(offered()).not.toContain('reschedule_appointment');
    expect(offered()).not.toContain('cancel_appointment');
    expect((await admin.query(`SELECT count(*)::int AS n FROM ai_tool_calls`)).rows[0].n).toBe(0);
  });
});

describe('el enlace de la videollamada que el cliente ya tiene', () => {
  const MEET = 'https://meet.google.com/abc-defg-hij';
  const ASK = 'Puedes enviarme el enlace de la reunión';
  async function mkMeeting(conv: { id: string; contact: string }, type: string, hours: number, meeting: { state: string; url: string | null }, o: Parameters<typeof mkAppt>[3] = {}): Promise<string> {
    const id = await mkAppt(conv, type, hours, o);
    await admin.query(`UPDATE appointments SET video_call = true, calendar_sync = true WHERE id = $1`, [id]);
    await admin.query(`INSERT INTO appointment_calendar_events(id, organization_id, appointment_id, meeting_state, meeting_url) VALUES (gen_random_uuid(), $1, $2, $3, $4)`, [o.org ?? ORG_A, id, meeting.state, meeting.url]);
    return id;
  }
  const ready = { state: 'ready', url: MEET };
  const prompt = () => chatCalls().at(-1)!.request.messages.map((m) => m.content).join('\n');
  const aiTexts = async (conv: string) => (await messagesOf(conv)).filter((m) => m['sender_type'] === 'ai').map((m) => String(m['body']));

  it('se lo da al modelo y sale en el chat, aunque el modelo lo olvide, el agente no tenga agenda y la cita sea de un tipo que no maneja', async () => {
    const type = await mkType({ name: 'Reunión virtual', ai_can_book: false });
    await agenticAgent([], { agenda_enabled: false, transfer_enabled: false });
    const conv = await mkConv();
    await mkMeeting(conv, type, 30, ready);
    await inbound(conv.id, ASK);
    ai.chatReply = () => 'Claro, con gusto.';
    await tick(later(2));
    expect(prompt()).toContain(MEET);
    expect(await aiTexts(conv.id)).toEqual([`Claro, con gusto.\n\nEste es el enlace de tu videollamada: ${MEET}`]);
    // Tiene respaldo: no suma a la racha que pasa la conversación a una persona
    expect(await state(conv.id)).toMatchObject({ status: 'active', unsupported_streak: 0 });
  });

  it('también con la reunión ya empezada; no con una terminada, cancelada o de otro contacto', async () => {
    const type = await mkType({ name: 'Reunión virtual' });
    await agenticAgent([type]);
    const now = await mkConv();
    await mkMeeting(now, type, -0.2, ready); // empezó hace 12 minutos y dura 30
    await inbound(now.id, ASK);
    await tick(later(2));
    expect((await aiTexts(now.id)).join()).toContain(MEET);

    const other = await mkConv();
    await mkMeeting(other, type, -2, ready);
    const gone = await mkMeeting(other, type, 30, ready);
    await admin.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'No puede' WHERE id = $1`, [gone]);
    ai.calls.length = 0;
    await inbound(other.id, ASK);
    await tick(later(4));
    expect(chatCalls()).toHaveLength(1);
    expect(prompt()).not.toContain('meet.google.com');
    expect((await aiTexts(other.id)).join()).not.toContain('meet.google.com');
  });

  it('si Google aún no lo entrega, el modelo lo sabe y no se agrega ninguno', async () => {
    const type = await mkType({ name: 'Reunión virtual' });
    await agenticAgent([type]);
    const conv = await mkConv();
    await mkMeeting(conv, type, 30, { state: 'pending', url: null });
    await inbound(conv.id, ASK);
    await tick(later(2));
    expect(prompt()).toContain('todavía se está creando');
    expect((await aiTexts(conv.id)).join()).not.toContain('meet.google.com');
  });

  it('al reprogramar, la herramienta le devuelve el enlace de siempre', async () => {
    const type = await mkType({ name: 'Consulta', ...reschedulable });
    await agenticAgent([type]);
    const conv = await mkConv();
    await mkMeeting(conv, type, 30, ready);
    await inbound(conv.id, 'Quiero cambiar mi cita');
    modelReschedules();
    await tick(later(2));
    expect(toolReplies().join('\n')).toContain(`el enlace sigue siendo el mismo; envíaselo al cliente: ${MEET}`);
  });

  it('la sugerencia de respuesta para la persona también lo conoce', async () => {
    const type = await mkType({ name: 'Reunión virtual' });
    await agenticAgent([type], { suggestions_enabled: true });
    const conv = await mkConv();
    await mkMeeting(conv, type, 30, ready);
    await inbound(conv.id, ASK, new Date());
    const r = await call('POST', `/conversations/${conv.id}/ai/suggest`, T.alice);
    expect(r.status, await r.clone().text()).toBe(200);
    expect(prompt()).toContain(MEET);
  });
});
