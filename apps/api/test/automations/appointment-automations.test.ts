// V28 PR 5b — Citas en las automatizaciones (ADR-79, §3.8): disparadores, condiciones, «Asignar asesor a la cita», citas sin asesor en una agenda compartida y sus avisos. Sin rutas nuevas.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgendasModule } from '../../src/modules/agendas';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { AutomationsJob, AutomationsModule } from '../../src/modules/automations';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { NotificationsModule } from '../../src/modules/notifications';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TagsModule } from '../../src/modules/tags';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, TagsModule, ChannelsModule, QueuesModule, TemplatesModule, InboxModule, AgendasModule, NotificationsModule, AutomationsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
const HOUR = 3_600_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
let channelA = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE automation_run_steps, automation_runs, automations, notifications, appointment_reminders, appointments, appointment_types, agendas, user_hours, business_hours, response_timers, messages, conversation_participants, conversations, stage_history, opportunities, pipeline_stages, pipelines, contact_tags, tags, contact_phones, contacts, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.eve, 'eve@a.test', 'Eva Mora'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.eve, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const expectStatus = async (r: Response, status: number): Promise<Response> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return r;
};

interface Appt { id: string; status: string; owner: { id: string } | null; agenda: { id: string } | null }
interface Rule { id: string }
interface Run { status: string; reason: string | null; event_type: string; steps: Array<{ action: string; outcome: string; detail: string | null }> }
interface Notice { type: string; read_at: string | null; appointment: { id: string; contact: { name: string } } | null }
interface Dry { meets: boolean; actions: Array<{ action: string; would: string; detail: string }> }

/** Un día a 3 días vista, en UTC (la zona de las empresas de la prueba). */
const DAY = new Date(Date.now() + 72 * HOUR).toISOString().slice(0, 10);
const at = (hhmm: string): string => `${DAY}T${hhmm}:00.000Z`;

let seq = 0;
async function mkConv(owner: string | null = IDS.carol, org = ORG_A): Promise<{ conversation: string; contact: string }> {
  seq += 1;
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  const conversation = (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), now(), 0, $7) RETURNING id`, [org, contact, channelA, owner ? 'working' : 'unassigned', owner, owner ? new Date() : null, phone.replace('+', '')])).rows[0].id as string;
  return { conversation, contact };
}

const book = (conversation: string, hhmm: string, extra: Record<string, unknown> = {}, token = T.alice) =>
  call('POST', '/appointments', token, { conversation_id: conversation, starts_at: at(hhmm), ...extra }, { 'idempotency-key': `k-${randomUUID()}` });
const booked = async (conversation: string, hhmm: string, extra: Record<string, unknown> = {}, token = T.alice): Promise<Appt> => json<Appt>(await expectStatus(await book(conversation, hhmm, extra, token), 201));
const agenda = async (name = 'Sala', capacity = 5): Promise<string> => (await json<{ id: string }>(await expectStatus(await call('POST', '/agendas', T.alice, { name, capacity }), 201))).id;
const mkTag = async (name: string): Promise<string> => (await json<{ id: string }>(await call('POST', '/tags', T.alice, { name }))).id;
const rule = async (name: string, trigger: string, actions: unknown[], conditions: unknown[] = [], token = T.alice): Promise<Rule> => {
  const created = await json<Rule>(await expectStatus(await call('POST', '/automations', token, { name, trigger: { type: trigger, filter: {} }, conditions, actions }), 201));
  await expectStatus(await call('POST', `/automations/${created.id}/activate`, token), 200);
  return created;
};
const runs = async (id: string): Promise<Run[]> => (await json<{ items: Run[] }>(await call('GET', `/automations/${id}/runs?limit=100`, T.alice))).items;
async function drain(): Promise<void> {
  const job = app.get(AutomationsJob, { strict: false });
  for (let i = 0; i < 10; i += 1) if ((await job.run(new Date())) === 0) break;
}
const row = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>> => (await admin.query(sql, params)).rows[0] as Record<string, unknown>;
const apptRow = (id: string) => row('SELECT owner_id, status FROM appointments WHERE id = $1', [id]);
const notices = async (token: string): Promise<Notice[]> => (await json<{ items: Notice[] }>(await call('GET', '/notifications?limit=50', token))).items;
const hours = (user: string, from: number, to: number) => admin.query(`INSERT INTO user_hours(id, organization_id, user_id, days) VALUES (gen_random_uuid(), $1, $2, $3::jsonb)`, [ORG_A, user, JSON.stringify(Array.from({ length: 7 }, () => [[from, to]]))]);
async function department(members: string[]): Promise<string> {
  const id = (await json<{ id: string }>(await expectStatus(await call('POST', '/queues', T.alice, { name: `Atención ${randomUUID().slice(0, 6)}` }), 201))).id;
  await expectStatus(await call('PUT', `/queues/${id}/members`, T.alice, { members: members.map((user_id) => ({ user_id, active: true, weight: 1 })) }), 200);
  await expectStatus(await call('PATCH', `/queues/${id}`, T.alice, { distribution_on: true }), 200);
  return id;
}
const assign = (mode: 'user' | 'queue' | 'conversation_owner', extra: Record<string, unknown> = {}) => ({ type: 'assign_appointment_owner', mode, ...extra });

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER', 'HTTP_OUT_PROVIDER', 'CAPI_PROVIDER', 'WHATSAPP_PROVIDER', 'PROVIDER_CREDENTIALS_KEY']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: process.env['TEST_LOG'] ?? 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AI_PROVIDER: 'fake', HTTP_OUT_PROVIDER: 'fake', CAPI_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: randomBytes(32).toString('base64') });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => {
  await app.close();
  await admin.end();
  process.env = saved;
});
beforeEach(async () => {
  await seed();
  app.get(OrgDirectoryService).invalidate();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test') };
  const ch = await expectStatus(await call('POST', '/channels', T.alice, { name: 'Ventas', waba_id: '1234567890123', phone_number_id: '1090123456789', access_token: FAKE_WHATSAPP_TOKEN }), 201);
  channelA = (await json<{ id: string }>(ch)).id;
});

describe('cita sin asesor en una agenda compartida', () => {
  it('solo la administración la agenda, en una agenda compartida; avisa «sin asesor» a la administración y a nadie más', async () => {
    const sala = await agenda();
    const { conversation, contact } = await mkConv(null);
    const options = await json<{ blocked: string | null; needs_agenda: boolean }>(await call('GET', `/appointments/options?conversation_id=${conversation}`, T.alice));
    expect(options).toMatchObject({ blocked: null, needs_agenda: true });
    const refused = await expectStatus(await book(conversation, '10:00'), 409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe('CONVERSATION_UNASSIGNED');
    await expectStatus(await call('GET', `/appointments/availability?date=${DAY}&conversation_id=${conversation}&duration_minutes=30`, T.alice), 409);
    await expectStatus(await call('GET', `/appointments/availability?date=${DAY}&conversation_id=${conversation}&duration_minutes=30&agenda_id=${sala}`, T.alice), 200);
    expect((await book(conversation, '10:00', { agenda_id: sala }, T.carol)).status).toBe(404); // un asesor no ve conversaciones sin asignar

    const appt = await booked(conversation, '10:00', { agenda_id: sala });
    expect(appt.owner).toBeNull();
    const mine = (await notices(T.alice)).filter((n) => n.type === 'appointment_unassigned');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.appointment!.id).toBe(appt.id);
    expect((await notices(T.carol)).filter((n) => n.type.startsWith('appointment_'))).toEqual([]);
    expect(await notices(T.bob)).toEqual([]);
    expect((await row('SELECT owner_id FROM contacts WHERE id = $1', [contact]))['owner_id']).toBeNull();
  });
});

describe('disparadores y condiciones', () => {
  it('agendar, reprogramar (cada vez), cancelar y completar disparan sus reglas; cambiar solo la duración no es reprogramar', async () => {
    const tag = await mkTag('Cita');
    const rules = {
      scheduled: await rule('Al agendar', 'appointment_scheduled', [{ type: 'add_tag', tag_id: tag }]),
      rescheduled: await rule('Al reprogramar', 'appointment_rescheduled', [{ type: 'add_tag', tag_id: tag }]),
      cancelled: await rule('Al cancelar', 'appointment_cancelled', [{ type: 'add_tag', tag_id: tag }]),
      completed: await rule('Al completar', 'appointment_completed', [{ type: 'add_tag', tag_id: tag }]),
    };
    const a = await booked((await mkConv()).conversation, '10:00');
    const b = await booked((await mkConv(IDS.eve)).conversation, '10:00');
    await expectStatus(await call('PATCH', `/appointments/${a.id}`, T.alice, { duration_minutes: 45 }), 200);
    await expectStatus(await call('PATCH', `/appointments/${a.id}`, T.alice, { starts_at: at('12:00') }), 200);
    await expectStatus(await call('PATCH', `/appointments/${a.id}`, T.alice, { starts_at: at('13:00') }), 200);
    await expectStatus(await call('POST', `/appointments/${a.id}/cancel`, T.alice, { reason: 'No puede' }), 200);
    await expectStatus(await call('POST', `/appointments/${b.id}/complete`, T.alice), 200);
    expect(await runs(rules.scheduled.id)).toHaveLength(2);
    expect(await runs(rules.rescheduled.id)).toHaveLength(2);
    expect(await runs(rules.cancelled.id)).toHaveLength(1);
    expect(await runs(rules.completed.id)).toHaveLength(1);
  });

  it('filtran por tipo, agenda, con o sin asesor, quién la creó y estado', async () => {
    const tag = await mkTag('Cita');
    const sala = await agenda();
    const type = (await json<{ id: string }>(await expectStatus(await call('POST', '/appointment-types', T.alice, { name: 'Asesoría', modality: 'phone' }), 201))).id;
    const add = [{ type: 'add_tag', tag_id: tag }];
    const cases: Array<[string, unknown, number]> = [
      ['tipo', { field: 'appointment_type', op: 'eq', value: type }, 1],
      ['otro tipo', { field: 'appointment_type', op: 'neq', value: type }, 1],
      ['agenda', { field: 'appointment_agenda', op: 'eq', value: sala }, 1],
      ['personal', { field: 'appointment_agenda', op: 'is_unset' }, 1],
      ['sin asesor', { field: 'appointment_owner', op: 'is_unset' }, 1],
      ['de carol', { field: 'appointment_owner', op: 'eq', value: IDS.carol }, 1],
      ['a mano', { field: 'appointment_created_by', op: 'eq', value: 'manual' }, 2],
      ['por la IA', { field: 'appointment_created_by', op: 'eq', value: 'ai' }, 0],
      ['agendada', { field: 'appointment_status', op: 'eq', value: 'scheduled' }, 2],
    ];
    const created: Array<[string, Rule, number]> = [];
    for (const [name, condition, expected] of cases) created.push([name, await rule(name, 'appointment_scheduled', add, [condition]), expected]);
    await booked((await mkConv()).conversation, '10:00', { type_id: type });
    await booked((await mkConv(null)).conversation, '11:00', { agenda_id: sala });
    for (const [name, r, expected] of created) expect(await runs(r.id), name).toHaveLength(expected);
  });

  it('una condición de cita exige un disparador de citas y que lo que nombra exista en la empresa', async () => {
    const tag = await mkTag('Cita');
    const bad = async (trigger: string, conditions: unknown[], actions: unknown[] = [{ type: 'add_tag', tag_id: tag }]) =>
      expect((await call('POST', '/automations', T.alice, { name: `R ${randomUUID().slice(0, 8)}`, trigger: { type: trigger, filter: {} }, conditions, actions })).status, JSON.stringify([trigger, conditions, actions])).toBe(400);
    const GHOST = '00000000-0000-4000-8000-00000000dead';
    await bad('contact_created', [{ field: 'appointment_status', op: 'eq', value: 'scheduled' }]);
    await bad('appointment_scheduled', [{ field: 'appointment_agenda', op: 'eq', value: GHOST }]);
    await bad('appointment_scheduled', [{ field: 'appointment_type', op: 'eq', value: GHOST }]);
    await bad('appointment_scheduled', [{ field: 'appointment_owner', op: 'eq', value: IDS.bob }]);
    await bad('appointment_scheduled', [{ field: 'appointment_status', op: 'eq', value: 'otro' }]);
    await bad('appointment_scheduled', [], [assign('user')]);
    await bad('appointment_scheduled', [], [assign('user', { user_id: IDS.bob })]);
    await bad('appointment_scheduled', [], [assign('queue', { queue_id: GHOST })]);
    await bad('appointment_scheduled', [], [assign('conversation_owner', { user_id: IDS.carol })]);
  });
});

describe('«Asignar asesor a la cita»', () => {
  const unassignedAppt = async (hhmm = '10:00'): Promise<{ appt: Appt; conversation: string; contact: string }> => {
    const sala = await agenda(`Sala ${randomUUID().slice(0, 6)}`);
    const { conversation, contact } = await mkConv(null);
    return { appt: await booked(conversation, hhmm, { agenda_id: sala }), conversation, contact };
  };

  it('da la cita a la persona y, si no tienen responsable, la conversación y el contacto; avisa y da por leído «sin asesor»', async () => {
    const r = await rule('Para Carolina', 'appointment_scheduled', [assign('user', { user_id: IDS.carol, also_owner: true })], [{ field: 'appointment_owner', op: 'is_unset' }]);
    const { appt, conversation, contact } = await unassignedAppt();
    await drain();
    const [run] = await runs(r.id);
    expect(run!.status, JSON.stringify(run)).toBe('done');
    expect(run!.steps[0]!.detail).toBe('Asesor asignado a la cita (y a la conversación y el contacto)');
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.carol);
    expect(await row('SELECT owner_id, status, assignment_source FROM conversations WHERE id = $1', [conversation])).toMatchObject({ owner_id: IDS.carol, status: 'pending', assignment_source: 'manual' });
    expect((await row('SELECT owner_id FROM contacts WHERE id = $1', [contact]))['owner_id']).toBe(IDS.carol);
    expect((await row(`SELECT source FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1 AND field = 'owner_id'`, [appt.id]))['source']).toBe('automation');
    expect(Number((await row(`SELECT count(*) AS n FROM messages WHERE conversation_id = $1 AND kind = 'note' AND body LIKE 'Una automatización asignó%'`, [conversation]))['n'])).toBe(1);
    const carol = (await notices(T.carol)).filter((n) => n.type === 'appointment_assigned');
    expect(carol.map((n) => n.appointment!.id)).toEqual([appt.id]);
    const admins = (await notices(T.alice)).filter((n) => n.type === 'appointment_unassigned');
    expect(admins).toHaveLength(1);
    expect(admins[0]!.read_at).not.toBeNull();
    expect(await notices(T.bob)).toEqual([]);
  });

  it('sin «también responsable» no toca la conversación ni el contacto', async () => {
    await rule('Para Carolina', 'appointment_scheduled', [assign('user', { user_id: IDS.carol })]);
    const { appt, conversation, contact } = await unassignedAppt();
    await drain();
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.carol);
    expect(await row('SELECT owner_id, status FROM conversations WHERE id = $1', [conversation])).toMatchObject({ owner_id: null, status: 'unassigned' });
    expect((await row('SELECT owner_id FROM contacts WHERE id = $1', [contact]))['owner_id']).toBeNull();
  });

  it('no asigna a quien no atiende a esa hora ni a quien ya tiene otra cita: queda anotado en el historial', async () => {
    const r = await rule('Para Carolina', 'appointment_scheduled', [assign('user', { user_id: IDS.carol })], [{ field: 'appointment_owner', op: 'is_unset' }]);
    await hours(IDS.carol, 14 * 60, 18 * 60);
    const early = await unassignedAppt('10:00');
    await drain();
    expect((await runs(r.id))[0]!.steps[0]).toMatchObject({ outcome: 'skipped', detail: 'Esa persona no atiende a la hora de la cita' });
    expect((await apptRow(early.appt.id))['owner_id']).toBeNull();
    await booked((await mkConv(IDS.carol)).conversation, '15:00');
    const clash = await unassignedAppt('15:00');
    await drain();
    expect((await runs(r.id)).find((x) => x.steps[0]?.detail === 'Esa persona ya tiene otra cita a esa hora')).toBeDefined();
    expect((await apptRow(clash.appt.id))['owner_id']).toBeNull();
  });

  it('en un departamento reparte solo entre quienes atienden a esa hora y están libres', async () => {
    const queue = await department([IDS.carol, IDS.eve]);
    const r = await rule('Reparto', 'appointment_scheduled', [assign('queue', { queue_id: queue, also_owner: true })], [{ field: 'appointment_owner', op: 'is_unset' }]);
    await hours(IDS.carol, 14 * 60, 18 * 60);
    const first = await unassignedAppt('10:00');
    await drain();
    expect((await apptRow(first.appt.id))['owner_id']).toBe(IDS.eve);
    expect(await row('SELECT owner_id, assignment_source FROM conversations WHERE id = $1', [first.conversation])).toMatchObject({ owner_id: IDS.eve, assignment_source: 'distribution' });
    const second = await unassignedAppt('10:00'); // Eva ya está ocupada y Carolina no atiende
    await drain();
    expect((await apptRow(second.appt.id))['owner_id']).toBeNull();
    expect((await runs(r.id)).find((x) => x.steps[0]?.detail === 'Nadie del departamento puede atender a la hora de la cita')).toBeDefined();
    await expectStatus(await call('PATCH', `/queues/${queue}`, T.alice, { distribution_on: false }), 200);
    await unassignedAppt('16:00');
    await drain();
    expect((await runs(r.id)).find((x) => x.steps[0]?.detail === 'El departamento tiene el reparto apagado')).toBeDefined();
  });

  it('«al responsable de la conversación»', async () => {
    const sala = await agenda();
    const { conversation } = await mkConv(IDS.carol);
    const appt = await booked(conversation, '10:00', { agenda_id: sala });
    await admin.query('UPDATE appointments SET owner_id = NULL WHERE id = $1', [appt.id]);
    const r = await rule('Al reprogramar', 'appointment_rescheduled', [assign('conversation_owner')]);
    await expectStatus(await call('PATCH', `/appointments/${appt.id}`, T.alice, { starts_at: at('11:00') }), 200);
    await drain();
    expect((await runs(r.id))[0]!.status).toBe('done');
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.carol);
  });

  it('desde otro disparador actúa sobre la próxima cita agendada del contacto y, sin ninguna, lo anota', async () => {
    const field = (await json<{ key: string }>(await expectStatus(await call('POST', '/custom-fields', T.alice, { name: 'Sede', type: 'text' }), 201))).key;
    const r = await (async () => {
      const created = await json<Rule>(await expectStatus(await call('POST', '/automations', T.alice, { name: 'Por sede', trigger: { type: 'field_changed', filter: { field } }, actions: [assign('user', { user_id: IDS.eve })] }), 201));
      await expectStatus(await call('POST', `/automations/${created.id}/activate`, T.alice), 200);
      return created;
    })();
    const without = (await mkConv()).contact;
    await expectStatus(await call('PATCH', `/contacts/${without}`, T.alice, { custom_fields: { [field]: 'Norte' } }), 200);
    await drain();
    expect((await runs(r.id))[0]!.steps[0]).toMatchObject({ outcome: 'skipped', detail: 'El contacto no tiene una cita agendada' });
    const { conversation, contact } = await mkConv();
    const later = await booked(conversation, '16:00');
    const next = await booked(conversation, '12:00');
    await expectStatus(await call('PATCH', `/contacts/${contact}`, T.alice, { custom_fields: { [field]: 'Sur' } }), 200);
    await drain();
    expect((await apptRow(next.id))['owner_id']).toBe(IDS.eve);
    expect((await apptRow(later.id))['owner_id']).toBe(IDS.carol);
  });

  it('una cita ya cerrada no cambia de asesor', async () => {
    const r = await rule('Al completar', 'appointment_completed', [assign('user', { user_id: IDS.eve })]);
    const appt = await booked((await mkConv()).conversation, '10:00');
    await expectStatus(await call('POST', `/appointments/${appt.id}/complete`, T.alice), 200);
    await drain();
    expect((await runs(r.id))[0]!.steps[0]).toMatchObject({ outcome: 'skipped', detail: 'La cita ya está cerrada' });
  });

  it('la prueba en seco dice qué haría sin escribir ni gastar el turno del departamento', async () => {
    const queue = await department([IDS.carol]);
    const r = await rule('Reparto', 'appointment_cancelled', [assign('queue', { queue_id: queue })]);
    const { appt, contact } = await unassignedAppt();
    const dry = await json<Dry>(await expectStatus(await call('POST', `/automations/${r.id}/test`, T.alice, { contact_id: contact }), 200));
    expect(dry.actions[0]).toMatchObject({ would: 'do', detail: 'Asignaría el asesor de la cita con el reparto del departamento' });
    expect((await apptRow(appt.id))['owner_id']).toBeNull();
    expect(Number((await row('SELECT count(*) AS n FROM queue_distribution_state'))['n'])).toBe(0);
    await hours(IDS.carol, 14 * 60, 18 * 60);
    const none = await json<Dry>(await call('POST', `/automations/${r.id}/test`, T.alice, { contact_id: contact }));
    expect(none.actions[0]).toMatchObject({ would: 'skip' });
  });

  it('A↔B: las reglas de otra empresa no reaccionan a las citas de A y B no ve nada', async () => {
    const bTag = (await json<{ id: string }>(await call('POST', '/tags', T.bob, { name: 'De B' }))).id;
    const theirs = await json<Rule>(await expectStatus(await call('POST', '/automations', T.bob, { name: 'B', trigger: { type: 'appointment_scheduled', filter: {} }, actions: [{ type: 'add_tag', tag_id: bTag }] }), 201));
    await expectStatus(await call('POST', `/automations/${theirs.id}/activate`, T.bob), 200);
    const { appt, contact } = await unassignedAppt();
    await drain();
    expect(Number((await row('SELECT count(*) AS n FROM automation_runs'))['n'])).toBe(0);
    expect((await call('POST', `/automations/${theirs.id}/test`, T.bob, { contact_id: contact })).status).toBe(404);
    expect((await call('GET', `/appointments/${appt.id}`, T.bob)).status).toBe(404);
    expect(await notices(T.bob)).toEqual([]);
  });
});

describe('traspaso de citas', () => {
  it('quien recibe el contacto recibe el aviso; si ya tenía otra cita a esa hora, se avisa a la administración', async () => {
    const { conversation } = await mkConv(IDS.carol);
    const appt = await booked(conversation, '10:00');
    await booked((await mkConv(IDS.eve)).conversation, '10:00');
    await expectStatus(await call('POST', `/conversations/${conversation}/transfer`, T.alice, { to_user_id: IDS.eve }), 200);
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.eve);
    expect((await notices(T.eve)).filter((n) => n.type === 'appointment_assigned').map((n) => n.appointment!.id)).toEqual([appt.id]);
    await expect.poll(async () => (await notices(T.alice)).filter((n) => n.type === 'appointment_clash').map((n) => n.appointment!.id), { timeout: 10_000 }).toEqual([appt.id]);
    // El aviso de quien atendía deja de verse: la cita ya no es suya
    expect((await notices(T.carol)).filter((n) => n.type.startsWith('appointment_'))).toEqual([]);
  });
});

describe('una cita sin asesor pasa a quien se hace cargo de la conversación', () => {
  const NOTE = `SELECT body FROM messages WHERE conversation_id = $1 AND sender_type = 'system' ORDER BY created_at, id`;
  const noteBodies = async (conversation: string): Promise<string[]> => (await admin.query(NOTE, [conversation])).rows.map((r) => r.body as string);
  /** Una conversación sin asesor con su cita en una agenda compartida (y, si se pide, ya puesta en un departamento). */
  async function ownerless(hhmm = '10:00', queue?: string): Promise<{ conversation: string; contact: string; appt: Appt }> {
    const c = await mkConv(null);
    if (queue) await admin.query('UPDATE conversations SET queue_id = $2 WHERE id = $1', [c.conversation, queue]);
    const appt = await booked(c.conversation, hhmm, { agenda_id: await agenda(`Sala ${randomUUID().slice(0, 6)}`) });
    expect(appt.owner).toBeNull();
    return { ...c, appt };
  }
  const unread = async (token: string, appointment: string) => (await notices(token)).filter((n) => n.type === 'appointment_unassigned' && n.appointment!.id === appointment && n.read_at === null);

  it('al tomar el chat: la cita pasa a esa persona, queda la nota y «sin asesor» se da por leído', async () => {
    const { conversation, appt } = await ownerless();
    expect(await unread(T.alice, appt.id)).toHaveLength(1);
    await expectStatus(await call('POST', `/conversations/${conversation}/take`, T.alice), 200);
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.alice);
    expect(await unread(T.alice, appt.id)).toEqual([]);
    expect(await noteBodies(conversation)).toContain('La cita que estaba sin asesor quedó con quien tomó la conversación.');
    // quien se la queda por su propia acción no se avisa a sí mismo
    expect((await notices(T.alice)).filter((n) => n.type === 'appointment_assigned')).toEqual([]);
  });

  it('al repartir: pasa a quien le llega la conversación y recibe su aviso', async () => {
    const queue = await department([IDS.carol]);
    const { conversation, appt } = await ownerless('10:00', queue);
    await expectStatus(await call('POST', `/queues/${queue}/distribute`, T.alice), 200);
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.carol);
    await expect.poll(async () => (await notices(T.carol)).filter((n) => n.type === 'appointment_assigned').length, { timeout: 10_000 }).toBe(1);
    expect(await noteBodies(conversation)).toContain('La cita que estaba sin asesor quedó con quien recibió la conversación.');
  });

  it('no crea choques: si está ocupada sigue sin asesor y se anota una vez; al aceptar ya libre, la recibe', async () => {
    const other = await booked((await mkConv(IDS.carol)).conversation, '10:00');
    const queue = await department([IDS.carol]);
    const { conversation, appt } = await ownerless('10:00', queue);
    await expectStatus(await call('POST', `/queues/${queue}/distribute`, T.alice), 200);
    expect((await apptRow(appt.id))['owner_id']).toBeNull();
    expect(await unread(T.alice, appt.id)).toHaveLength(1);
    const refusal = 'Hay una cita de este contacto que sigue sin asesor: quien recibió la conversación ya tiene otra cita a esa hora.';
    expect((await noteBodies(conversation)).filter((b) => b === refusal)).toHaveLength(1);
    await expectStatus(await call('POST', `/appointments/${other.id}/cancel`, T.alice, { reason: 'Libre' }), 200);
    await expectStatus(await call('POST', `/conversations/${conversation}/accept`, T.carol), 200);
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.carol);
    expect((await noteBodies(conversation)).filter((b) => b === refusal)).toHaveLength(1);
  });

  it('quien no atiende a esa hora no la recibe; de dos citas a la misma hora toma solo una', async () => {
    await hours(IDS.alice, 8 * 60, 12 * 60);
    const { conversation, contact, appt } = await ownerless('10:00');
    const sala = await agenda('Otra sala');
    const same = await booked(conversation, '10:00', { agenda_id: sala });
    const late = await booked(conversation, '15:00', { agenda_id: sala });
    await expectStatus(await call('POST', `/conversations/${conversation}/take`, T.alice), 200);
    const owners = (await admin.query('SELECT id, owner_id FROM appointments WHERE contact_id = $1', [contact])).rows as Array<{ id: string; owner_id: string | null }>;
    expect(owners.filter((o) => o.owner_id === IDS.alice).map((o) => o.id)).toEqual([[appt.id, same.id].sort()[0]]);
    expect(owners.find((o) => o.id === late.id)!.owner_id).toBeNull();
    expect((await noteBodies(conversation)).some((b) => b === 'Hay una cita de este contacto que sigue sin asesor: quien tomó la conversación ya tiene otra cita a esa hora o no atiende a esa hora.')).toBe(true);
  });

  it('al transferir a quien ya era responsable del contacto también la recibe', async () => {
    const { conversation, contact, appt } = await ownerless();
    await admin.query('UPDATE contacts SET owner_id = $2 WHERE id = $1', [contact, IDS.eve]);
    await expectStatus(await call('POST', `/conversations/${conversation}/transfer`, T.alice, { to_user_id: IDS.eve }), 200);
    expect((await apptRow(appt.id))['owner_id']).toBe(IDS.eve);
  });
});

