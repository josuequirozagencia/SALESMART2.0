// V28 PR 5 — Agendar con disponibilidad: choques, cupo, reserva atómica, forzar y horas libres (ADR-79, D11/D14). Ruta nueva cubierta (el registro de endpoints exige escribirla tal cual):
//   GET /v1/appointments/availability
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
import { AppointmentsModule } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, OpportunitiesModule, AttributionModule.register(), TemplatesModule, InboxModule, AgendasModule, AppointmentsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, dueña de las conversaciones
  eve: 'e0000000-0000-4000-8000-0000000000e5', // otra asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = 'America/Guayaquil';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'eve' | 'bob', string>;
let channelA = '';
const saved = { ...process.env };

async function start(): Promise<void> {
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY, WHATSAPP_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
}

async function seed(): Promise<void> {
  await admin.query('TRUNCATE appointment_reminders, appointments, message_templates, meta_events, response_timers, messages, conversation_participants, conversations, stage_history, opportunities, pipeline_stages, pipelines, contact_tags, tags, contact_phones, contacts, queue_products, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,$4)`, [id, kind, name, TZ]);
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
const key = (): string => `k-${randomUUID()}`;
const idem = (k = key()) => ({ 'idempotency-key': k });

interface Appt { id: string; status: string; starts_at: string; ends_at: string; owner: { id: string } | null; agenda: { id: string } | null }
interface Failure { error: { code: string; message: string; details?: Array<{ path: string; code: string; message: string }> } }
interface Day { timezone: string; date: string; duration_minutes: number; agenda_id: string | null; windows: Array<{ from: string; to: string }>; slots: Array<{ starts_at: string; remaining: number }> }

let seq = 0;
/** Una conversación de A con su contacto, asignada a `owner`. */
async function mkConv(owner: string = IDS.carol): Promise<string> {
  seq += 1;
  const phone = `+59398600${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [ORG_A, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [ORG_A, contact, phone]);
  return (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now(), 0, $5) RETURNING id`, [ORG_A, contact, channelA, owner, phone.replace('+', '')])).rows[0].id as string;
}

/** Un día futuro (dentro de 3 días) en Guayaquil (UTC−5, sin cambio de hora) y el instante de una hora de ese día. */
const DAY_KEY = new Date(Date.now() + 3 * 24 * HOUR - 5 * HOUR).toISOString().slice(0, 10);
const at = (hhmm: string): string => new Date(`${DAY_KEY}T${hhmm}:00-05:00`).toISOString();
const post = (conv: string, hhmm: string, extra: Record<string, unknown> = {}, token = T.alice) => call('POST', '/appointments', token, { conversation_id: conv, starts_at: at(hhmm), ...extra }, idem());
const ok = async (r: Response, status = 201): Promise<Appt> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return json<Appt>(r);
};
const refused = async (r: Response, status = 409): Promise<Failure['error']> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return (await json<Failure>(r)).error;
};
const count = async (sql: string): Promise<number> => (await admin.query(sql)).rows[0].n as number;
const forcedAudits = async (id: string): Promise<unknown[]> => (await admin.query(`SELECT new_value FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1 AND field = 'forced'`, [id])).rows.map((r) => r.new_value);
const agenda = async (body: Record<string, unknown>, token = T.alice): Promise<string> => {
  const r = await call('POST', '/agendas', token, body);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return (await json<{ id: string }>(r)).id;
};
const week = (from: number, to: number): string => JSON.stringify(Array.from({ length: 7 }, () => [[from, to]]));
const orgHours = (from: number, to: number) => admin.query(`INSERT INTO business_hours(id, organization_id, scope, days) VALUES (gen_random_uuid(), $1, 'org', $2::jsonb)`, [ORG_A, week(from, to)]);
const day = async (query: string, token = T.alice): Promise<Day> => {
  const r = await call('GET', `/appointments/availability?date=${DAY_KEY}&${query}`, token);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(200);
  return json<Day>(r);
};
const times = (d: Day): string[] => d.slots.map((s) => new Date(Date.parse(s.starts_at) - 5 * HOUR).toISOString().slice(11, 16));

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  await start();
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), eve: await login('eve@a.test'), bob: await login('bob@b.test') };
  const ch = await call('POST', '/channels', T.alice, { name: 'Ventas', waba_id: '1234567890123', phone_number_id: '1090123456789', access_token: FAKE_WHATSAPP_TOKEN });
  expect(ch.status).toBe(201);
  channelA = (await json<{ id: string }>(ch)).id;
});

describe('choques: una persona no está en dos citas a la vez', () => {
  it('dos reservas SIMULTÁNEAS del mismo asesor a la misma hora: gana una; la otra recibe «ocupada» con 3 alternativas libres', async () => {
    const [one, two] = [await mkConv(), await mkConv()];
    const rs = await Promise.all([post(one, '10:00'), post(two, '10:00')]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    const err = await refused(rs.find((r) => r.status === 409)!);
    expect(err.code).toBe('PERSON_BUSY');
    expect(err.details![0]).toMatchObject({ path: 'starts_at', code: 'person_busy' });
    const free = err.details!.filter((d) => d.path === 'alternatives').map((d) => d.message);
    expect(free).toHaveLength(3);
    for (const iso of free) expect(Math.abs(Date.parse(iso) - Date.parse(at('10:00')))).toBeGreaterThanOrEqual(30 * MIN);
    expect(await count(`SELECT count(*)::int n FROM appointments`)).toBe(1);
  });

  it('solaparse se rechaza; empezar justo al terminar vale; una cita cancelada o completada ya no ocupa; otro asesor a la misma hora vale', async () => {
    const first = await ok(await post(await mkConv(), '10:00', { duration_minutes: 60 }));
    expect((await refused(await post(await mkConv(), '10:45'))).code).toBe('PERSON_BUSY');
    expect((await refused(await post(await mkConv(), '09:45'))).code).toBe('PERSON_BUSY');
    await ok(await post(await mkConv(), '11:00'));
    await ok(await post(await mkConv(), '09:30'));
    await ok(await post(await mkConv(IDS.eve), '10:00'));
    expect((await call('POST', `/appointments/${first.id}/cancel`, T.alice, { reason: 'No puede' })).status).toBe(200);
    const again = await ok(await post(await mkConv(), '10:00'));
    expect((await call('POST', `/appointments/${again.id}/complete`, T.alice)).status).toBe(200);
    await ok(await post(await mkConv(), '10:00'));
  });

  it('si otra reserva tiene tomada a la persona demasiado tiempo, se pide reintentar y no se guarda nada', async () => {
    const conv = await mkConv();
    const holder = new Client({ connectionString: info.adminDbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`appt:person:${IDS.carol}:${ORG_A}`]);
      expect((await refused(await post(conv, '10:00'))).code).toBe('AGENDA_BUSY');
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
    expect(await count(`SELECT count(*)::int n FROM appointments`)).toBe(0);
    await ok(await post(conv, '10:00'));
  }, 30_000);
});

describe('agendas compartidas: cupo, descanso y la persona', () => {
  it('admiten tantas citas a la vez como su cupo, contando solo las suyas; la siguiente recibe «llena», también si llegan a la vez', async () => {
    const room = await agenda({ name: 'Sala', capacity: 2 });
    await ok(await post(await mkConv(IDS.carol), '10:00', { agenda_id: room }));
    const [x, y] = [await mkConv(IDS.eve), await mkConv(IDS.alice)];
    const rs = await Promise.all([post(x, '10:00', { agenda_id: room }), post(y, '10:00', { agenda_id: room })]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await refused(rs.find((r) => r.status === 409)!)).code).toBe('AGENDA_FULL');
    expect(await count(`SELECT count(*)::int n FROM appointments WHERE agenda_id = '${room}'`)).toBe(2);
  });

  it('el descanso entre citas se respeta', async () => {
    const room = await agenda({ name: 'Consultorio', capacity: 1, buffer_minutes: 15 });
    await ok(await post(await mkConv(IDS.carol), '10:00', { agenda_id: room }));
    expect((await refused(await post(await mkConv(IDS.eve), '10:35', { agenda_id: room }))).code).toBe('AGENDA_FULL');
    await ok(await post(await mkConv(IDS.eve), '10:45', { agenda_id: room }));
  });

  it('la cita con asesor en una agenda compartida ocupa también su agenda personal, y al revés (D11)', async () => {
    const room = await agenda({ name: 'Sala', capacity: 5 });
    await ok(await post(await mkConv(), '10:00', { agenda_id: room }));
    expect((await refused(await post(await mkConv(), '10:00'))).code).toBe('PERSON_BUSY');
    await ok(await post(await mkConv(), '12:00'));
    const busy = await refused(await post(await mkConv(), '12:00', { agenda_id: room }));
    expect(busy.code).toBe('PERSON_BUSY');
    expect(busy.details![0]).toMatchObject({ code: 'person_busy' });
  });
});

describe('forzar sin cupo (D14)', () => {
  it('un asesor no puede; el administrador sí, y queda auditado; sin choque «forzar» no cambia nada', async () => {
    await ok(await post(await mkConv(), '10:00'));
    const conv = await mkConv();
    expect((await refused(await post(conv, '10:00', { force: true }, T.carol), 403)).code).toBe('FORCE_NOT_ALLOWED');
    const forced = await ok(await post(conv, '10:00', { force: true }));
    expect(await forcedAudits(forced.id)).toEqual(['person_busy']);
    const plain = await ok(await post(await mkConv(), '14:00', { force: true }, T.carol));
    expect(await forcedAudits(plain.id)).toEqual([]);
  });
});

describe('reprogramar con cupo', () => {
  it('no se puede mover ni alargar sobre otra cita; moverse sobre sí misma, acortar y editar notas sí; el administrador puede forzar', async () => {
    const a = await ok(await post(await mkConv(), '10:00'));
    const b = await ok(await post(await mkConv(), '12:00'));
    const patch = (id: string, body: Record<string, unknown>, token = T.carol) => call('PATCH', `/appointments/${id}`, token, body);
    expect((await refused(await patch(b.id, { starts_at: at('10:15') }))).code).toBe('PERSON_BUSY');
    expect((await patch(a.id, { starts_at: at('10:10') })).status).toBe(200);
    expect((await refused(await patch(a.id, { duration_minutes: 120 }))).code).toBe('PERSON_BUSY');
    expect((await refused(await patch(b.id, { starts_at: at('10:15'), force: true }), 403)).code).toBe('FORCE_NOT_ALLOWED');
    expect((await patch(b.id, { starts_at: at('10:15'), force: true }, T.alice)).status).toBe(200);
    expect(await forcedAudits(b.id)).toEqual(['person_busy']);
    // Ya están encimadas: lo que no ocupa tiempo nuevo no se vuelve a exigir
    expect((await patch(b.id, { notes: 'Llega tarde' })).status).toBe(200);
    expect((await patch(b.id, { duration_minutes: 15 })).status).toBe(200);
    expect((await patch(b.id, { force: true })).status).toBe(400);
  });
});

describe('GET /v1/appointments/availability', () => {
  it('lista las horas libres del día con el horario de la empresa, sin las ocupadas; al reprogramar, la cita no se pisa a sí misma', async () => {
    await orgHours(540, 720);
    const conv = await mkConv();
    const mine = await ok(await post(conv, '10:00'));
    const free = await day(`conversation_id=${await mkConv()}&duration_minutes=30`);
    expect(free).toMatchObject({ timezone: TZ, date: DAY_KEY, duration_minutes: 30, agenda_id: null });
    expect(free.windows).toEqual([{ from: at('09:00'), to: at('12:00') }]);
    expect(times(free)).toEqual(['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30']);
    expect(times(await day(`appointment_id=${mine.id}&duration_minutes=30`))).toHaveLength(11);
    expect(JSON.stringify(free)).not.toContain(mine.id);
  });

  it('el horario propio del asesor manda en su agenda personal; una agenda compartida usa el suyo y muestra los cupos que quedan', async () => {
    await orgHours(540, 720);
    await admin.query(`INSERT INTO user_hours(id, organization_id, user_id, days) VALUES (gen_random_uuid(), $1, $2, $3::jsonb)`, [ORG_A, IDS.carol, week(840, 900)]);
    const conv = await mkConv();
    expect(times(await day(`conversation_id=${conv}&duration_minutes=30`))).toEqual(['14:00', '14:15', '14:30']);
    const days = { sun: [['16:00', '17:00']], mon: [['16:00', '17:00']], tue: [['16:00', '17:00']], wed: [['16:00', '17:00']], thu: [['16:00', '17:00']], fri: [['16:00', '17:00']], sat: [['16:00', '17:00']] };
    const room = await agenda({ name: 'Sala', capacity: 3, days });
    await ok(await post(await mkConv(IDS.eve), '16:00', { agenda_id: room, duration_minutes: 30 }));
    const shared = await day(`conversation_id=${conv}&agenda_id=${room}&duration_minutes=30`);
    expect(times(shared)).toEqual(['16:00', '16:15', '16:30']);
    expect(shared.slots.map((s) => s.remaining)).toEqual([2, 2, 3]);
  });

  it('valida la petición y aísla: la otra empresa y quien no ve la conversación reciben 404; una agenda ajena, 400', async () => {
    const conv = await mkConv();
    const mine = await ok(await post(conv, '10:00'));
    const status = async (q: string, token = T.alice): Promise<number> => (await call('GET', `/appointments/availability?${q}`, token)).status;
    const base = `date=${DAY_KEY}&duration_minutes=30`;
    expect(await status(`${base}&conversation_id=${conv}`, T.carol)).toBe(200);
    expect(await status(`${base}&conversation_id=${conv}`, T.eve)).toBe(404);
    expect(await status(`${base}&appointment_id=${mine.id}`, T.eve)).toBe(404);
    expect(await status(`${base}&conversation_id=${conv}`, T.bob)).toBe(404);
    expect(await status(`${base}&appointment_id=${mine.id}`, T.bob)).toBe(404);
    const theirs = await agenda({ name: 'De B' }, T.bob);
    expect(await status(`${base}&conversation_id=${conv}&agenda_id=${theirs}`)).toBe(400);
    expect(await status(base)).toBe(400);
    expect(await status(`${base}&conversation_id=${conv}&appointment_id=${mine.id}`)).toBe(400);
    expect(await status(`date=2026-02-30&duration_minutes=30&conversation_id=${conv}`)).toBe(400);
    expect((await call('GET', `/appointments/availability?${base}&conversation_id=${conv}`)).status).toBe(401);
  });
});
