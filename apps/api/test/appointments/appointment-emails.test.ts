// ADR-106 — Correos de la cita al cliente: confirmación, cambio de hora y recordatorios.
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
import { AppointmentEmailsJob, AppointmentsModule } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { MAIL_PROVIDER, type MemoryMailProvider } from '../../src/mail';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { CalendarModule, FakeCalendarProvider } from '../../src/modules/calendar';
import { ChannelsModule } from '../../src/modules/channels';
import { FormsModule } from '../../src/modules/forms';
import { NotificationsModule } from '../../src/modules/notifications';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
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

interface Form { id: string; public_token: string; status: string; missing: string[]; booking: { type_id: string | null; agenda_id: string | null; order: string; channel_id: string | null; template_id: string | null; params: Record<string, string> }; fields: Array<{ key: string; disqualify: string[] | null }> }
const FIELDS = [
  { label: 'Correo', kind: 'email', maps_to: 'email', required: false },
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
const send = async (token: string, o: { inversion?: string; phone?: string; key?: string; correo?: string; nombre?: string } = {}): Promise<{ key: string; r: Pub }> => {
  phones += 1;
  const key = o.key ?? `envio-${randomUUID()}`;
  return { key, r: await pub('POST', `/public/forms/${token}/submit`, { key, body: { values: { nombre: o.nombre ?? 'Lucía Paredes', ...(o.correo ? { correo: o.correo } : {}), whatsapp: o.phone ?? `09842${String(17000 + phones)}`, inversion: o.inversion ?? 'Más de $300' }, consent: true, captcha_token: 'fake-pass' } }) };
};
const book = (token: string, key: string, startsAt: string, origin?: string | null) => pub('POST', `/public/forms/${token}/book`, { key, body: { starts_at: startsAt }, ...(origin !== undefined ? { origin } : {}) });
const slots = async (token: string, from?: string): Promise<string[]> => {
  const r = await pub('GET', `/public/forms/${token}/slots${from ? `?from=${from}` : ''}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.days as Array<{ slots: string[] }>).flatMap((d) => d.slots);
};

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

const MIN = 60_000;
const mails = (): MemoryMailProvider => app.get(MAIL_PROVIDER, { strict: false }) as MemoryMailProvider;
const run = (at = new Date()): Promise<number> => app.get(AppointmentEmailsJob).run(at);
const emails = (id: string) => rows(`SELECT kind, offset_minutes, status, reason, attempts, send_at FROM appointment_emails WHERE appointment_id = $1 ORDER BY send_at, created_at, id`, [id]);
const inH = (h: number): string => new Date(Date.now() + h * 60 * MIN).toISOString();
let seq = 0;
async function conv(o: { email?: string | null; org?: string; owner?: string; consent?: string } = {}): Promise<{ conv: string; contact: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const owner = o.owner ?? IDS.carol;
  const ch = (await rows(`INSERT INTO channel_accounts(id, organization_id, provider, is_official, name, status) VALUES (gen_random_uuid(), $1, 'evolution', false, $2, 'active') RETURNING id`, [org, `QR ${seq}`]))[0]!['id'];
  const contact = (await rows(`INSERT INTO contacts(id, organization_id, name, owner_id, email, consent) VALUES (gen_random_uuid(), $1, 'Lucía Paredes', $2, $3, $4) RETURNING id`, [org, owner, o.email === undefined ? 'lucia@cliente.test' : o.email, o.consent ?? 'granted']))[0]!['id'] as string;
  const id = (await rows(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now(), 0, $5) RETURNING id`, [org, contact, ch, owner, `59398700${1000 + seq}`]))[0]!['id'] as string;
  return { conv: id, contact };
}
interface Appt { id: string; starts_at: string; emails: Array<{ kind: string; offset_minutes: number | null; status: string; reason: string | null }> }
const mk = async (c: string, body: Row = {}, token = T.carol): Promise<Appt> => {
  const r = await fetch(`${base}/appointments`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': `k-${randomUUID()}` }, body: JSON.stringify({ conversation_id: c, starts_at: inH(30), ...body }) });
  const b = await json<Appt>(r);
  expect(r.status, JSON.stringify(b)).toBe(201);
  return b;
};

beforeEach(() => { mails().appointmentOutbox.length = 0; mails().failNext = false; });

describe('correos de la cita al cliente (ADR-106)', () => {
  it('formulario con videollamada: la confirmación va al correo que dejó en el envío, espera el enlace y lo lleva; los recordatorios salen un día y una hora antes', async () => {
    await connectGoogle();
    gcal.meet = 'slow';
    await admin.query(`INSERT INTO organization_profiles(organization_id, contact_email) VALUES ($1, 'hola@barberia.test')`, [ORG_A]);
    const type = await mkType(T.alice, { modality: 'video' });
    const f = await ready({ booking_type_id: type, booking_agenda_id: await mkAgenda(T.alice) });
    // el contacto ya existía con OTRO correo: manda el que acaba de escribir
    const old = (await rows(`INSERT INTO contacts(id, organization_id, name, email) VALUES (gen_random_uuid(), $1, 'Lucía Paredes', 'viejo@cliente.test') RETURNING id`, [ORG_A]))[0]!['id'];
    await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, '+593984299999', true)`, [ORG_A, old]);
    const free = (await slots(f.public_token)).filter((s) => new Date(s).getTime() > Date.now() + 2 * DAY);
    const { key, r } = await send(f.public_token, { phone: '0984299999', correo: 'nuevo@cliente.test' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await book(f.public_token, key, free[0]!)).status).toBe(200);
    const a = (await rows(`SELECT id, starts_at, contact_id FROM appointments`))[0]!;
    expect(a['contact_id']).toBe(old);
    const start = (a['starts_at'] as Date).getTime();
    expect(await emails(a['id'] as string)).toMatchObject([{ kind: 'confirmation', status: 'scheduled' }, { kind: 'reminder', offset_minutes: 1440 }, { kind: 'reminder', offset_minutes: 60 }]);

    // el enlace todavía no está: se espera sin gastar intentos
    await admin.query(`UPDATE appointment_calendar_events SET meeting_state = 'pending', meeting_url = NULL`);
    await run();
    expect(mails().appointmentOutbox).toHaveLength(0);
    expect((await emails(a['id'] as string))[0]).toMatchObject({ status: 'scheduled', attempts: 0 });
    await admin.query(`UPDATE appointment_calendar_events SET meeting_state = 'ready', meeting_url = 'https://meet.google.com/abc-defg-hij'`);
    await run(new Date(Date.now() + 30_000));
    expect(mails().appointmentOutbox).toMatchObject([{ to: 'nuevo@cliente.test', kind: 'confirmation', organizationName: 'Barbería Norte', replyTo: 'hola@barberia.test', firstName: 'Lucía', meetingUrl: 'https://meet.google.com/abc-defg-hij', meetingPending: false, zoneText: 'hora de Ecuador', durationMinutes: 30 }]);

    await run(new Date(start - DAY + MIN));
    await run(new Date(start - DAY + 2 * MIN)); // repetir la tarea no repite el correo
    await run(new Date(start - 60 * MIN + 5_000));
    expect(mails().appointmentOutbox.map((m) => [m.kind, m.to])).toEqual([['confirmation', 'nuevo@cliente.test'], ['reminder', 'nuevo@cliente.test'], ['reminder', 'nuevo@cliente.test']]);
    expect(new Set(mails().appointmentOutbox.map((m) => m.idempotencyKey)).size).toBe(3);
    expect((await emails(a['id'] as string)).map((e) => e['status'])).toEqual(['sent', 'sent', 'sent']);
    // la dirección no queda en la auditoría
    expect(JSON.stringify(await rows(`SELECT old_value, new_value FROM audit_logs WHERE entity_type = 'appointment'`))).not.toContain('nuevo@cliente.test');
  });

  it('si el enlace no llega en diez minutos, la confirmación sale y lo dice', async () => {
    await connectGoogle();
    gcal.meet = 'slow';
    const { conv: c } = await conv();
    const a = await mk(c, { video_call: true });
    await run(new Date(Date.now() + 11 * MIN));
    expect(mails().appointmentOutbox).toMatchObject([{ kind: 'confirmation', meetingUrl: null, meetingPending: true }]);
    expect((await emails(a.id))[0]).toMatchObject({ status: 'sent' });
  });

  it('a mano: usa el correo de la ficha y los recordatorios elegidos; se ve en la cita y se puede apagar', async () => {
    const { conv: c } = await conv();
    const a = await mk(c, { reminders: [60] });
    expect(a.emails).toMatchObject([{ kind: 'confirmation', status: 'scheduled' }, { kind: 'reminder', offset_minutes: 60, status: 'scheduled' }]);
    await run();
    expect(mails().appointmentOutbox).toMatchObject([{ to: 'lucia@cliente.test', kind: 'confirmation', meetingUrl: null, meetingPending: false }]);
    expect((await good<Appt>(call('GET', `/appointments/${a.id}`, T.carol))).emails[0]).toMatchObject({ status: 'sent' });
    const off = await mk((await conv()).conv, { reminders: [60], client_emails: false, starts_at: inH(40) });
    expect(off.emails).toEqual([]);
    // cambiarle la hora tampoco manda nada
    expect((await good<Appt>(call('PATCH', `/appointments/${off.id}`, T.carol, { starts_at: inH(50) }))).emails).toEqual([]);
  });

  it('un tipo de cita con los correos apagados no manda ninguno', async () => {
    const type = await mkType(T.alice, { email_enabled: false });
    expect((await mk((await conv()).conv, { type_id: type })).emails).toEqual([]);
    await good(call('PATCH', `/appointment-types/${type}`, T.alice, { email_enabled: true }));
    expect((await mk((await conv()).conv, { type_id: type, starts_at: inH(40) })).emails).toHaveLength(1);
  });

  it('reprogramar avisa la hora nueva y rehace los recordatorios; si la confirmación no había salido, basta con ella', async () => {
    const a = await mk((await conv()).conv, { reminders: [60] });
    const moved = inH(52);
    await good(call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: moved }));
    expect((await emails(a.id)).filter((e) => e['status'] === 'scheduled').map((e) => e['kind'])).toEqual(['confirmation', 'reminder']);
    await run();
    expect(mails().appointmentOutbox).toHaveLength(1);
    await good(call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: inH(76) }));
    await run();
    expect(mails().appointmentOutbox.map((m) => m.kind)).toEqual(['confirmation', 'rescheduled']);
    const live = (await emails(a.id)).filter((e) => e['status'] === 'scheduled');
    expect(live).toHaveLength(1);
    expect(Math.abs((live[0]!['send_at'] as Date).getTime() - (Date.now() + 75 * 60 * MIN))).toBeLessThan(MIN);
    // cambiar solo los recordatorios no vuelve a escribirle
    await good(call('PATCH', `/appointments/${a.id}`, T.carol, { reminders: [1440, 60] }));
    await run();
    expect(mails().appointmentOutbox).toHaveLength(2);
    expect((await emails(a.id)).filter((e) => e['status'] === 'scheduled').map((e) => e['offset_minutes'])).toEqual([1440, 60]);
  });

  it('cancelar o completar corta los correos pendientes', async () => {
    const a = await mk((await conv()).conv, { reminders: [60] });
    await good(call('POST', `/appointments/${a.id}/cancel`, T.carol, { reason: 'No puede' }));
    const b = await mk((await conv()).conv, { reminders: [60], starts_at: inH(40) });
    await good(call('POST', `/appointments/${b.id}/complete`, T.carol));
    await run(new Date(Date.now() + 29.5 * 60 * MIN));
    expect(mails().appointmentOutbox).toHaveLength(0);
    expect((await emails(a.id)).map((e) => e['reason'])).toEqual(['appointment_cancelled', 'appointment_cancelled']);
    expect((await emails(b.id)).map((e) => e['reason'])).toEqual(['appointment_completed', 'appointment_completed']);
  });

  it('sin correo, sin consentimiento o demasiado tarde: no sale y queda el motivo', async () => {
    const none = await mk((await conv({ email: null })).conv);
    const c = await conv();
    const revoked = await mk(c.conv, { starts_at: inH(31) });
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [c.contact]);
    const late = await mk((await conv()).conv, { starts_at: inH(32) });
    await admin.query(`UPDATE appointment_emails SET send_at = now() - interval '25 hours' WHERE appointment_id = $1`, [late.id]);
    await run();
    expect(mails().appointmentOutbox).toHaveLength(0);
    for (const [x, reason] of [[none, 'no_email'], [revoked, 'consent_revoked'], [late, 'too_late']] as const) expect(await emails(x.id)).toMatchObject([{ status: 'skipped', reason }]);
  });

  it('un fallo del proveedor se reintenta con espera y a la quinta queda como fallido; la cita sigue igual', async () => {
    const a = await mk((await conv()).conv);
    mails().failNext = true;
    await run();
    expect(await emails(a.id)).toMatchObject([{ status: 'scheduled', attempts: 1 }]);
    await run(new Date(Date.now() + MIN)); // todavía no toca
    expect(mails().appointmentOutbox).toHaveLength(0);
    await run(new Date(Date.now() + 3 * MIN));
    expect(mails().appointmentOutbox).toHaveLength(1);
    const b = await mk((await conv()).conv, { starts_at: inH(40) });
    let t = Date.now();
    for (let i = 0; i < 5; i++) { mails().failNext = true; await run(new Date(t)); t += 121 * MIN; }
    mails().failNext = false;
    await run(new Date(t));
    expect(await emails(b.id)).toMatchObject([{ status: 'failed', reason: 'send_failed', attempts: 5 }]);
    expect(await rows(`SELECT status FROM appointments WHERE id = $1`, [b.id])).toEqual([{ status: 'scheduled' }]);
  });

  it('dos pasadas a la vez mandan un solo correo', async () => {
    await mk((await conv()).conv);
    await Promise.all([run(), run(), run()]);
    expect(mails().appointmentOutbox).toHaveLength(1);
  });

  it('un nombre escrito para engañar no llega al correo', async () => {
    const type = await mkType(T.alice);
    const f = await ready({ booking_type_id: type, booking_agenda_id: await mkAgenda(T.alice) });
    const at = (await slots(f.public_token))[8]!;
    const { key } = await send(f.public_token, { correo: 'tercero@otro.test', nombre: 'www.premio.test ganaste' });
    expect((await book(f.public_token, key, at)).status).toBe(200);
    await run();
    expect(mails().appointmentOutbox).toMatchObject([{ to: 'tercero@otro.test', firstName: null }]);
    expect(JSON.stringify(mails().appointmentOutbox)).not.toContain('premio');
  });

  it('A↔B: cada empresa manda lo suyo con su nombre, y la base impide ver o borrar lo de otra', async () => {
    const a = await mk((await conv()).conv);
    await mk((await conv({ org: ORG_B, owner: IDS.bob, email: 'cliente@b.test' })).conv, {}, T.bob);
    await run();
    expect(mails().appointmentOutbox.map((m) => [m.organizationName, m.to]).sort()).toEqual([['Barbería Norte', 'lucia@cliente.test'], ['Estudio Luna', 'cliente@b.test']]);
    expect((await call('GET', `/appointments/${a.id}`, T.bob)).status).toBe(404);
    const c = new Client({ connectionString: info.rwUrl });
    await c.connect();
    try {
      expect((await c.query('SELECT 1 FROM appointment_emails').catch(() => ({ rowCount: 0 }))).rowCount).toBe(0);
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_B]);
      expect((await c.query('SELECT organization_id FROM appointment_emails')).rows).toEqual([{ organization_id: ORG_B }]);
      await expect(c.query('DELETE FROM appointment_emails')).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});
