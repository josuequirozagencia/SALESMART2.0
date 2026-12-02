// V28 PR 4 — Agendas compartidas y tipos de cita (ADR-79). Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/agendas
//   POST /v1/agendas
//   PATCH /v1/agendas/:id
//   POST /v1/agendas/:id/archive
//   POST /v1/agendas/:id/restore
//   GET /v1/appointment-types
//   POST /v1/appointment-types
//   PATCH /v1/appointment-types/:id
//   POST /v1/appointment-types/:id/archive
//   POST /v1/appointment-types/:id/restore
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgendasModule } from '../../src/modules/agendas';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, QueuesModule, AgendasModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const NOBODY = '11111111-1111-4111-8111-111111111111';
const WEEK = { mon: [['09:00', '13:00'], ['14:00', '18:00']], tue: [['09:00', '18:00']] };

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob', string>;
let queueA = '';
let queueB = '';
const saved = { ...process.env };

async function start(): Promise<void> {
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL_APP: info.rwUrl,
    DATABASE_URL_PLATFORM: info.platformUrl,
    DATABASE_URL_IDENTITY: info.identityUrl,
    AUTH_THROTTLE_KEY: TEST_AUTH_KEY,
    FRONTEND_BASE_URL: 'http://localhost:5173',
    AUTH_ACCESS_SECRET: 'test-access-secret-0123456789abcdef0123456789abcdef',
  });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
}

async function seed(): Promise<void> {
  await admin.query('TRUNCATE appointments, appointment_types, agendas, contacts, queue_members, queue_distribution_state, queues, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}

interface Agenda { id: string; name: string; capacity: number; buffer_minutes: number; days: Record<string, string[][]> | null; inherit_queue_id: string | null; archived: boolean }
interface Kind { id: string; name: string; modality: string; duration_minutes: number; default_agenda_id: string | null; archived: boolean; confirmation_text: string | null; ai_can_book: boolean; reminder_offsets: number[] }
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
const mkAgenda = async (body: unknown, token = T.alice): Promise<Agenda> => {
  const r = await call('POST', '/agendas', token, body);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<Agenda>(r);
};
const mkType = async (body: unknown, token = T.alice): Promise<Kind> => {
  const r = await call('POST', '/appointment-types', token, body);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<Kind>(r);
};
const agendasOf = async (token = T.alice, q = ''): Promise<Agenda[]> => (await json<{ items: Agenda[] }>(await call('GET', `/agendas${q}`, token))).items;
const typesOf = async (token = T.alice, q = ''): Promise<Kind[]> => (await json<{ items: Kind[] }>(await call('GET', `/appointment-types${q}`, token))).items;
const audits = async (entity: string, id: string) =>
  (await admin.query(`SELECT field, old_value, new_value, source FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 ORDER BY at, field`, [entity, id])).rows as Array<{ field: string | null; old_value: unknown; new_value: unknown; source: string }>;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  await start();
});
afterAll(async () => {
  await app.close();
  await admin.end();
  process.env = saved;
});
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
  queueA = (await json<{ id: string }>(await call('POST', '/queues', T.alice, { name: 'Ventas' }))).id;
  queueB = (await json<{ id: string }>(await call('POST', '/queues', T.bob, { name: 'Soporte' }))).id;
});

describe('agendas compartidas', () => {
  it('el administrador crea una agenda con valores por omisión y otra con horario propio; la lista las ordena por nombre y trae el tope', async () => {
    const sala = await mkAgenda({ name: 'Sala de reuniones' });
    expect(sala).toMatchObject({ name: 'Sala de reuniones', capacity: 1, buffer_minutes: 0, days: null, inherit_queue_id: null, archived: false });
    const cabina = await mkAgenda({ name: 'Cabina', capacity: 3, buffer_minutes: 10, days: WEEK });
    expect(cabina.days).toEqual({ sun: [], mon: [['09:00', '13:00'], ['14:00', '18:00']], tue: [['09:00', '18:00']], wed: [], thu: [], fri: [], sat: [] });
    const heredada = await mkAgenda({ name: 'Ventas', inherit_queue_id: queueA });
    expect(heredada.inherit_queue_id).toBe(queueA);
    const l = await json<{ items: Agenda[]; limits: { max_agendas: number } }>(await call('GET', '/agendas', T.alice));
    expect(l.items.map((a) => a.name)).toEqual(['Cabina', 'Sala de reuniones', 'Ventas']);
    expect(l.limits.max_agendas).toBe(50);
    expect(await audits('agenda', cabina.id)).toHaveLength(1);
  });

  it('validación: nombre, capacidad, descanso, horario mal formado, semana sin ningún día abierto, horario propio y herencia a la vez, departamento inexistente y campos desconocidos', async () => {
    for (const body of [
      {},
      { name: '   ' },
      { name: 'a'.repeat(81) },
      { name: 'X', capacity: 0 },
      { name: 'X', capacity: 21 },
      { name: 'X', buffer_minutes: -1 },
      { name: 'X', buffer_minutes: 61 },
      { name: 'X', days: { mon: [['9am', '5pm']] } },
      { name: 'X', days: { mon: [['10:00', '09:00']] } },
      { name: 'X', days: { mon: [['09:00', '12:00'], ['11:00', '13:00']] } },
      { name: 'X', days: {} },
      { name: 'X', days: WEEK, inherit_queue_id: queueA },
      { name: 'X', inherit_queue_id: NOBODY },
      { name: 'X', inherit_queue_id: queueB }, // de otra empresa: igual que si no existe
      { name: 'X', extra: 1 },
    ]) {
      const r = await call('POST', '/agendas', T.alice, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await agendasOf()).toEqual([]);
  });

  it('el nombre es único entre las vigentes sin distinguir mayúsculas (409); otra empresa puede repetirlo; tras archivarla se puede reutilizar', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    const dup = await call('POST', '/agendas', T.alice, { name: 'cabina' });
    expect(dup.status).toBe(409);
    expect(await code(dup)).toBe('AGENDA_EXISTS');
    await mkAgenda({ name: 'Cabina' }, T.bob);
    expect((await call('POST', `/agendas/${a.id}/archive`, T.alice)).status).toBe(200);
    await mkAgenda({ name: 'Cabina' });
    // restaurar la archivada choca con la vigente
    const back = await call('POST', `/agendas/${a.id}/restore`, T.alice);
    expect(back.status).toBe(409);
    expect(await code(back)).toBe('AGENDA_EXISTS');
  });

  it('PATCH cambia solo lo enviado y audita cada campo; sin cambios no escribe; un cuerpo vacío es 400', async () => {
    const a = await mkAgenda({ name: 'Cabina', capacity: 2 });
    const r = await call('PATCH', `/agendas/${a.id}`, T.alice, { name: 'Cabina 1', capacity: 4, buffer_minutes: 15 });
    expect(r.status).toBe(200);
    expect(await json<Agenda>(r)).toMatchObject({ name: 'Cabina 1', capacity: 4, buffer_minutes: 15 });
    const log = (await audits('agenda', a.id)).filter((x) => x.field);
    expect(log.map((x) => x.field).sort()).toEqual(['buffer_minutes', 'capacity', 'name']);
    expect(log.every((x) => x.source === 'manual')).toBe(true);
    const before = (await audits('agenda', a.id)).length;
    expect((await call('PATCH', `/agendas/${a.id}`, T.alice, { capacity: 4 })).status).toBe(200); // igual: nada que escribir
    expect((await audits('agenda', a.id)).length).toBe(before);
    expect((await call('PATCH', `/agendas/${a.id}`, T.alice, {})).status).toBe(400);
    expect((await call('PATCH', `/agendas/${a.id}`, T.alice, { capacity: 99 })).status).toBe(400);
  });

  it('el horario propio y la herencia nunca conviven: pedir uno suelta el otro; null deja la agenda con el horario de la empresa', async () => {
    const a = await mkAgenda({ name: 'Cabina', inherit_queue_id: queueA });
    const own = await json<Agenda>(await call('PATCH', `/agendas/${a.id}`, T.alice, { days: WEEK }));
    expect(own.inherit_queue_id).toBeNull();
    expect(own.days?.['tue']).toEqual([['09:00', '18:00']]);
    const inh = await json<Agenda>(await call('PATCH', `/agendas/${a.id}`, T.alice, { inherit_queue_id: queueA }));
    expect(inh.days).toBeNull();
    expect(inh.inherit_queue_id).toBe(queueA);
    const org = await json<Agenda>(await call('PATCH', `/agendas/${a.id}`, T.alice, { days: null, inherit_queue_id: null }));
    expect(org).toMatchObject({ days: null, inherit_queue_id: null });
    expect((await call('PATCH', `/agendas/${a.id}`, T.alice, { days: WEEK, inherit_queue_id: queueA })).status).toBe(400);
    expect((await call('PATCH', `/agendas/${a.id}`, T.alice, { inherit_queue_id: queueB })).status).toBe(400);
  });

  it('archivar la oculta de la lista (sale con include_archived) y restaurar la devuelve; repetir la acción no falla', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    expect(await json<Agenda>(await call('POST', `/agendas/${a.id}/archive`, T.alice))).toMatchObject({ archived: true });
    expect((await call('POST', `/agendas/${a.id}/archive`, T.alice)).status).toBe(200);
    expect(await agendasOf()).toEqual([]);
    expect((await agendasOf(T.alice, '?include_archived=1')).map((x) => x.archived)).toEqual([true]);
    expect(await json<Agenda>(await call('POST', `/agendas/${a.id}/restore`, T.alice))).toMatchObject({ archived: false });
    expect((await agendasOf()).map((x) => x.name)).toEqual(['Cabina']);
    expect((await audits('agenda', a.id)).filter((x) => x.field === 'archived')).toHaveLength(2);
    expect((await call('GET', '/agendas?include_archived=quizas', T.alice)).status).toBe(400);
  });

  it('una agenda que un tipo vigente usa por omisión, o que tiene citas por venir, no se archiva (409); cuando se resuelve sí', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    const t = await mkType({ name: 'Corte', default_agenda_id: a.id });
    const inUse = await call('POST', `/agendas/${a.id}/archive`, T.alice);
    expect(inUse.status).toBe(409);
    expect(await code(inUse)).toBe('AGENDA_IN_USE');
    await call('POST', `/appointment-types/${t.id}/archive`, T.alice);
    // una cita por venir en la agenda
    const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente') RETURNING id`, [ORG_A])).rows[0].id as string;
    const appt = (
      await admin.query(
        `INSERT INTO appointments(organization_id, id, contact_id, owner_id, starts_at, status, idempotency_key, created_by, agenda_id) VALUES ($1, gen_random_uuid(), $2, NULL, now() + interval '2 days', 'scheduled', 'agenda-test-key-1', $3, $4) RETURNING id`,
        [ORG_A, contact, IDS.alice, a.id],
      )
    ).rows[0].id as string;
    const busy = await call('POST', `/agendas/${a.id}/archive`, T.alice);
    expect(busy.status).toBe(409);
    expect(await code(busy)).toBe('AGENDA_HAS_APPOINTMENTS');
    await admin.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'prueba' WHERE id = $1`, [appt]);
    expect((await call('POST', `/agendas/${a.id}/archive`, T.alice)).status).toBe(200);
  });

  it('hay un tope de 50 agendas vigentes por empresa (409); archivar una libera un lugar', async () => {
    for (let i = 1; i <= 50; i++) await admin.query(`INSERT INTO agendas(organization_id, id, name) VALUES ($1, gen_random_uuid(), $2)`, [ORG_A, `Agenda ${i}`]);
    const over = await call('POST', '/agendas', T.alice, { name: 'La 51' });
    expect(over.status).toBe(409);
    expect(await code(over)).toBe('AGENDA_LIMIT');
    await mkAgenda({ name: 'En B' }, T.bob); // el tope es por empresa
    const first = (await agendasOf())[0]!;
    await call('POST', `/agendas/${first.id}/archive`, T.alice);
    await mkAgenda({ name: 'La 51' });
  });
});

describe('tipos de cita', () => {
  it('crear con solo el nombre aplica los valores por omisión; con todo guarda cada campo; la lista trae el tope y las variables sin {{telefono}}', async () => {
    const simple = await mkType({ name: 'Consulta' });
    expect(simple).toMatchObject({ name: 'Consulta', modality: 'in_person', duration_minutes: 30, default_agenda_id: null, archived: false, ai_can_book: false, reminder_offsets: [] });
    const a = await mkAgenda({ name: 'Cabina' });
    const full = await mkType({
      name: 'Videollamada de ventas',
      fact_name: 'llamada',
      modality: 'video',
      location: 'Google Meet',
      default_agenda_id: a.id,
      duration_minutes: 45,
      duration_min_minutes: 30,
      duration_max_minutes: 90,
      min_notice_minutes: 120,
      horizon_days: 30,
      max_active_per_contact: 2,
      confirmation_enabled: true,
      confirmation_text: 'Hola {{primer_nombre}}, tu {{hecho}} es el {{fecha}} a las {{hora}}. Enlace: {{enlace_videollamada}}',
      reminder_text: 'Te esperamos mañana a las {{hora}} con {{asesor}}',
      reminder_offsets: [60, 1440],
      ai_can_book: true,
      ai_can_reschedule: true,
      ai_can_cancel: false,
      ai_min_notice_minutes: 240,
      ai_max_reschedules: 1,
      ai_cancel_requires_reason: false,
    });
    expect(full).toMatchObject({ modality: 'video', duration_minutes: 45, default_agenda_id: a.id, ai_can_book: true, reminder_offsets: [60, 1440] });
    const l = await json<{ items: Kind[]; limits: { max_types: number }; variables: string[] }>(await call('GET', '/appointment-types', T.alice));
    expect(l.items.map((x) => x.name)).toEqual(['Consulta', 'Videollamada de ventas']);
    expect(l.limits.max_types).toBe(50);
    expect(l.variables).toContain('enlace_videollamada');
    expect(l.variables).not.toContain('telefono');
    // el texto de los mensajes no va a la auditoría: solo se registra el alta con datos generales
    expect(JSON.stringify(await audits('appointment_type', full.id))).not.toContain('Hola');
  });

  it('validación: duración coherente, modalidad, variables que no existen, el enlace de la videollamada en un tipo que no lo es, recordatorios repetidos, agenda inexistente o de otra empresa', async () => {
    const b = await mkAgenda({ name: 'De B' }, T.bob);
    for (const body of [
      {},
      { name: '  ' },
      { name: 'X', modality: 'presencial' },
      { name: 'X', duration_minutes: 4 },
      { name: 'X', duration_minutes: 10, duration_min_minutes: 15, duration_max_minutes: 60 },
      { name: 'X', confirmation_text: 'Hola {{inventada}}' },
      { name: 'X', confirmation_text: 'Enlace: {{enlace_videollamada}}' }, // modalidad presencial
      { name: 'X', reminder_text: 'Enlace: {{enlace_videollamada}}', modality: 'phone' },
      { name: 'X', reminder_offsets: [60, 60] },
      { name: 'X', reminder_offsets: [1, 2, 3, 4, 5, 6] },
      { name: 'X', reminder_offsets: [0] },
      { name: 'X', default_agenda_id: NOBODY },
      { name: 'X', default_agenda_id: b.id },
      { name: 'X', ai_max_reschedules: 11 },
      { name: 'X', horizon_days: 0 },
      { name: 'X', extra: true },
    ]) {
      const r = await call('POST', '/appointment-types', T.alice, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const ok = await call('POST', '/appointment-types', T.alice, { name: 'Con contacto', confirmation_text: 'Hola {{contact.ciudad}} {{primer_nombre}}' });
    expect(ok.status).toBe(201);
  });

  it('el nombre es único entre los vigentes sin distinguir mayúsculas (409); otra empresa puede repetirlo; archivarlo libera el nombre', async () => {
    const t = await mkType({ name: 'Corte' });
    const dup = await call('POST', '/appointment-types', T.alice, { name: 'CORTE' });
    expect(dup.status).toBe(409);
    expect(await code(dup)).toBe('TYPE_EXISTS');
    await mkType({ name: 'Corte' }, T.bob);
    await call('POST', `/appointment-types/${t.id}/archive`, T.alice);
    await mkType({ name: 'Corte' });
    const back = await call('POST', `/appointment-types/${t.id}/restore`, T.alice);
    expect(back.status).toBe(409);
    expect(await code(back)).toBe('TYPE_EXISTS');
  });

  it('PATCH valida el estado FINAL (un cambio parcial no deja la duración incoherente), audita cada campo y los textos solo por su largo', async () => {
    const t = await mkType({ name: 'Corte', duration_minutes: 30, duration_min_minutes: 15, duration_max_minutes: 60 });
    // bajar solo la máxima por debajo de la duración actual (30) dejaría el tipo incoherente: se rechaza
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, { duration_max_minutes: 20 })).status).toBe(400);
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, { duration_minutes: 20, duration_max_minutes: 20 })).status).toBe(200);
    const incoh = await call('PATCH', `/appointment-types/${t.id}`, T.alice, { duration_max_minutes: 25, duration_minutes: 40 });
    expect(incoh.status).toBe(400);
    const r = await call('PATCH', `/appointment-types/${t.id}`, T.alice, { confirmation_text: 'Tu cita es el {{fecha}}', ai_can_book: true, modality: 'phone' });
    expect(r.status).toBe(200);
    expect(await json<Kind>(r)).toMatchObject({ ai_can_book: true, modality: 'phone' });
    const log = (await audits('appointment_type', t.id)).filter((x) => x.field);
    expect(log.map((x) => x.field)).toContain('confirmation_text');
    expect(log.find((x) => x.field === 'confirmation_text')?.new_value).toEqual({ length: 'Tu cita es el {{fecha}}'.length });
    // cambiar la modalidad dejando un texto con el enlace de la videollamada se rechaza
    const v = await mkType({ name: 'Video', modality: 'video', confirmation_text: 'Enlace {{enlace_videollamada}}' });
    expect((await call('PATCH', `/appointment-types/${v.id}`, T.alice, { modality: 'in_person' })).status).toBe(400);
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, {})).status).toBe(400);
  });

  it('archivar un tipo lo oculta; restaurarlo vuelve sin su agenda por omisión si esa agenda se archivó mientras tanto', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    const t = await mkType({ name: 'Corte', default_agenda_id: a.id });
    await call('POST', `/appointment-types/${t.id}/archive`, T.alice);
    expect(await typesOf()).toEqual([]);
    expect((await typesOf(T.alice, '?include_archived=true')).map((x) => x.archived)).toEqual([true]);
    expect((await call('POST', `/agendas/${a.id}/archive`, T.alice)).status).toBe(200); // el tipo archivado ya no la retiene
    const back = await json<Kind>(await call('POST', `/appointment-types/${t.id}/restore`, T.alice));
    expect(back).toMatchObject({ archived: false, default_agenda_id: null });
    // con una agenda archivada no se puede elegir como agenda por omisión
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, { default_agenda_id: a.id })).status).toBe(400);
  });

  it('hay un tope de 50 tipos vigentes por empresa (409)', async () => {
    for (let i = 1; i <= 50; i++) await admin.query(`INSERT INTO appointment_types(organization_id, id, name) VALUES ($1, gen_random_uuid(), $2)`, [ORG_A, `Tipo ${i}`]);
    const over = await call('POST', '/appointment-types', T.alice, { name: 'El 51' });
    expect(over.status).toBe(409);
    expect(await code(over)).toBe('TYPE_LIMIT');
    await mkType({ name: 'En B' }, T.bob);
  });
});

describe('permisos y aislamiento A↔B', () => {
  it('sin sesión 401; el asesor VE las agendas y los tipos (para agendar) pero no los crea, edita ni archiva (403)', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    const t = await mkType({ name: 'Corte' });
    for (const [m, p] of [['GET', '/agendas'], ['POST', '/agendas'], ['PATCH', `/agendas/${a.id}`], ['POST', `/agendas/${a.id}/archive`], ['POST', `/agendas/${a.id}/restore`], ['GET', '/appointment-types'], ['POST', '/appointment-types'], ['PATCH', `/appointment-types/${t.id}`], ['POST', `/appointment-types/${t.id}/archive`], ['POST', `/appointment-types/${t.id}/restore`]] as const) {
      expect((await call(m, p, undefined, m === 'GET' ? undefined : {})).status, `${m} ${p} sin sesión`).toBe(401);
    }
    expect((await agendasOf(T.carol)).map((x) => x.name)).toEqual(['Cabina']);
    expect((await typesOf(T.carol)).map((x) => x.name)).toEqual(['Corte']);
    for (const [m, p, body] of [['POST', '/agendas', { name: 'X' }], ['PATCH', `/agendas/${a.id}`, { capacity: 2 }], ['POST', `/agendas/${a.id}/archive`, undefined], ['POST', `/agendas/${a.id}/restore`, undefined], ['POST', '/appointment-types', { name: 'X' }], ['PATCH', `/appointment-types/${t.id}`, { ai_can_book: true }], ['POST', `/appointment-types/${t.id}/archive`, undefined], ['POST', `/appointment-types/${t.id}/restore`, undefined]] as const) {
      expect((await call(m, p, T.carol, body)).status, `${m} ${p} como asesora`).toBe(403);
    }
    expect((await agendasOf()).map((x) => x.name)).toEqual(['Cabina']); // nada cambió
  });

  it('A↔B: cada empresa ve solo lo suyo; lo ajeno responde 404 uniforme en PATCH, archivar y restaurar, y no se toca', async () => {
    const a = await mkAgenda({ name: 'Cabina A' });
    const t = await mkType({ name: 'Corte A' });
    const b = await mkAgenda({ name: 'Cabina B' }, T.bob);
    const tb = await mkType({ name: 'Corte B' }, T.bob);
    expect((await agendasOf(T.alice)).map((x) => x.name)).toEqual(['Cabina A']);
    expect((await agendasOf(T.bob)).map((x) => x.name)).toEqual(['Cabina B']);
    expect((await typesOf(T.alice)).map((x) => x.name)).toEqual(['Corte A']);
    expect((await typesOf(T.bob)).map((x) => x.name)).toEqual(['Corte B']);
    for (const [m, p, body] of [
      ['PATCH', `/agendas/${b.id}`, { name: 'Robada' }],
      ['POST', `/agendas/${b.id}/archive`, undefined],
      ['POST', `/agendas/${b.id}/restore`, undefined],
      ['PATCH', `/appointment-types/${tb.id}`, { name: 'Robado' }],
      ['POST', `/appointment-types/${tb.id}/archive`, undefined],
      ['POST', `/appointment-types/${tb.id}/restore`, undefined],
      ['PATCH', `/agendas/${NOBODY}`, { name: 'Nada' }], // inexistente: la misma respuesta
      ['PATCH', `/appointment-types/${NOBODY}`, { name: 'Nada' }],
    ] as const) {
      expect((await call(m, p, T.alice, body)).status, `${m} ${p}`).toBe(404);
    }
    // lo de B quedó intacto y lo de A también
    expect((await agendasOf(T.bob, '?include_archived=1'))[0]).toMatchObject({ name: 'Cabina B', archived: false });
    expect((await typesOf(T.bob, '?include_archived=1'))[0]).toMatchObject({ name: 'Corte B', archived: false });
    expect(a.id).not.toBe(b.id);
    expect(t.id).not.toBe(tb.id);
    // no se puede usar la agenda de B como agenda por omisión de un tipo de A
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, { default_agenda_id: b.id })).status).toBe(400);
  });

  it('permisos de la base de datos: ni la plataforma ni la identidad leen estas tablas y no se borran filas (solo se archivan)', async () => {
    const a = await mkAgenda({ name: 'Cabina' });
    const grants = (await admin.query(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name IN ('agendas', 'appointment_types') AND grantee IN ('app_rw', 'app_platform', 'app_identity')`)).rows as Array<{ table_name: string; grantee: string; privilege_type: string }>;
    for (const table of ['agendas', 'appointment_types']) {
      expect(grants.filter((g) => g.table_name === table && g.grantee === 'app_rw').map((g) => g.privilege_type).sort()).toEqual(['INSERT', 'SELECT', 'UPDATE']);
      expect(grants.filter((g) => g.table_name === table && g.grantee !== 'app_rw')).toEqual([]);
    }
    const rls = (await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('agendas', 'appointment_types') ORDER BY relname`)).rows;
    expect(rls).toEqual([{ relname: 'agendas', relrowsecurity: true, relforcerowsecurity: true }, { relname: 'appointment_types', relrowsecurity: true, relforcerowsecurity: true }]);
    expect(a.id).toBeTruthy();
  });

  it('las restricciones de la base impiden filas incoherentes (capacidad, horario propio con herencia, duraciones) aunque se salte la API', async () => {
    const bad = async (sql: string, params: unknown[]) => {
      await expect(admin.query(sql, params)).rejects.toThrow();
    };
    await bad(`INSERT INTO agendas(organization_id, id, name, capacity) VALUES ($1, gen_random_uuid(), 'X', 21)`, [ORG_A]);
    await bad(`INSERT INTO agendas(organization_id, id, name, days, inherit_queue_id) VALUES ($1, gen_random_uuid(), 'X', '[[],[],[],[],[],[],[]]'::jsonb, $2)`, [ORG_A, queueA]);
    await bad(`INSERT INTO agendas(organization_id, id, name, inherit_queue_id) VALUES ($1, gen_random_uuid(), 'X', $2)`, [ORG_A, queueB]); // departamento de otra empresa
    await bad(`INSERT INTO appointment_types(organization_id, id, name, duration_minutes, duration_min_minutes, duration_max_minutes) VALUES ($1, gen_random_uuid(), 'X', 10, 20, 30)`, [ORG_A]);
    await bad(`INSERT INTO appointment_types(organization_id, id, name, modality) VALUES ($1, gen_random_uuid(), 'X', 'presencial')`, [ORG_A]);
  });
});

describe('migración 0169: tipos de cita a partir de las citas que ya existen', () => {
  it('crea un tipo por cada texto distinto de «kind» de cada empresa (sin distinguir mayúsculas), enlaza cada cita a su tipo, no mezcla empresas y no da permisos a la IA', async () => {
    const block = readFileSync(path.join(__dirname, '../../src/db/migrations/0169_v28_agendas_tipos.sql'), 'utf8').split('--> statement-breakpoint').find((x) => x.includes('DO $$'))!;
    const contact = async (org: string) => (await admin.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente') RETURNING id`, [org])).rows[0].id as string;
    const cA = await contact(ORG_A);
    const cB = await contact(ORG_B);
    let n = 0;
    const appt = async (org: string, c: string, owner: string, kind: string) =>
      (await admin.query(`INSERT INTO appointments(organization_id, id, contact_id, owner_id, starts_at, kind, status, idempotency_key, created_by) VALUES ($1, gen_random_uuid(), $2, $3, now() + interval '3 days', $4, 'scheduled', $5, $3) RETURNING id`, [org, c, owner, kind, `backfill-key-${++n}`])).rows[0].id as string;
    const a1 = await appt(ORG_A, cA, IDS.alice, 'Corte');
    const a2 = await appt(ORG_A, cA, IDS.alice, ' corte ');
    const a3 = await appt(ORG_A, cA, IDS.alice, 'Consulta');
    const b1 = await appt(ORG_B, cB, IDS.bob, 'Corte');
    const owner = new Client({ connectionString: info.ownerUrl }); // con RLS forzada: sin el bucle por empresa no tocaría nada
    await owner.connect();
    try {
      await owner.query(block);
    } finally {
      await owner.end();
    }
    expect((await typesOf(T.alice)).map((x) => x.name.toLowerCase())).toEqual(['consulta', 'corte']);
    expect((await typesOf(T.bob)).map((x) => x.name)).toEqual(['Corte']);
    const rows = (await admin.query(`SELECT a.id, a.kind, t.id AS type_id, t.organization_id AS type_org, a.organization_id AS org, lower(t.name) AS type_name, t.ai_can_book, t.ai_can_reschedule, t.ai_can_cancel FROM appointments a JOIN appointment_types t ON t.id = a.type_id`)).rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(4); // todas quedaron enlazadas
    for (const r of rows) {
      expect(r['type_org']).toBe(r['org']); // nunca a un tipo de otra empresa
      expect([r['ai_can_book'], r['ai_can_reschedule'], r['ai_can_cancel']]).toEqual([false, false, false]);
    }
    const typeOf = (id: string) => rows.find((r) => r['id'] === id)!;
    expect(typeOf(a1)['type_id']).toBe(typeOf(a2)['type_id']); // «Corte» y « corte » son el mismo tipo
    expect(typeOf(a1)['type_id']).not.toBe(typeOf(a3)['type_id']);
    expect(typeOf(b1)['type_id']).not.toBe(typeOf(a1)['type_id']);
    expect(typeOf(a2)['kind']).toBe(' corte '); // la cita conserva su texto
  });
});
