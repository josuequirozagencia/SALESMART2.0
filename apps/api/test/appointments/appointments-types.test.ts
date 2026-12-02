// V28 PR 4b — Tipo y agenda al agendar, y traspaso de citas al cambiar el responsable del contacto (ADR-79, D15/D17). Las rutas son las de citas, agendas y tipos ya cubiertas en sus propios archivos.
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
import { AppointmentsModule, AppointmentsService, formatWhen, REMINDER_LIMIT, REMINDER_LIMIT_EXTENDED, REMINDER_MAX_LATE_MS } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_TEMPLATES, FAKE_WHATSAPP_TOKEN, FakeWhatsAppProvider, WHATSAPP_PROVIDER } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, OutboundDispatcher } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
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
  await admin.query('TRUNCATE appointment_reminders, appointments, appointment_types, agendas, message_templates, meta_events, response_timers, messages, conversation_participants, conversations, stage_history, opportunities, pipeline_stages, pipelines, contact_tags, tags, contact_phones, contacts, queue_products, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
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
const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
const key = (): string => `k-${randomUUID()}`;
const idem = (k = key()) => ({ 'idempotency-key': k });
const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;

interface Reminder { id: string; offset_minutes: number; send_at: string; status: string; via: string | null; reason: string | null; delivery: string | null }
interface Appt {
  id: string; status: string; starts_at: string; ends_at: string; kind: string; notes: string | null; owner: { id: string; name: string } | null; contact: { id: string; name: string };
  reminders: Reminder[]; reminder_offsets: number[]; reminder_template: { id: string; name: string } | null; cancel_reason: string | null; can: { edit: boolean; cancel: boolean; complete: boolean };
}
interface Options { timezone: string; max_reminders: number; window: { open: boolean; expires_at: string | null }; templates: Array<{ id: string; name: string }>; blocked: string | null }

let seq = 0;
/** Una conversación de A con su contacto (con clic de anuncio de Meta para que el Schedule sea atribuible). */
async function mkConv(o: { owner?: string | null; lastInbound?: Date | null; ctwa?: boolean; source?: string; org?: string; channel?: string } = {}): Promise<{ conv: string; contact: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id, ctwa_cl_id, source) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`, [org, `Cliente ${seq}`, owner, o.ctwa === false ? null : `ctwa-${seq}`, o.source ?? 'manual'])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  const last = o.lastInbound === undefined ? new Date() : o.lastInbound;
  const conv = (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END, now(), $6, 0, $7) RETURNING id`, [org, contact, o.channel ?? channelA, owner ? 'working' : 'unassigned', owner, last, phone.replace('+', '')])).rows[0].id as string;
  return { conv, contact };
}
const inH = (h: number): string => new Date(Date.now() + h * HOUR).toISOString();
const mk = async (conv: string, body: Record<string, unknown> = {}, token = T.carol): Promise<Appt> => {
  const r = await call('POST', '/appointments', token, { conversation_id: conv, starts_at: inH(3), ...body }, idem());
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<Appt>(r);
};
const get = async (id: string, token = T.alice): Promise<Appt> => {
  const r = await call('GET', `/appointments/${id}`, token);
  expect(r.status).toBe(200);
  return json<Appt>(r);
};
const count = async (sql: string): Promise<number> => (await admin.query(sql)).rows[0].n as number;
/** La tarea de recordatorios corriendo «ahora» (o en el instante que se indique). */
const runReminders = (at: Date, org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(AppointmentsService).runDue(at, TZ));
const dispatch = (at = new Date(Date.now() + 5_000), org = ORG_A) => TenantContext.run({ organizationId: org }, () => app.get(OutboundDispatcher).runDue(at));
const reminderRows = async (appt: string) => (await admin.query(`SELECT offset_minutes, status, via, reason, message_id FROM appointment_reminders WHERE appointment_id = $1 ORDER BY send_at, offset_minutes`, [appt])).rows as Array<{ offset_minutes: number; status: string; via: string | null; reason: string | null; message_id: string | null }>;

/** Sincroniza las plantillas del catálogo de ejemplo y devuelve la de recordatorio con valores para todas sus variables. */
async function reminderTemplate(): Promise<{ id: string; params: Record<string, string> }> {
  expect((await call('POST', `/channels/${channelA}/templates/sync`, T.alice)).status).toBeLessThan(300);
  const list = await json<{ items: Array<{ id: string; name: string; language: string; variables: Array<{ id: string }> }> }>(await call('GET', `/channels/${channelA}/templates`, T.alice));
  const t = list.items.find((x) => x.name === 'recordatorio_cita' && x.language === 'es')!;
  return { id: t.id, params: Object.fromEntries(t.variables.map((v) => [v.id, 'valor'])) };
}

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
  const f = fake();
  Reflect.deleteProperty(f, 'listTemplates');
  f.templates = [...FAKE_TEMPLATES];
  f.outbox.length = 0;
});

const mkType = async (body: Record<string, unknown>, token = T.alice): Promise<{ id: string; name: string }> => {
  const r = await call('POST', '/appointment-types', token, body);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<{ id: string; name: string }>(r);
};
const mkAgenda = async (body: Record<string, unknown>, token = T.alice): Promise<{ id: string; name: string }> => {
  const r = await call('POST', '/agendas', token, body);
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<{ id: string; name: string }>(r);
};
interface Typed extends Appt { type: { id: string; name: string; modality: string } | null; agenda: { id: string; name: string } | null }
interface TypedOptions extends Options { types: Array<{ id: string; name: string; duration_minutes: number; default_agenda_id: string | null; confirmation_enabled: boolean; reminder_offsets: number[] }>; agendas: Array<{ id: string; name: string }> }
const typed = async (id: string, token = T.alice): Promise<Typed> => (await get(id, token)) as Typed;
/** Como la tarea real: con el nombre de la empresa (lo lee antes de la transacción). */
const runWithOrgName = (at: Date): Promise<number> => TenantContext.run({ organizationId: ORG_A }, () => app.get(AppointmentsService).runDue(at, TZ, 50, 'Barbería Norte'));
const ownerOf = async (id: string): Promise<string | null> => (await admin.query(`SELECT owner_id FROM appointments WHERE id = $1`, [id])).rows[0].owner_id as string | null;

describe('tipo y agenda al agendar (V28, ADR-79)', () => {
  it('las opciones del formulario traen los tipos y agendas VIGENTES de la empresa (nunca los archivados ni los de otra)', async () => {
    const t = await mkType({ name: 'Consulta', duration_minutes: 40, reminder_offsets: [60] });
    const gone = await mkType({ name: 'Antigua' });
    const ag = await mkAgenda({ name: 'Sala 1' });
    const old = await mkAgenda({ name: 'Sala vieja' });
    expect((await call('POST', `/appointment-types/${gone.id}/archive`, T.alice)).status).toBeLessThan(300);
    expect((await call('POST', `/agendas/${old.id}/archive`, T.alice)).status).toBeLessThan(300);
    await mkType({ name: 'De otra empresa' }, T.bob);
    await mkAgenda({ name: 'Agenda de B' }, T.bob);
    const { conv } = await mkConv();
    const o = await json<TypedOptions>(await call('GET', `/appointments/options?conversation_id=${conv}`, T.carol));
    expect(o.types.map((x) => x.name)).toEqual(['Consulta']);
    expect(o.types[0]).toMatchObject({ id: t.id, duration_minutes: 40, reminder_offsets: [60], default_agenda_id: null });
    expect(o.agendas).toEqual([{ id: ag.id, name: 'Sala 1' }]);
  });

  it('con un tipo: el nombre del tipo es el de la cita, la duración sale del tipo, la agenda es la del tipo y sus mensajes se COPIAN a la cita', async () => {
    const ag = await mkAgenda({ name: 'Sala 1' });
    const t = await mkType({ name: 'Pago de cuota', fact_name: 'fecha de pago', duration_minutes: 20, default_agenda_id: ag.id, reminder_text: 'Hola {{primer_nombre}}, tu {{hecho}} es el {{fecha}}' });
    const { conv } = await mkConv();
    const a = await mk(conv, { type_id: t.id, kind: 'texto libre que no manda' });
    const v = await typed(a.id);
    expect(v).toMatchObject({ kind: 'Pago de cuota', type: { id: t.id, name: 'Pago de cuota', modality: 'in_person' }, agenda: { id: ag.id, name: 'Sala 1' } });
    expect(new Date(v.ends_at).getTime() - new Date(v.starts_at).getTime()).toBe(20 * MIN);
    const row = (await admin.query(`SELECT type_id, agenda_id, reminder_text, created_via FROM appointments WHERE id = $1`, [a.id])).rows[0];
    expect(row).toMatchObject({ type_id: t.id, agenda_id: ag.id, reminder_text: 'Hola {{primer_nombre}}, tu {{hecho}} es el {{fecha}}', created_via: 'manual' });
    // D17: editar el tipo después NO cambia lo ya agendado
    expect((await call('PATCH', `/appointment-types/${t.id}`, T.alice, { reminder_text: 'Texto nuevo {{fecha}}', name: 'Cuota' })).status).toBe(200);
    expect((await admin.query(`SELECT reminder_text FROM appointments WHERE id = $1`, [a.id])).rows[0].reminder_text).toBe('Hola {{primer_nombre}}, tu {{hecho}} es el {{fecha}}');
    // la duración enviada gana a la del tipo
    const b = await mk((await mkConv()).conv, { type_id: t.id, duration_minutes: 50 });
    expect(new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime()).toBe(50 * MIN);
  });

  it('sin tipo, todo sigue como antes: texto libre y sin tipo ni agenda', async () => {
    const { conv } = await mkConv();
    const a = await mk(conv, { kind: 'Corte' });
    expect(await typed(a.id)).toMatchObject({ kind: 'Corte', type: null, agenda: null });
  });

  it('un tipo o agenda archivados, inexistentes o de OTRA empresa responden igual (400 de validación) y no crean nada', async () => {
    const mine = await mkType({ name: 'Mío' });
    const dead = await mkType({ name: 'Archivado' });
    expect((await call('POST', `/appointment-types/${dead.id}/archive`, T.alice)).status).toBeLessThan(300);
    const theirs = await mkType({ name: 'Ajeno' }, T.bob);
    const theirAgenda = await mkAgenda({ name: 'Agenda ajena' }, T.bob);
    const oldAgenda = await mkAgenda({ name: 'Cerrada' });
    expect((await call('POST', `/agendas/${oldAgenda.id}/archive`, T.alice)).status).toBeLessThan(300);
    const { conv } = await mkConv();
    const attempt = async (extra: Record<string, unknown>): Promise<{ status: number; code: string; path: string | undefined }> => {
      const r = await call('POST', '/appointments', T.carol, { conversation_id: conv, starts_at: inH(3), ...extra }, idem());
      const b = await json<{ error: { code: string; details?: Array<{ path: string }> } }>(r);
      return { status: r.status, code: b.error.code, path: b.error.details?.[0]?.path };
    };
    for (const id of [dead.id, theirs.id, randomUUID()]) expect(await attempt({ type_id: id })).toEqual({ status: 400, code: 'VALIDATION_ERROR', path: 'type_id' });
    for (const id of [oldAgenda.id, theirAgenda.id, randomUUID()]) expect(await attempt({ type_id: mine.id, agenda_id: id })).toEqual({ status: 400, code: 'VALIDATION_ERROR', path: 'agenda_id' });
    expect(await count(`SELECT count(*)::int n FROM appointments`)).toBe(0);
  });

  it('el recordatorio usa el texto del tipo con los datos de HOY (nombre del asesor tras un traspaso) y sin dato se omite con su motivo', async () => {
    const t = await mkType({ name: 'Pago', fact_name: 'fecha de pago', reminder_text: 'Hola {{primer_nombre}}: tu {{hecho}} es {{fecha}} a las {{hora}}. Te atiende {{asesor}} de {{empresa}}.' });
    const { conv, contact } = await mkConv();
    const a = await mk(conv, { type_id: t.id, reminders: [60] });
    // el contacto pasa a Eva ANTES de que salga el recordatorio
    expect((await call('POST', `/conversations/${conv}/transfer`, T.alice, { to_user_id: IDS.eve })).status).toBe(200);
    expect(await ownerOf(a.id)).toBe(IDS.eve);
    await runWithOrgName(new Date(Date.now() + 2 * HOUR + 5 * MIN));
    const rem = await reminderRows(a.id);
    expect(rem).toMatchObject([{ status: 'sent', via: 'text' }]);
    const body = (await admin.query(`SELECT body FROM messages WHERE id = $1`, [rem[0]!.message_id])).rows[0].body as string;
    expect(body).toContain('tu fecha de pago es ');
    expect(body).toContain('Te atiende Eva Mora de Barbería Norte.');
    expect(body.startsWith('Hola Cliente: tu fecha de pago es ')).toBe(true);
    // un texto con un dato que el contacto no tiene: no se envía a medias
    const t2 = await mkType({ name: 'Con dato', reminder_text: 'Tu código es {{contact.codigo_inexistente}}' });
    const c2 = await mkConv();
    const b = await mk(c2.conv, { type_id: t2.id, reminders: [60] });
    await runWithOrgName(new Date(Date.now() + 2 * HOUR + 5 * MIN));
    expect(await reminderRows(b.id)).toMatchObject([{ status: 'skipped', reason: 'missing_variable' }]);
    void contact;
  });
});

describe('traspaso de citas al cambiar el responsable del contacto (V28, D15)', () => {
  it('al transferir la conversación, las citas ABIERTAS del contacto pasan al nuevo responsable, auditadas y con nota; las cerradas no se tocan', async () => {
    const { conv, contact } = await mkConv();
    const open1 = await mk(conv, { starts_at: inH(3) });
    const open2 = await mk(conv, { starts_at: inH(30) });
    const done = await mk(conv, { starts_at: inH(5) });
    const cancelled = await mk(conv, { starts_at: inH(7) });
    expect((await call('POST', `/appointments/${done.id}/complete`, T.carol)).status).toBe(200);
    expect((await call('POST', `/appointments/${cancelled.id}/cancel`, T.carol, { reason: 'No puede' })).status).toBe(200);
    const other = await mkConv({ owner: IDS.carol });
    const untouched = await mk(other.conv);

    expect((await call('POST', `/conversations/${conv}/transfer`, T.alice, { to_user_id: IDS.eve })).status).toBe(200);

    expect(await ownerOf(open1.id)).toBe(IDS.eve);
    expect(await ownerOf(open2.id)).toBe(IDS.eve);
    expect(await ownerOf(done.id)).toBe(IDS.carol);
    expect(await ownerOf(cancelled.id)).toBe(IDS.carol);
    expect(await ownerOf(untouched.id)).toBe(IDS.carol);
    // ahora Eva la ve y gestiona; Carolina ya no
    expect((await call('GET', `/appointments/${open1.id}`, T.eve)).status).toBe(200);
    expect((await call('GET', `/appointments/${open1.id}`, T.carol)).status).toBe(404);
    const audit = (await admin.query(`SELECT old_value, new_value, source FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = $1 AND field = 'owner_id'`, [open1.id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ old_value: IDS.carol, new_value: IDS.eve, source: 'manual' });
    expect(await count(`SELECT count(*)::int n FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = '${done.id}' AND field = 'owner_id'`)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM messages WHERE conversation_id = '${conv}' AND kind = 'note' AND body LIKE 'Una cita de este contacto pasó a su nuevo responsable%'`)).toBe(2);
    void contact;
  });

  it('no bloquea el traspaso si el nuevo responsable ya tiene otra cita a esa hora: lo dice en una nota', async () => {
    const { conv } = await mkConv();
    const at = inH(4);
    const mine = await mk(conv, { starts_at: at, duration_minutes: 30 });
    const evesConv = await mkConv({ owner: IDS.eve });
    await mk(evesConv.conv, { starts_at: at, duration_minutes: 30 }, T.eve);
    expect((await call('POST', `/conversations/${conv}/transfer`, T.alice, { to_user_id: IDS.eve })).status).toBe(200);
    expect(await ownerOf(mine.id)).toBe(IDS.eve);
    expect(await count(`SELECT count(*)::int n FROM messages WHERE conversation_id = '${conv}' AND kind = 'note' AND body LIKE '%ya tenía otra cita a esa hora%'`)).toBe(1);
  });

  it('A↔B: cambiar al responsable de un contacto de A nunca toca citas de B', async () => {
    const a = await mkConv();
    await mk(a.conv);
    const bContact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id, source) VALUES (gen_random_uuid(), $1, 'Cliente de B', $2, 'manual') RETURNING id`, [ORG_B, IDS.bob])).rows[0].id as string;
    await admin.query(`INSERT INTO appointments(id, organization_id, contact_id, owner_id, starts_at, kind, idempotency_key, created_by) VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '3 hours', 'Cita', 'b-key-00000001', $3)`, [ORG_B, bContact, IDS.bob]);
    expect((await call('POST', `/conversations/${a.conv}/transfer`, T.alice, { to_user_id: IDS.eve })).status).toBe(200);
    expect(await count(`SELECT count(*)::int n FROM appointments WHERE organization_id = '${ORG_B}' AND owner_id = '${IDS.bob}'`)).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM audit_logs WHERE organization_id = '${ORG_B}' AND entity_type = 'appointment'`)).toBe(0);
  });
});
