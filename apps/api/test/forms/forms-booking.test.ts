// ADR-104 — Formularios que agendan: preguntas filtro, calendario público y enlace de la reunión. Rutas cubiertas:
//   GET /v1/public/forms/:token/slots
//   OPTIONS /v1/public/forms/:token/book
//   POST /v1/public/forms/:token/book
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgendasModule } from '../../src/modules/agendas';
import { AppointmentsModule, AppointmentsService } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { CalendarModule, FakeCalendarProvider } from '../../src/modules/calendar';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { FormsModule } from '../../src/modules/forms';
import { NotificationsModule } from '../../src/modules/notifications';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

const gcal = new FakeCalendarProvider();
@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AgendasModule, ChannelsModule, TemplatesModule, AttributionModule.register(), NotificationsModule, AppointmentsModule, FormsModule, CalendarModule.register({ provider: gcal }), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  root: 'd0000000-0000-4000-8000-0000000000d0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const LANDING = 'https://landing.test';
const FRONT = 'https://app.ejemplo.test';
const TZ = 'America/Guayaquil';
const DAY = 86_400_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const saved = { ...process.env };
type Row = Record<string, unknown>;

const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
async function good<X>(p: Promise<Response>, status = 200): Promise<X> {
  const r = await p;
  const b = await json<X>(r);
  expect(r.status, JSON.stringify(b)).toBe(status);
  return b;
}
interface PubBody { ok?: boolean; starts_at: string; message: string; redirect_url: string | null; booking: { order?: string; status?: string } | null; days: Array<{ date: string; slots: string[] }>; next_from: string | null; video: { state: string; url: string }; error: { code: string; message: string; details: Array<{ path: string; message: string }> } }
interface Pub { status: number; headers: Record<string, string | string[] | undefined>; body: PubBody }
function pub(method: string, path: string, o: { origin?: string | null; key?: string; body?: unknown } = {}): Promise<Pub> {
  return new Promise((resolve, reject) => {
    const u = new URL(`${base}${path}`);
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const origin = o.origin === null ? undefined : (o.origin ?? LANDING);
    const req = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...(origin ? { origin } : {}), ...(o.key ? { 'idempotency-key': o.key } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const rows = async (q: string, p: unknown[] = []): Promise<Row[]> => (await admin.query(q, p)).rows as Row[];
const code = (r: Pub): string => r.body?.error?.code as string;

interface Form { id: string; public_token: string; status: string; missing: string[]; booking: { type_id: string | null; agenda_id: string | null; order: string; channel_id: string | null; template_id: string | null; params: Record<string, string> }; fields: Array<{ key: string; disqualify: string[] | null }> }
const FIELDS = [
  { label: 'Nombre', kind: 'text', maps_to: 'name', required: true },
  { label: 'WhatsApp', kind: 'phone', maps_to: 'phone', required: true },
  { label: 'Inversión', kind: 'radio', maps_to: 'note', required: true, options: ['Menos de $300', 'Más de $300'], disqualify: ['Menos de $300'] },
];
const mkType = async (token: string, body: Row = {}): Promise<string> => (await good<{ id: string }>(call('POST', '/appointment-types', token, { name: 'Diagnóstico', duration_minutes: 30, min_notice_minutes: 0, horizon_days: 20, ...body }), 201)).id;
const mkAgenda = async (token: string, body: Row = {}): Promise<string> => (await good<{ id: string }>(call('POST', '/agendas', token, { name: 'Diagnósticos', capacity: 1, ...body }), 201)).id;
let phones = 0;
async function ready(patch: Row, fields = FIELDS, token = T.alice, name = 'Diagnóstico'): Promise<Form> {
  const f = await good<Form>(call('POST', '/forms', token, { name }), 201);
  await good(call('PUT', `/forms/${f.id}/fields`, token, { fields }));
  await good(call('PATCH', `/forms/${f.id}`, token, { allowed_domains: ['landing.test'], thanks_message: '¡Listo!', follow_up_task: false, ...patch }));
  return good<Form>(call('POST', `/forms/${f.id}/publish`, token));
}
const send = async (token: string, o: { inversion?: string; phone?: string; key?: string } = {}): Promise<{ key: string; r: Pub }> => {
  phones += 1;
  const key = o.key ?? `envio-${randomUUID()}`;
  return { key, r: await pub('POST', `/public/forms/${token}/submit`, { key, body: { values: { nombre: 'Lucía Paredes', whatsapp: o.phone ?? `09842${String(17000 + phones)}`, inversion: o.inversion ?? 'Más de $300' }, consent: true, captcha_token: 'fake-pass' } }) };
};
const book = (token: string, key: string, startsAt: string, origin?: string | null) => pub('POST', `/public/forms/${token}/book`, { key, body: { starts_at: startsAt }, ...(origin !== undefined ? { origin } : {}) });
const slots = async (token: string, from?: string): Promise<string[]> => {
  const r = await pub('GET', `/public/forms/${token}/slots${from ? `?from=${from}` : ''}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.days as Array<{ slots: string[] }>).flatMap((d) => d.slots);
};
const appts = () => rows(`SELECT * FROM appointments ORDER BY created_at`);
const confirm = (at = new Date()): Promise<number> => TenantContext.run({ organizationId: ORG_A }, () => app.get(AppointmentsService).runConfirmations(at, TZ, 'Barbería Norte'));
const qr = async (org = ORG_A): Promise<string> => (await rows(`INSERT INTO channel_accounts(id, organization_id, provider, is_official, name, status) VALUES (gen_random_uuid(), $1, 'evolution', false, 'QR', 'active') RETURNING id`, [org]))[0]!['id'] as string;

async function connectGoogle(): Promise<void> {
  await good(call('PUT', '/platform/providers/calendar/google/credentials', T.root, { values: { client_id: 'cliente-de-prueba.example.test', client_secret: 'secreto-de-cliente-de-prueba-0001' } }));
  await good(call('PUT', '/platform/providers/calendar/active', T.root, { provider: 'google' }));
  const { url } = await good<{ url: string }>(call('POST', '/calendar/connection/start', T.alice, { mode: 'own' }));
  const back = await fetch(`${base}/integrations/google-calendar/callback?${new URLSearchParams({ code: 'good', state: new URL(url).searchParams.get('state')! }).toString()}`, { redirect: 'manual' });
  expect(back.headers.get('location')).toContain('calendar=connected');
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: process.env['TEST_LOG'] ?? 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: FRONT, MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AI_PROVIDER: 'fake', CAPI_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: randomBytes(32).toString('base64') });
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
  await admin.query('TRUNCATE notifications, appointment_calendar_events, calendar_connections, provider_credentials, provider_selection, platform_audit, appointment_reminders, appointments, forms, form_routes, appointment_types, agendas, message_templates, messages, conversations, channel_accounts, channel_routes, tasks, meta_events, pipelines, tags, contacts, queues, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,$4)`, [id, kind, name, TZ]);
  for (const [id, email, name, org, role] of [[IDS.alice, 'alice@a.test', 'Alicia Torres', ORG_A, 'client_admin'], [IDS.carol, 'carol@a.test', 'Carolina Vera', ORG_A, 'advisor'], [IDS.bob, 'bob@b.test', 'Beto Luna', ORG_B, 'client_admin'], [IDS.root, 'root@plat.test', 'Raíz', IDS.platformOrg, 'super_admin']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [id, org, role]);
  }
  app.get(OrgDirectoryService).invalidate();
  const login = async (email: string): Promise<string> => (await good<{ access_token: string }>(call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' }))).access_token;
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  gcal.meet = 'ready';
});

describe('configuración de la agenda del formulario', () => {
  it('guarda tipo, agenda, orden y mensaje; quitar el tipo quita lo demás; otra empresa, un archivado o un dato sin su pareja se rechazan', async () => {
    const type = await mkType(T.alice);
    const agenda = await mkAgenda(T.alice);
    const f = await good<Form>(call('POST', '/forms', T.alice, { name: 'Uno' }), 201);
    expect(f.booking).toEqual({ type_id: null, agenda_id: null, days: null, order: 'form_first', channel_id: null, template_id: null, params: {} });
    const channel = await qr();
    const set = await good<Form & { disqualified_message: string }>(call('PATCH', `/forms/${f.id}`, T.alice, { booking_type_id: type, booking_agenda_id: agenda, booking_order: 'calendar_first', booking_channel_id: channel, disqualified_message: 'Por ahora no podemos ayudarte.' }));
    expect(set).toMatchObject({ booking: { type_id: type, agenda_id: agenda, order: 'calendar_first', channel_id: channel }, disqualified_message: 'Por ahora no podemos ayudarte.', missing: [] });
    expect((await rows(`SELECT field FROM audit_logs WHERE entity_id = $1 AND field LIKE 'booking%'`, [f.id])).length).toBeGreaterThanOrEqual(4);
    const bType = await mkType(T.bob);
    const bAgenda = await mkAgenda(T.bob);
    const status = async (b: Row): Promise<number> => (await call('PATCH', `/forms/${f.id}`, T.alice, b)).status;
    for (const b of [{ booking_type_id: bType }, { booking_agenda_id: bAgenda }, { booking_channel_id: await qr(ORG_B) }, { booking_order: 'otro' }, { booking_template_id: randomUUID() }, { disqualified_message: '' }]) expect(await status(b), JSON.stringify(b)).toBe(400);
    const off = await good<Form>(call('PATCH', `/forms/${f.id}`, T.alice, { booking_type_id: null }));
    expect(off.booking).toMatchObject({ type_id: null, agenda_id: null, channel_id: null });
    expect(await status({ booking_agenda_id: agenda })).toBe(400); // sin tipo de cita no hay agenda
    // sin agenda compartida ni asesor fijo no hay horas que ofrecer: lo dice y no deja publicar
    const lonely = await good<Form>(call('PATCH', `/forms/${f.id}`, T.alice, { booking_type_id: type }));
    expect(lonely.missing).toEqual(['Elige una agenda compartida o un asesor fijo para ofrecer sus horas']);
    expect((await call('POST', `/forms/${f.id}/publish`, T.alice)).status).toBe(409);
    expect((await good<Form>(call('PATCH', `/forms/${f.id}`, T.alice, { owner_id: IDS.carol }))).missing).toEqual([]);
  });

  it('las respuestas que no califican: una de las opciones, en una pregunta obligatoria de selección', async () => {
    const f = await good<Form>(call('POST', '/forms', T.alice, { name: 'Uno' }), 201);
    const put = (last: Row) => call('PUT', `/forms/${f.id}/fields`, T.alice, { fields: [...FIELDS.slice(0, 2), { ...FIELDS[2], ...last }] });
    expect((await good<Form>(put({}))).fields[2]).toMatchObject({ key: 'inversion', disqualify: ['Menos de $300'] });
    expect((await put({ disqualify: ['Otra'] })).status).toBe(400);
    expect((await put({ required: false })).status).toBe(400);
    expect((await put({ kind: 'text', options: null })).status).toBe(400);
    expect((await good<Form>(put({ disqualify: [] }))).fields[2]!.disqualify).toBeNull();
  });

  it('WhatsApp oficial exige una plantilla y sus variables se validan', async () => {
    const type = await mkType(T.alice, { modality: 'video' });
    const f = await good<Form>(call('POST', '/forms', T.alice, { name: 'Uno' }), 201);
    const ch = await good<{ id: string }>(call('POST', '/channels', T.alice, { name: 'Ventas', waba_id: '1234567890123', phone_number_id: '1090123456789', access_token: FAKE_WHATSAPP_TOKEN }), 201);
    await good(call('POST', `/channels/${ch.id}/templates/sync`, T.alice));
    const tpl = (await rows(`SELECT id FROM message_templates WHERE name = 'recordatorio_cita'`))[0]!['id'];
    const set = { booking_type_id: type, booking_channel_id: ch.id };
    expect((await call('PATCH', `/forms/${f.id}`, T.alice, set)).status).toBe(400);
    expect((await call('PATCH', `/forms/${f.id}`, T.alice, { ...set, booking_template_id: tpl })).status).toBe(400); // faltan valores
    expect((await call('PATCH', `/forms/${f.id}`, T.alice, { ...set, booking_template_id: tpl, booking_params: { 'body:1': '{{asesor}}', 'body:2': 'a', 'body:3': 'b' } })).status).toBe(400);
    await good(call('PATCH', `/forms/${f.id}`, T.alice, { ...set, booking_template_id: tpl, booking_params: { 'body:1': '{{primer_nombre}}', 'body:2': '{{fecha}}', 'body:3': '{{enlace_videollamada}}' } }));
  });
});

describe('agendar desde el formulario', () => {
  it('formulario → horas → cita: guarda el lead, crea la cita con su origen, ocupa la hora y repetir devuelve la misma', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: await mkAgenda(T.alice) });
    const def = await pub('GET', `/public/forms/${f.public_token}`);
    expect(def.body.booking).toEqual({ order: 'form_first', type_name: 'Diagnóstico', duration_minutes: 30, timezone: TZ, modality: 'in_person' });
    expect(JSON.stringify(def.body)).not.toMatch(/disqualif|agenda_id/); // el visitante no ve qué respuestas filtran
    const free = await slots(f.public_token);
    expect(free.length).toBeGreaterThan(10);
    expect(free.every((s) => new Date(s).getTime() > Date.now())).toBe(true);
    // Solo horas en punto y medias; a un día al que no le queda ninguna (hoy, pasadas las 23:30) se le ofrecen las que tenga
    const day = (s: string): string => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(s));
    const [first, ...others] = [...new Set(free.map(day))].map((d) => free.filter((s) => day(s) === d));
    const round = (s: string): boolean => new Date(s).getUTCMinutes() % 30 === 0;
    expect(others.flat().every(round)).toBe(true);
    expect(first!.every(round) || !first!.some(round)).toBe(true);
    const { key, r } = await send(f.public_token);
    expect(r.body).toMatchObject({ ok: true, booking: { status: 'open' } });
    const at = free[6]!;
    const done = await book(f.public_token, key, at);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.headers['access-control-allow-origin']).toBe(LANDING);
    expect(done.body).toEqual({ ok: true, event_id: expect.stringMatching(/^schedule:[0-9a-f-]{36}$/), starts_at: at, duration_minutes: 30, timezone: TZ, type_name: 'Diagnóstico', video: null, place: null, whatsapp: false, message: '¡Listo!', redirect_url: null });
    const [a] = await appts();
    expect(a).toMatchObject({ created_via: 'form', kind: 'Diagnóstico', conversation_id: null, created_by: null, owner_id: null, status: 'scheduled' });
    expect((await rows(`SELECT new_value, source FROM audit_logs WHERE entity_type = 'appointment'`))[0]).toMatchObject({ source: 'api', new_value: { form_id: f.id } });
    expect(await slots(f.public_token)).not.toContain(at);
    expect((await book(f.public_token, key, free[8]!)).body.starts_at).toBe(at); // el mismo envío: la misma cita
    expect(await appts()).toHaveLength(1);
    // la lista de envíos muestra la cita; sin asesor se avisa a la administración
    const subs = await good<{ items: Row[] }>(call('GET', `/forms/${f.id}/submissions`, T.alice));
    expect(subs.items[0]).toMatchObject({ disqualified: false, appointment: { id: a!['id'], starts_at: at, status: 'scheduled' } });
    expect(await rows(`SELECT 1 FROM notifications WHERE type = 'appointment_unassigned'`)).toHaveLength(1);
  });

  it('horario propio del formulario: solo ofrece y solo acepta esas horas, aunque la agenda atienda otras; quitarlo vuelve a las de la agenda', async () => {
    const agenda = await mkAgenda(T.alice, { days: { mon: [['08:00', '12:00']] } });
    const own = { mon: [['19:00', '20:00']], wed: [['10:00', '11:00'], ['15:00', '15:30']] };
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: agenda, booking_days: own });
    const saved = await good<{ booking: { days: Row } }>(call('GET', `/forms/${f.id}`, T.alice));
    expect(saved.booking.days).toEqual({ sun: [], tue: [], thu: [], fri: [], sat: [], ...own });
    const local = (iso: string): string => new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: TZ }).format(new Date(iso));
    const free = await slots(f.public_token);
    expect(new Set(free.map(local))).toEqual(new Set(['Mon 19:00', 'Mon 19:30', 'Wed 10:00', 'Wed 10:30', 'Wed 15:00']));
    const { key } = await send(f.public_token);
    // Una hora que la agenda sí atiende, pero el formulario no ofrece (lunes 08:00)
    const monday = free.find((s) => local(s) === 'Mon 19:00')!;
    const out = await book(f.public_token, key, new Date(new Date(monday).getTime() - 11 * 3_600_000 + 7 * DAY).toISOString());
    expect([out.status, code(out)]).toEqual([409, 'SLOT_TAKEN']);
    expect(out.body.error.details.every((d) => free.includes(d.message) || /^(Mon 19|Wed 1[05])/.test(local(d.message)))).toBe(true);
    expect((await book(f.public_token, key, monday)).status).toBe(200);
    expect(await slots(f.public_token)).not.toContain(monday);
    // Lo que no es un horario se rechaza; otra empresa no puede tocarlo
    const status = async (b: Row, token = T.alice): Promise<number> => (await call('PATCH', `/forms/${f.id}`, token, b)).status;
    for (const days of [{}, { mon: [] }, { mon: [['12:00', '09:00']] }, { mon: [['09:00', '12:00'], ['11:00', '13:00']] }, { lunes: [['09:00', '12:00']] }]) expect(await status({ booking_days: days }), JSON.stringify(days)).toBe(400);
    expect(await status({ booking_days: own }, T.bob)).toBe(404);
    await good(call('PATCH', `/forms/${f.id}`, T.alice, { booking_days: null }));
    expect(new Set((await slots(f.public_token)).map((s) => local(s).slice(0, 6)))).toEqual(new Set(['Mon 08', 'Mon 09', 'Mon 10', 'Mon 11']));
    // Dejar de agendar suelta también el horario; sin tipo de cita no se puede poner
    await good(call('PATCH', `/forms/${f.id}`, T.alice, { booking_days: own }));
    expect((await good<{ booking: { days: unknown } }>(call('PATCH', `/forms/${f.id}`, T.alice, { booking_type_id: null }))).booking.days).toBeNull();
    expect(await status({ booking_days: own })).toBe(400);
  });

  it('horario propio con la agenda personal del asesor: reemplaza al suyo y sus citas siguen ocupando', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), owner_id: IDS.carol, booking_days: { tue: [['20:00', '21:00']] } });
    const free = await slots(f.public_token);
    expect(free.length).toBeGreaterThanOrEqual(2);
    const { key } = await send(f.public_token);
    expect((await book(f.public_token, key, free[0]!)).status).toBe(200);
    expect(await slots(f.public_token)).not.toContain(free[0]);
  });

  it('encabezado y texto: se guardan, salen en la definición pública y vacíos se quitan', async () => {
    const intro = '**Agenda tu auditoría**\n- 30 minutos\n- https://ejemplo.test';
    const f = await ready({ heading: '  Agenda de auditoría ', intro });
    expect((await pub('GET', `/public/forms/${f.public_token}`)).body).toMatchObject({ heading: 'Agenda de auditoría', intro });
    expect(await rows(`SELECT new_value FROM audit_logs WHERE entity_id = $1 AND field = 'heading'`, [f.id])).toHaveLength(1);
    expect((await call('PATCH', `/forms/${f.id}`, T.alice, { heading: 'x'.repeat(121) })).status).toBe(400);
    expect((await call('PATCH', `/forms/${f.id}`, T.alice, { intro: 'x'.repeat(2001) })).status).toBe(400);
    await good(call('PATCH', `/forms/${f.id}`, T.alice, { heading: '', intro: ' ' }));
    expect((await pub('GET', `/public/forms/${f.public_token}`)).body).toMatchObject({ heading: null, intro: null });
  });

  it('quien no pasa el filtro queda como lead, lee el otro mensaje y no puede agendar', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: await mkAgenda(T.alice), disqualified_message: 'Por ahora no.', redirect_url: 'https://landing.test/gracias' });
    const { key, r } = await send(f.public_token, { inversion: 'menos de $300' });
    expect(r.body).toMatchObject({ message: 'Por ahora no.', redirect_url: null, booking: { status: 'not_qualified' } });
    expect((await send(f.public_token, { inversion: 'menos de $300', key })).r.body.booking).toEqual({ status: 'not_qualified' });
    const no = await book(f.public_token, key, (await slots(f.public_token))[0]!);
    expect([no.status, code(no)]).toEqual([409, 'NOT_QUALIFIED']);
    expect(await rows('SELECT 1 FROM contacts')).toHaveLength(1);
    expect(await appts()).toHaveLength(0);
  });

  it('dos visitantes a la vez por la última plaza: una cita; el otro recibe otras horas y puede elegir de nuevo', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: await mkAgenda(T.alice) });
    const [x, y] = [await send(f.public_token), await send(f.public_token)];
    const at = (await slots(f.public_token))[4]!;
    const both = await Promise.all([book(f.public_token, x.key, at), book(f.public_token, y.key, at)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const lost = both.find((r) => r.status === 409)!;
    expect(code(lost)).toBe('SLOT_TAKEN');
    expect(lost.body.error.message).not.toMatch(/asesor|persona|cupo/i);
    const again = await book(f.public_token, both[0]!.status === 409 ? x.key : y.key, (await slots(f.public_token))[0]!);
    expect(again.status).toBe(200);
    expect(await appts()).toHaveLength(2);
  });

  it('una hora que no se ofrece (pasada, fuera de la rejilla o del horizonte) se rechaza; un contacto con su cita activa no agenda otra', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice, { min_notice_minutes: 120 }), booking_agenda_id: await mkAgenda(T.alice) });
    const phone = '0991234567';
    const { key } = await send(f.public_token, { phone });
    const free = await slots(f.public_token);
    for (const at of [new Date(Date.now() - DAY), new Date(Date.now() + 10 * 60_000), new Date(new Date(free[5]!).getTime() + 7 * 60_000), new Date(Date.now() + 60 * DAY)]) {
      const r = await book(f.public_token, key, at.toISOString());
      expect([r.status, code(r)], at.toISOString()).toEqual([409, 'SLOT_TAKEN']);
    }
    expect((await book(f.public_token, key, free[5]!)).status).toBe(200);
    const second = await send(f.public_token, { phone });
    const r = await book(f.public_token, second.key, free[9]!);
    expect([r.status, code(r)]).toEqual([409, 'ALREADY_BOOKED']);
    expect(JSON.stringify(r.body)).not.toContain(free[5]!.slice(0, 13)); // no revela cuándo es la otra cita
  });

  it('agenda personal: las horas y la cita son del asesor fijo, y se respeta lo que ya tiene ocupado', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), owner_id: IDS.carol });
    const at = (await slots(f.public_token))[3]!;
    await admin.query(`INSERT INTO contacts(id, organization_id, name, source) VALUES ('e0000000-0000-4000-8000-000000000001', $1, 'Otro', 'manual')`, [ORG_A]);
    const { key } = await send(f.public_token);
    expect((await book(f.public_token, key, at)).status).toBe(200);
    expect((await appts())[0]).toMatchObject({ owner_id: IDS.carol, agenda_id: null });
    expect(await slots(f.public_token)).not.toContain(at);
    // En una agenda compartida atiende el responsable del contacto; si está ocupado, la cita se hace igual y queda sin asesor
    const g = await ready({ booking_type_id: await mkType(T.alice, { name: 'Compartida' }), booking_agenda_id: await mkAgenda(T.alice, { capacity: 3 }), owner_id: IDS.carol }, FIELDS, T.alice, 'Compartida');
    const s1 = await send(g.public_token);
    expect((await book(g.public_token, s1.key, at)).status).toBe(200);
    const s2 = await send(g.public_token);
    const free = (await slots(g.public_token)).find((s) => new Date(s).getTime() > new Date(at).getTime())!;
    expect((await book(g.public_token, s2.key, free)).status).toBe(200);
    expect((await appts()).slice(1).map((a) => a['owner_id'])).toEqual([null, IDS.carol]);
  });

  it('sin calendario configurado, o con el tipo archivado, el formulario sigue recibiendo leads y no ofrece horas', async () => {
    const plain = await ready({}, FIELDS, T.alice, 'Sin agenda');
    expect((await pub('GET', `/public/forms/${plain.public_token}`)).body.booking).toBeNull();
    const p = await send(plain.public_token, { inversion: 'Menos de $300' });
    expect(p.r.body).toMatchObject({ booking: null, message: '¡Listo!' }); // sin agenda no hay filtro
    expect((await pub('GET', `/public/forms/${plain.public_token}/slots`)).status).toBe(404);
    expect((await book(plain.public_token, p.key, new Date(Date.now() + DAY).toISOString())).status).toBe(404);
    const type = await mkType(T.alice);
    const f = await ready({ booking_type_id: type, booking_agenda_id: await mkAgenda(T.alice) });
    await admin.query(`UPDATE appointment_types SET archived_at = now() WHERE id = $1`, [type]);
    expect((await pub('GET', `/public/forms/${f.public_token}`)).body.booking).toBeNull();
    const s = await send(f.public_token);
    expect(s.r.body).toMatchObject({ ok: true, booking: null });
    expect((await pub('GET', `/public/forms/${f.public_token}/slots`)).status).toBe(404);
    expect((await good<Form>(call('GET', `/forms/${f.id}`, T.alice))).missing).toEqual(['El tipo de cita de la agenda está archivado: elige otro']);
  });

  it('seguridad: origen, llave del envío, plazo y A↔B', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: await mkAgenda(T.alice) });
    const b = await ready({ booking_type_id: await mkType(T.bob), booking_agenda_id: await mkAgenda(T.bob) }, FIELDS, T.bob);
    const { key } = await send(f.public_token);
    const at = (await slots(f.public_token))[2]!;
    expect((await pub('GET', `/public/forms/${f.public_token}/slots`, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await book(f.public_token, key, at, 'https://evil.test')).status).toBe(403);
    expect((await book(f.public_token, key, at, null)).status).toBe(403);
    expect((await pub('OPTIONS', `/public/forms/${f.public_token}/book`)).status).toBe(204);
    expect((await pub('OPTIONS', `/public/forms/${f.public_token}/book`, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await pub('POST', `/public/forms/${f.public_token}/book`, { body: { starts_at: at } })).status).toBe(400); // sin llave
    expect((await book(f.public_token, 'otra-llave-cualquiera', at)).status).toBe(404);
    expect((await book(b.public_token, key, at)).status).toBe(404); // el envío de A no existe para el formulario de B
    expect((await pub('POST', `/public/forms/${f.public_token}/book`, { key, body: { starts_at: at, contact_id: randomUUID() } })).status).toBe(400);
    expect((await pub('GET', `/public/forms/${f.public_token}/slots?from=2026-02-31x`)).status).toBe(400);
    await admin.query(`UPDATE form_submissions SET created_at = now() - interval '25 hours'`);
    expect((await book(f.public_token, key, at)).status).toBe(404);
    expect(await appts()).toHaveLength(0);
    // Agendar en A no ocupa la hora en B
    const again = await send(f.public_token);
    expect((await book(f.public_token, again.key, at)).status).toBe(200);
    expect(await slots(b.public_token)).toContain(at);
    expect((await rows(`SELECT DISTINCT organization_id FROM appointments`)).map((r) => r['organization_id'])).toEqual([ORG_A]);
  });
});

describe('el enlace de la reunión', () => {
  it('con Google conectado: el visitante ve el enlace de Meet y por WhatsApp QR sale la confirmación con el mismo enlace', async () => {
    await connectGoogle();
    const f = await ready({ booking_type_id: await mkType(T.alice, { modality: 'video', reminder_offsets: [60] }), booking_agenda_id: await mkAgenda(T.alice), owner_id: IDS.carol, booking_channel_id: await qr() });
    const { key } = await send(f.public_token);
    const at = (await slots(f.public_token)).at(-1)!;
    const r = await book(f.public_token, key, at);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ whatsapp: true, video: { state: 'ready' } });
    expect(r.body.video.url).toMatch(/^https:\/\/meet\.google\.com\//);
    const [a] = await appts();
    expect(a).toMatchObject({ owner_id: IDS.carol, video_call: true, confirmation_state: 'pending' });
    expect((await rows(`SELECT owner_id FROM conversations WHERE id = $1`, [a!['conversation_id']]))[0]).toMatchObject({ owner_id: IDS.carol });
    expect(await rows(`SELECT offset_minutes FROM appointment_reminders`)).toEqual([{ offset_minutes: 60 }]);
    expect(await confirm()).toBe(1);
    const [m] = await rows(`SELECT * FROM messages WHERE kind = 'text'`);
    expect(m).toMatchObject({ sender_type: 'automation', status: 'queued', conversation_id: a!['conversation_id'] });
    expect(m!['body']).toContain(r.body.video.url);
  });

  it('por WhatsApp oficial sale la plantilla con el enlace, sin que el cliente haya escrito', async () => {
    await connectGoogle();
    const ch = await good<{ id: string }>(call('POST', '/channels', T.alice, { name: 'Ventas', waba_id: '1234567890123', phone_number_id: '1090123456789', access_token: FAKE_WHATSAPP_TOKEN }), 201);
    await good(call('POST', `/channels/${ch.id}/templates/sync`, T.alice));
    const tpl = (await rows(`SELECT id FROM message_templates WHERE name = 'recordatorio_cita'`))[0]!['id'];
    const f = await ready({ booking_type_id: await mkType(T.alice, { modality: 'video' }), booking_agenda_id: await mkAgenda(T.alice), booking_channel_id: ch.id, booking_template_id: tpl, booking_params: { 'body:1': '{{primer_nombre}}', 'body:2': '{{fecha}}', 'body:3': '{{hora}}: {{enlace_videollamada}}' } });
    gcal.meet = 'slow';
    gcal.slowPolls = 1000;
    const { key } = await send(f.public_token);
    const r = await book(f.public_token, key, (await slots(f.public_token))[5]!);
    expect(r.body).toMatchObject({ video: { state: 'pending', url: null }, whatsapp: true });
    await confirm(); // Google aún no entrega la sala: la plantilla espera
    expect(await rows(`SELECT 1 FROM messages WHERE kind = 'template'`)).toHaveLength(0);
    await admin.query(`UPDATE appointment_calendar_events SET meeting_state = 'ready', meeting_url = 'https://meet.google.com/abc-defg-hij', sync_state = 'synced'`);
    await confirm();
    const [m] = await rows(`SELECT * FROM messages WHERE kind = 'template'`);
    expect(m).toMatchObject({ sender_type: 'automation', status: 'queued' });
    expect(m!['body']).toMatch(/^Hola Lucía, te recordamos tu cita el .+: https:\/\/meet\.google\.com\/abc-defg-hij/);
    expect((await appts())[0]).toMatchObject({ confirmation_state: 'sent' });
  }, 20_000);

  it('sin Google conectado la cita se guarda igual: el mensaje sale sin enlace y el equipo lo ve en una nota', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice, { modality: 'video' }), booking_agenda_id: await mkAgenda(T.alice), booking_channel_id: await qr() });
    const { key } = await send(f.public_token);
    const r = await book(f.public_token, key, (await slots(f.public_token))[5]!);
    expect(r.body).toMatchObject({ ok: true, video: { state: 'failed', url: null }, whatsapp: true });
    await confirm();
    const [m] = await rows(`SELECT body FROM messages WHERE kind = 'text'`);
    expect(m!['body']).toMatch(/^Tu cita quedó agendada para /);
    expect(m!['body']).not.toMatch(/enlace|\{\{/);
    expect((await rows(`SELECT body FROM messages WHERE kind = 'note'`)).some((n) => String(n['body']).includes('Google Calendar no está conectado'))).toBe(true);
  });

  it('a un contacto que pidió la baja no se le escribe, pero puede agendar', async () => {
    const f = await ready({ booking_type_id: await mkType(T.alice), booking_agenda_id: await mkAgenda(T.alice), booking_channel_id: await qr() });
    const { key } = await send(f.public_token);
    await admin.query(`UPDATE contacts SET consent = 'revoked'`);
    const r = await book(f.public_token, key, (await slots(f.public_token))[1]!);
    expect(r.body).toMatchObject({ ok: true, whatsapp: false });
    await confirm();
    expect(await rows('SELECT 1 FROM messages')).toHaveLength(0);
  });
});
