// v11 Pista G · 67b — Citas ↔ Google Calendar (ADR-67). Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   POST /v1/calendar/sync/retry
//   POST /v1/appointments/:id/video/retry
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { MAIL_PROVIDER, MemoryMailProvider } from '../../src/mail';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AppointmentsModule, AppointmentsService, whenParts } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { CalendarError, CalendarModule, CalendarSyncService, eventIdOf, FakeCalendarProvider, SYNC_BACKOFF_MS } from '../../src/modules/calendar';
import { ChannelsModule, FAKE_WHATSAPP_TOKEN } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { NotificationsModule } from '../../src/modules/notifications';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';
import { RealtimeService } from '../../src/modules/realtime';

const gcal = new FakeCalendarProvider();

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, OpportunitiesModule, AttributionModule.register(), TemplatesModule, InboxModule, AppointmentsModule, NotificationsModule, CalendarModule.register({ provider: gcal }), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  root: 'd0000000-0000-4000-8000-0000000000d0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, dueña de las conversaciones
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const FRONT = 'https://app.ejemplo.test';
const HOUR = 3_600_000;
const TZ = 'America/Guayaquil';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const mailbox = (): MemoryMailProvider => app.get<MemoryMailProvider>(MAIL_PROVIDER);
let seq = 0;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE notifications, appointment_calendar_events, calendar_connections, provider_credentials, provider_selection, platform_audit, appointment_reminders, appointments, message_templates, meta_events, response_timers, messages, conversation_participants, conversations, stage_history, opportunities, pipeline_stages, pipelines, contact_tags, tags, contact_phones, contacts, queue_products, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,$4)`, [id, kind, name, TZ]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', 'Raíz']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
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
const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });

interface Link { id: string; appointment_id: string; event_id: string | null; etag: string | null; calendar_id: string | null; sync_state: string; seq: number; attempts: number; next_attempt_at: Date; last_error: string | null; processing_started_at: Date | null }
const links = async (org = ORG_A): Promise<Link[]> => (await admin.query(`SELECT * FROM appointment_calendar_events WHERE organization_id = $1 ORDER BY created_at, id`, [org])).rows as Link[];
const runSync = (at = new Date(), org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(CalendarSyncService).runDue(at));
const kinds = (k: string) => gcal.calls.filter((c) => c.kind === k);
const inH = (h: number): string => new Date(Date.now() + h * HOUR).toISOString();

/** Una conversación de A con su contacto, asignada a la asesora. */
async function mkConv(org = ORG_A, owner: string = IDS.carol): Promise<{ conv: string; contact: string }> {
  seq += 1;
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id, source) VALUES (gen_random_uuid(), $1, $2, $3, 'manual') RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  const channel = (await admin.query(`SELECT id FROM channel_accounts WHERE organization_id = $1 LIMIT 1`, [org])).rows[0].id as string;
  const conv = (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now(), 0, $5) RETURNING id`, [org, contact, channel, owner, phone])).rows[0].id as string;
  return { conv, contact };
}
const mk = async (conv: string, body: Record<string, unknown> = {}, token = T.carol): Promise<{ id: string }> => {
  const r = await call('POST', '/appointments', token, { conversation_id: conv, starts_at: inH(3), kind: 'Corte', ...body }, idem());
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(201);
  return json<{ id: string }>(r);
};

async function configurePlatform(): Promise<void> {
  expect((await call('PUT', '/platform/providers/calendar/google/credentials', T.root, { values: { client_id: 'cliente-de-prueba.example.test', client_secret: 'secreto-de-cliente-de-prueba-0001' } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/calendar/active', T.root, { provider: 'google' })).status).toBe(200);
}
/** La empresa conecta su calendario (modo propio) por el mismo camino que la persona. */
async function connect(token: string): Promise<void> {
  const r = await call('POST', '/calendar/connection/start', token, { mode: 'own' });
  const state = new URL((await json<{ url: string }>(r)).url).searchParams.get('state')!;
  const back = await fetch(`${base}/integrations/google-calendar/callback?${new URLSearchParams({ code: 'good', state }).toString()}`, { redirect: 'manual' });
  expect(back.headers.get('location')).toBe(`${FRONT}/settings/calendar?calendar=connected`);
}

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: FRONT, MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY, WHATSAPP_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  for (const [tok] of [[T.alice], [T.bob]] as const) {
    const ch = await call('POST', '/channels', tok, { name: 'Ventas', waba_id: '1234567890123', phone_number_id: tok === T.alice ? '1090123456789' : '1090123456790', access_token: FAKE_WHATSAPP_TOKEN });
    expect(ch.status).toBe(201);
  }
  mailbox().calendarReconnectOutbox.length = 0;
  mailbox().failNext = false;
  gcal.calls.length = 0;
  gcal.events.clear();
  gcal.grantedScopes = null;
  gcal.withoutRefreshToken = false;
  gcal.liveRefreshTokens.clear();
  gcal.calendars = [{ id: 'primary-cal', name: 'ana@example.com', primary: true, writable: true }];
  await configurePlatform();
});

describe('Citas → Google Calendar · crear, mover, cancelar, completar', () => {
  it('una cita nueva crea su evento con un id determinista, título «tipo · contacto · asesor», horas en la zona de la empresa y enlace; sin teléfono ni invitados', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { starts_at: inH(5), duration_minutes: 45 });
    expect((await links())[0]).toMatchObject({ appointment_id: a.id, sync_state: 'pending', event_id: null, attempts: 0 });
    expect(await runSync()).toBe(1);
    const create = kinds('createEvent')[0]!;
    expect(create.kind === 'createEvent' && create.event).toMatchObject({ id: eventIdOf(a.id), summary: expect.stringMatching(/^Corte · Cliente \d+ · Carolina Vera$/), timeZone: TZ });
    if (create.kind !== 'createEvent') throw new Error('x');
    expect(create.event.endsAt.getTime() - create.event.startsAt.getTime()).toBe(45 * 60_000);
    expect(create.event.description).toContain(`${FRONT}/inbox/${conv}`);
    expect(JSON.stringify(create.event)).not.toMatch(/\+593|@|98700/); // ni teléfono ni correos
    expect(eventIdOf(a.id)).toMatch(/^[0-9a-f]{32}$/); // válido para Google (a-v y 0-9)
    const l = (await links())[0]!;
    expect(l).toMatchObject({ sync_state: 'synced', event_id: eventIdOf(a.id), calendar_id: expect.stringContaining('created-cal'), attempts: 0, last_error: null });
    expect(gcal.events.size).toBe(1);
    expect(await runSync()).toBe(0); // nada más que hacer
  });

  it('reprogramar o cambiar el tipo actualiza el MISMO evento; cancelar lo borra; completar lo deja como historia', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    await runSync();
    const id = eventIdOf(a.id);
    const when = inH(10);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: when, kind: 'Tinte' })).status).toBe(200);
    expect((await links())[0]).toMatchObject({ sync_state: 'pending', seq: 2 });
    await runSync();
    const upd = kinds('updateEvent')[0]!;
    expect(upd.kind === 'updateEvent' && upd.eventId).toBe(id);
    if (upd.kind !== 'updateEvent') throw new Error('x');
    expect(upd.event.summary).toMatch(/^Tinte · /);
    expect(upd.event.startsAt.toISOString()).toBe(when);
    expect(kinds('createEvent')).toHaveLength(1);
    expect(gcal.events.size).toBe(1);

    expect((await call('POST', `/appointments/${a.id}/cancel`, T.carol, { reason: 'El cliente no puede' })).status).toBe(200);
    await runSync();
    expect(kinds('deleteEvent')).toHaveLength(1);
    expect(gcal.events.size).toBe(0);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', event_id: null });

    const b = await mk(conv);
    await runSync();
    expect(gcal.events.size).toBe(1);
    expect((await call('POST', `/appointments/${b.id}/complete`, T.carol)).status).toBe(200);
    gcal.calls.length = 0;
    await runSync();
    expect(gcal.calls.filter((c) => c.kind === 'createEvent' || c.kind === 'updateEvent' || c.kind === 'deleteEvent')).toHaveLength(0); // completar no toca los eventos de Google
    expect(gcal.events.size).toBe(1);
  });

  it('sin calendario conectado una cita no deja rastro de sincronización; las anteriores a conectar tampoco se envían', async () => {
    const { conv } = await mkConv();
    await mk(conv);
    expect(await links()).toHaveLength(0);
    await connect(T.alice);
    expect(await runSync()).toBe(0);
    expect(gcal.events.size).toBe(0);
    const b = await mk(conv, { starts_at: inH(5) }); // a otra hora: la asesora no puede tener dos citas a la vez
    await runSync();
    expect(gcal.events.size).toBe(1);
    expect((await links())[0]!.appointment_id).toBe(b.id);
  });

  it('desconectado, los cambios dejan de anotarse y lo pendiente no sale', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    expect((await call('POST', '/calendar/connection/disconnect', T.alice)).status).toBe(200);
    expect(await runSync()).toBe(0);
    expect(gcal.events.size).toBe(0);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { kind: 'Otro' })).status).toBe(200);
    expect((await links())[0]).toMatchObject({ sync_state: 'pending', seq: 1 }); // no se volvió a anotar
  });
});

describe('Citas → Google Calendar · robustez', () => {
  it('si el evento ya existe en Google (una pasada murió antes de anotarlo) se actualiza en vez de duplicarse', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    // la pasada anterior creó el evento en Google pero no alcanzó a anotarlo
    const calendar = (await admin.query(`SELECT calendar_id FROM calendar_connections WHERE organization_id = $1`, [ORG_A])).rows[0].calendar_id as string;
    await gcal.createEvent({ accessToken: 'x', calendarId: calendar, event: { id: eventIdOf(a.id), summary: 'viejo', description: '', startsAt: new Date(), endsAt: new Date(), timeZone: TZ } });
    expect(gcal.events.size).toBe(1);
    await runSync();
    expect(gcal.events.size).toBe(1);
    expect(gcal.events.get(`${calendar}/${eventIdOf(a.id)}`)!.summary).toMatch(/^Corte · /);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', event_id: eventIdOf(a.id) });
  });

  it('un fallo pasajero de Google reintenta con espera creciente y se recupera; el contador vuelve a cero', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    gcal.failNext(new CalendarError('Google no respondió', true), 'createEvent');
    const t0 = new Date();
    expect(await runSync(t0)).toBe(0);
    const l1 = (await links())[0]!;
    expect(l1).toMatchObject({ sync_state: 'pending', attempts: 1, last_error: 'Google no respondió' });
    expect(l1.next_attempt_at.getTime()).toBeGreaterThanOrEqual(t0.getTime() + SYNC_BACKOFF_MS[0] - 1000);
    expect(await runSync(new Date(t0.getTime() + 5_000))).toBe(0); // todavía no le toca
    expect(await runSync(new Date(t0.getTime() + SYNC_BACKOFF_MS[0] + 1_000))).toBe(1);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', attempts: 0, last_error: null });
  });

  it('un rechazo definitivo deja la cita en «failed» con el motivo, se ve en el estado y «reintentar» la vuelve a poner en cola', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    gcal.failNext(new CalendarError('La API de Google Calendar no está habilitada en el proyecto de Google Cloud', false, false, 'api_disabled'), 'createEvent');
    await runSync();
    expect((await links())[0]).toMatchObject({ sync_state: 'failed', attempts: 1, last_error: expect.stringContaining('no está habilitada') });
    const view = await json<{ sync: { pending: number; failed: number; synced: number } }>(await call('GET', '/calendar/connection', T.alice));
    expect(view.sync).toMatchObject({ pending: 0, failed: 1, synced: 0 });
    expect(await runSync()).toBe(0); // no se reintenta sola
    const r = await call('POST', '/calendar/sync/retry', T.alice);
    expect(r.status).toBe(200);
    expect(await json<{ requeued: number }>(r)).toEqual({ requeued: 1 });
    expect(await runSync()).toBe(1);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', attempts: 0 });
    expect(await json<{ requeued: number }>(await call('POST', '/calendar/sync/retry', T.alice))).toEqual({ requeued: 0 });
  });

  it('tras agotar los intentos pasajeros queda «failed»', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    let at = new Date();
    for (let i = 0; i < 8; i += 1) {
      gcal.failNext(new CalendarError('Google no respondió', true), 'createEvent');
      await runSync(at);
      at = new Date(at.getTime() + 2 * HOUR);
    }
    expect((await links())[0]).toMatchObject({ sync_state: 'failed', attempts: 8 });
  });

  it('si Google rechaza el permiso: la conexión pasa a «requiere reconectar» SIN gastar intentos y, al reconectar, lo pendiente sale solo', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    gcal.liveRefreshTokens.clear(); // la persona revocó el acceso en su cuenta de Google
    expect(await runSync()).toBe(0);
    const view = await json<{ status: string; sync: { pending: number } }>(await call('GET', '/calendar/connection', T.alice));
    expect(view).toMatchObject({ status: 'needs_reconnect', sync: { pending: 1 } });
    expect((await links())[0]).toMatchObject({ sync_state: 'pending', attempts: 0 });
    expect(await runSync()).toBe(0); // ya no insiste hasta que reconecten
    expect(kinds('createEvent')).toHaveLength(0);
    await connect(T.alice);
    expect(await runSync()).toBe(1);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', event_id: eventIdOf(a.id) });
  });

  it('un evento que la persona borró en Google se respeta: queda «gone», se audita y no se vuelve a crear aunque se mueva la cita', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    await runSync();
    gcal.events.clear(); // la persona lo borró en Google
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: inH(20) })).status).toBe(200);
    await runSync();
    expect((await links())[0]).toMatchObject({ sync_state: 'gone', last_error: expect.stringContaining('se borró en Google') });
    expect((await admin.query(`SELECT count(*)::int n FROM audit_logs WHERE entity_type = 'calendar_event' AND new_value = '"gone"'`)).rows[0].n).toBe(1);
    gcal.calls.length = 0;
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: inH(30) })).status).toBe(200);
    expect((await links())[0]!.sync_state).toBe('gone'); // sigue «gone»: marcarla de nuevo no la revive
    await runSync();
    expect(gcal.calls.filter((c) => c.kind === 'createEvent' || c.kind === 'updateEvent' || c.kind === 'deleteEvent')).toHaveLength(0);
    expect(gcal.events.size).toBe(0);
  });

  it('si la cita cambia mientras se habla con Google, lo enviado queda viejo y se vuelve a reconciliar (no se da por sincronizado)', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    const original = gcal.createEvent.bind(gcal);
    let once = true;
    gcal.createEvent = async (i) => {
      if (once) {
        once = false;
        expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { kind: 'Nuevo tipo' })).status).toBe(200); // cambia justo ahora
      }
      return original(i);
    };
    try {
      await runSync();
      expect((await links())[0]).toMatchObject({ sync_state: 'pending', event_id: eventIdOf(a.id) }); // el evento existe pero lo enviado ya está viejo
      await runSync();
      const l = (await links())[0]!;
      expect(l.sync_state).toBe('synced');
      expect(gcal.events.get(`${l.calendar_id}/${l.event_id}`)!.summary).toMatch(/^Nuevo tipo · /);
    } finally {
      gcal.createEvent = original;
    }
  });

  it('una tarea que murió a medias (arrendamiento vencido) se retoma; una reciente no se pisa', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    await admin.query(`UPDATE appointment_calendar_events SET processing_started_at = now() WHERE organization_id = $1`, [ORG_A]);
    expect(await runSync()).toBe(0);
    await admin.query(`UPDATE appointment_calendar_events SET processing_started_at = now() - interval '10 minutes' WHERE organization_id = $1`, [ORG_A]);
    expect(await runSync()).toBe(1);
  });
});

describe('Citas → Google Calendar · permisos y aislamiento A↔B', () => {
  it('«reintentar» exige sesión y ser quien administra integraciones', async () => {
    expect((await call('POST', '/calendar/sync/retry')).status).toBe(401);
    expect((await call('POST', '/calendar/sync/retry', T.carol)).status).toBe(403);
    expect((await call('POST', '/calendar/sync/retry', T.alice)).status).toBe(200);
  });

  it('cada empresa sincroniza y ve solo lo suyo: la pasada de B no toca lo de A y «reintentar» de B no reencola lo de A', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    gcal.failNext(new CalendarError('rechazada', false), 'createEvent');
    await runSync();
    expect((await links())[0]!.sync_state).toBe('failed');
    expect(await runSync(new Date(), ORG_B)).toBe(0); // B no tiene calendario ni citas
    expect(await json<{ requeued: number }>(await call('POST', '/calendar/sync/retry', T.bob))).toEqual({ requeued: 0 });
    expect((await links())[0]!.sync_state).toBe('failed'); // A no se enteró
    const viewB = await json<{ configured: boolean; sync: { pending: number; failed: number; synced: number } }>(await call('GET', '/calendar/connection', T.bob));
    expect(viewB).toMatchObject({ configured: false, sync: { pending: 0, failed: 0, synced: 0 } });
    expect(await links(ORG_B)).toHaveLength(0);
    // el vínculo de A no se puede apuntar a una cita de B (clave foránea compuesta)
    const other = await mkConv(ORG_B, IDS.bob);
    await mk(other.conv, {}, T.bob).catch(() => undefined);
    await expect(admin.query(`INSERT INTO appointment_calendar_events(id, organization_id, appointment_id) SELECT gen_random_uuid(), $1, id FROM appointments WHERE organization_id = $2 LIMIT 1`, [ORG_A, ORG_B])).rejects.toThrow(/appointment_calendar_events_appointment_fk|violates/);
  });

  it('la base rechaza un estado inválido', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    await expect(admin.query(`UPDATE appointment_calendar_events SET sync_state = 'inventado' WHERE organization_id = $1`, [ORG_A])).rejects.toThrow(/appointment_calendar_events_state_valid/);
  });
});

interface ApptView { id: string; calendar: { enabled: boolean; state: string | null } }
const getAppt = async (id: string, token = T.alice): Promise<ApptView> => json<ApptView>(await call('GET', `/appointments/${id}`, token));
interface Options { calendar: { state: string } }
const optionsOf = async (conv: string, token = T.carol): Promise<Options> => json<Options>(await call('GET', `/appointments/options?conversation_id=${conv}`, token));
interface Notice { id: string; type: string; read_at: string | null; conversation: unknown; task: unknown; actor: unknown }
const notices = async (token: string): Promise<{ items: Notice[]; unread: number }> => json<{ items: Notice[]; unread: number }>(await call('GET', '/notifications', token));

describe('Citas → Google Calendar · interruptor por cita (67c)', () => {
  it('el formulario sabe si hay calendario: ninguno, conectado, o que requiere reconectar', async () => {
    const { conv } = await mkConv();
    expect((await optionsOf(conv)).calendar.state).toBe('none');
    await connect(T.alice);
    expect((await optionsOf(conv)).calendar.state).toBe('connected');
    gcal.liveRefreshTokens.clear();
    await mk(conv);
    await runSync();
    expect((await optionsOf(conv)).calendar.state).toBe('needs_reconnect');
  });

  it('apagado al agendar: la cita no se envía y no deja ni vínculo; la vista dice «apagado»', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { calendar_event: false });
    expect(await links()).toHaveLength(0);
    expect(await runSync()).toBe(0);
    expect(gcal.calls.filter((c) => c.kind === 'createEvent')).toHaveLength(0);
    expect((await getAppt(a.id)).calendar).toEqual({ enabled: false, state: 'off' });
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { kind: 'Otro tipo' })).status).toBe(200);
    expect(await links()).toHaveLength(0); // cambiarla tampoco la envía
  });

  it('encendido por omisión: la vista pasa de «en espera» a «sincronizada»', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    expect((await getAppt(a.id)).calendar).toEqual({ enabled: true, state: 'pending' });
    await runSync();
    expect((await getAppt(a.id)).calendar).toEqual({ enabled: true, state: 'synced' });
  });

  it('apagarlo después borra el evento de Google; volver a encenderlo crea uno nuevo con OTRO id (Google no reutiliza el de un evento borrado)', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    await runSync();
    expect(gcal.events.size).toBe(1);
    const first = [...gcal.events.values()][0]!.id;
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { calendar_event: false })).status).toBe(200);
    expect((await getAppt(a.id)).calendar).toEqual({ enabled: false, state: 'off' });
    await runSync();
    expect(gcal.events.size).toBe(0);
    expect((await links())[0]).toMatchObject({ sync_state: 'synced', event_id: null });
    expect((await admin.query(`SELECT generation FROM appointment_calendar_events WHERE organization_id = $1`, [ORG_A])).rows[0].generation).toBe(1);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { calendar_event: true })).status).toBe(200);
    await runSync();
    expect(gcal.events.size).toBe(1);
    const again = [...gcal.events.values()][0]!.id;
    expect(again).toBe(eventIdOf(a.id, 1));
    expect(again).not.toBe(first);
    expect(again).toMatch(/^[0-9a-v]{5,1024}$/); // alfabeto que Google admite
    expect((await getAppt(a.id)).calendar).toEqual({ enabled: true, state: 'synced' });
  });

  it('apagar el interruptor de una cita que nunca se envió no habla con Google', async () => {
    const { conv } = await mkConv();
    const a = await mk(conv); // creada ANTES de conectar el calendario: sin vínculo
    await connect(T.alice);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { calendar_event: false })).status).toBe(200);
    expect(await links()).toHaveLength(0);
    expect(await runSync()).toBe(0);
    expect(gcal.calls.filter((c) => c.kind === 'deleteEvent' || c.kind === 'createEvent')).toHaveLength(0);
  });

  it('el campo se valida: debe ser verdadero o falso', async () => {
    const { conv } = await mkConv();
    expect((await call('POST', '/appointments', T.carol, { conversation_id: conv, starts_at: inH(3), calendar_event: 'no' }, idem())).status).toBe(400);
  });
});

describe('Citas → Google Calendar · aviso al administrador cuando requiere reconectar (67c)', () => {
  it('avisa en la campana SOLO a quienes administran integraciones, una sola vez aunque siga roto, y al reconectar el aviso se da por leído', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    gcal.liveRefreshTokens.clear(); // la persona revocó el acceso en su cuenta de Google
    const spy = vi.spyOn(app.get(RealtimeService, { strict: false }), 'notify');
    await runSync();
    // V27: el aviso también sale en vivo, una vez
    expect(spy.mock.calls).toEqual([[ORG_A, [expect.objectContaining({ userId: IDS.alice, type: 'calendar_reconnect' })]]]);
    spy.mockRestore();
    const alice = await notices(T.alice);
    expect(alice.items).toHaveLength(1);
    expect(alice.items[0]).toMatchObject({ type: 'calendar_reconnect', read_at: null, conversation: null, task: null, actor: null });
    expect(alice.unread).toBe(1);
    expect((await notices(T.carol)).items).toHaveLength(0); // la asesora no administra integraciones
    expect((await notices(T.bob)).items).toHaveLength(0); // ni otra empresa
    await runSync();
    await runSync();
    expect((await notices(T.alice)).items).toHaveLength(1); // no se acumulan
    await connect(T.alice);
    const after = await notices(T.alice);
    expect(after.unread).toBe(0);
    expect(after.items[0]!.read_at).not.toBeNull();
  });

  it('una nueva caída, ya leída la anterior, vuelve a avisar', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    gcal.liveRefreshTokens.clear();
    await runSync();
    const first = (await notices(T.alice)).items[0]!;
    expect((await call('POST', `/notifications/${first.id}/read`, T.alice)).status).toBe(200);
    await connect(T.alice);
    await mk(conv, { starts_at: inH(5) });
    gcal.liveRefreshTokens.clear();
    await runSync();
    const list = await notices(T.alice);
    expect(list.items.filter((n) => n.type === 'calendar_reconnect')).toHaveLength(2);
    expect(list.unread).toBe(1);
  });

  it('manda además un correo SOLO a quienes administran integraciones, una vez por caída, con el nombre de la empresa y el enlace a reconectar; la asesora y la otra empresa no reciben nada', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    expect(mailbox().calendarReconnectOutbox).toEqual([]); // conectado y sincronizando: nada que avisar
    gcal.liveRefreshTokens.clear();
    await runSync();
    expect(mailbox().calendarReconnectOutbox).toEqual([{ to: 'alice@a.test', organizationName: 'Barbería Norte', reconnectUrl: `${FRONT}/settings/calendar` }]);
    await runSync();
    await runSync();
    expect(mailbox().calendarReconnectOutbox).toHaveLength(1); // seguir roto no reenvía
    // reconectar y que se caiga otra vez: nueva caída, nuevo aviso
    await connect(T.alice);
    expect(mailbox().calendarReconnectOutbox).toHaveLength(1); // reconectar no manda nada
    await mk(conv, { starts_at: inH(5) });
    gcal.liveRefreshTokens.clear();
    await runSync();
    expect(mailbox().calendarReconnectOutbox).toHaveLength(2);
    expect(mailbox().calendarReconnectOutbox.every((m) => m.to === 'alice@a.test')).toBe(true);
  });

  it('si el correo falla, la campana, el estado y la sincronización siguen igual; la siguiente caída sí avisa', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    await mk(conv);
    mailbox().failNext = true; // el proveedor de correo rechaza el primer envío
    gcal.liveRefreshTokens.clear();
    await runSync();
    expect(mailbox().calendarReconnectOutbox).toEqual([]);
    expect((await notices(T.alice)).items).toHaveLength(1); // la campana sí avisó
    expect((await call('GET', '/calendar/connection', T.alice).then((r) => json<{ status: string }>(r))).status).toBe('needs_reconnect');
    await connect(T.alice);
    await mk(conv, { starts_at: inH(5) });
    gcal.liveRefreshTokens.clear();
    await runSync();
    expect(mailbox().calendarReconnectOutbox).toHaveLength(1);
  });

  it('la base rechaza un aviso de calendario con referencias a otra cosa', async () => {
    await connect(T.alice);
    await expect(admin.query(`INSERT INTO notifications(id, organization_id, user_id, type, actor_id) VALUES (gen_random_uuid(), $1, $2, 'calendar_reconnect', $2)`, [ORG_A, IDS.alice])).rejects.toThrow(/notifications_calendar_shape/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// V28 · Parte 0 — Videollamada con Google Meet (ADR-67, enmienda). Rutas cubiertas:
//   POST /v1/appointments/:id/video/retry
describe('Videollamada con Google Meet (V28 · Parte 0)', () => {
  interface Appt { id: string; video: { enabled: boolean; state: string; url: string | null; error: string | null }; confirmation: { state: string; reason: string | null } | null }
  const MEET = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
  const view = async (id: string, token = T.carol): Promise<Appt> => json<Appt>(await call('GET', `/appointments/${id}`, token));
  const row = async (id: string) => (await admin.query(`SELECT video_call, calendar_sync, confirmation_state, confirmation_reason, confirmation_message_id, starts_at FROM appointments WHERE id = $1`, [id])).rows[0] as { video_call: boolean; calendar_sync: boolean; confirmation_state: string | null; confirmation_reason: string | null; confirmation_message_id: string | null; starts_at: Date };
  const meetingRow = async (id: string) => (await admin.query(`SELECT meeting_state, meeting_url, meeting_error, sync_state, attempts FROM appointment_calendar_events WHERE appointment_id = $1`, [id])).rows[0] as { meeting_state: string; meeting_url: string | null; meeting_error: string | null; sync_state: string; attempts: number };
  const confirmAt = (at = new Date(), org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(AppointmentsService).runConfirmations(at, TZ, 'Barbería Norte'));
  const remindersAt = (at: Date, org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(AppointmentsService).runDue(at, TZ));
  const autos = async (conv: string) => (await admin.query(`SELECT body, status FROM messages WHERE conversation_id = $1 AND sender_type = 'automation' AND kind = 'text' ORDER BY sent_at, id`, [conv])).rows as Array<{ body: string; status: string }>;
  const notesOf = async (conv: string): Promise<string[]> => (await admin.query(`SELECT body FROM messages WHERE conversation_id = $1 AND kind = 'note' ORDER BY sent_at, id`, [conv])).rows.map((r: { body: string }) => r.body);
  const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
  beforeEach(() => {
    gcal.meet = 'ready';
    gcal.slowPolls = 2;
  });

  it('sin el calendario conectado no se puede pedir videollamada (409), la cita no se crea y el formulario lo sabe', async () => {
    const { conv } = await mkConv();
    const r = await call('POST', '/appointments', T.carol, { conversation_id: conv, starts_at: inH(3), video_call: true }, idem());
    expect(r.status).toBe(409);
    expect(await code(r)).toBe('VIDEO_CALL_UNAVAILABLE');
    expect((await admin.query(`SELECT count(*)::int AS n FROM appointments`)).rows[0].n).toBe(0);
    expect((await json<{ video: { available: boolean } }>(await call('GET', `/appointments/options?conversation_id=${conv}`, T.carol))).video.available).toBe(false);
  });

  it('con el calendario conectado pide la reunión al crear el evento, guarda el enlace validado y la vista pasa de «preparando» a «lista»; el enlace no queda en la auditoría', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    expect((await json<{ video: { available: boolean }; confirmation: { default_text_video: string } }>(await call('GET', `/appointments/options?conversation_id=${conv}`, T.carol))).video.available).toBe(true);
    const a = await mk(conv, { video_call: true });
    expect((await view(a.id)).video).toEqual({ enabled: true, state: 'pending', url: null, error: null });
    expect(await row(a.id)).toMatchObject({ video_call: true, calendar_sync: true });
    expect(await runSync()).toBe(1);
    const create = kinds('createEvent')[0]!;
    if (create.kind !== 'createEvent') throw new Error('x');
    expect(create.event.meeting?.requestId).toMatch(/^[0-9a-f]{32}m\d+$/);
    const m = await meetingRow(a.id);
    expect(m).toMatchObject({ meeting_state: 'ready', sync_state: 'synced', meeting_error: null });
    expect(m.meeting_url).toMatch(MEET);
    expect((await view(a.id)).video).toEqual({ enabled: true, state: 'ready', url: m.meeting_url, error: null });
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_logs WHERE new_value::text LIKE '%meet.google.com%' OR old_value::text LIKE '%meet.google.com%'`)).rows[0].n).toBe(0);
  });

  it('exige el evento en Google, no se puede quitar después y el campo se valida', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    expect((await call('POST', '/appointments', T.carol, { conversation_id: conv, starts_at: inH(3), video_call: true, calendar_event: false }, idem())).status).toBe(400);
    const a = await mk(conv, { video_call: true });
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { video_call: false })).status).toBe(400);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { calendar_event: false })).status).toBe(400);
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { video_call: 'sí' })).status).toBe(400);
    expect(await row(a.id)).toMatchObject({ video_call: true, calendar_sync: true });
  });

  it('si Google tarda, sigue «preparando», se consulta sin volver a pedir la reunión y queda lista', async () => {
    gcal.meet = 'slow';
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    expect(await meetingRow(a.id)).toMatchObject({ meeting_state: 'pending', sync_state: 'pending', attempts: 1 });
    expect((await view(a.id)).video.state).toBe('pending');
    await runSync(new Date(Date.now() + 6_000));
    expect(await meetingRow(a.id)).toMatchObject({ meeting_state: 'pending', attempts: 2 });
    await runSync(new Date(Date.now() + 12_000));
    const m = await meetingRow(a.id);
    expect(m).toMatchObject({ meeting_state: 'ready', sync_state: 'synced', attempts: 0 });
    expect(m.meeting_url).toMatch(MEET);
    expect(kinds('createEvent')).toHaveLength(1);
    for (const c of kinds('updateEvent')) if (c.kind === 'updateEvent') expect(c.event.meeting).toBeUndefined(); // las consultas no vuelven a pedir la reunión
  });

  it('si Google nunca la entrega, tras un minuto de consultas queda «failed» con el motivo', async () => {
    gcal.meet = 'slow';
    gcal.slowPolls = 1000;
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    for (let i = 0; i < 12; i++) await runSync(new Date(Date.now() + i * 6_000));
    expect(await meetingRow(a.id)).toMatchObject({ meeting_state: 'failed', meeting_error: 'Google no entregó el enlace a tiempo', sync_state: 'synced' });
    expect((await view(a.id)).video).toMatchObject({ state: 'failed', error: 'Google no entregó el enlace a tiempo' });
  });

  it('si Google no la crea queda «failed»; «reintentar» la vuelve a pedir; no hay nada que reintentar si ya está lista ni en una cita sin videollamada; otra empresa no la ve (404)', async () => {
    gcal.meet = 'fail';
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    expect(await meetingRow(a.id)).toMatchObject({ meeting_state: 'failed', sync_state: 'synced', meeting_url: null });
    expect((await view(a.id)).video).toMatchObject({ enabled: true, state: 'failed', error: expect.stringContaining('Meet') });

    gcal.meet = 'ready';
    expect((await call('POST', `/appointments/${a.id}/video/retry`, T.bob)).status).toBe(404);
    expect((await call('POST', `/appointments/${a.id}/video/retry`, T.carol)).status).toBe(200);
    await runSync();
    expect((await meetingRow(a.id)).meeting_state).toBe('ready');
    expect(kinds('updateEvent').some((c) => c.kind === 'updateEvent' && c.event.meeting !== undefined)).toBe(true);
    expect(kinds('createEvent')).toHaveLength(1);

    const again = await call('POST', `/appointments/${a.id}/video/retry`, T.carol);
    expect(again.status).toBe(409);
    expect(await code(again)).toBe('VIDEO_RETRY_NOT_NEEDED');
    const plain = await mk(conv, { starts_at: inH(5) });
    const none = await call('POST', `/appointments/${plain.id}/video/retry`, T.carol);
    expect(none.status).toBe(409);
    expect(await code(none)).toBe('VIDEO_CALL_NOT_ENABLED');
  });

  it('reprogramar conserva la reunión y el enlace: el parche no vuelve a pedirla', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    const before = (await meetingRow(a.id)).meeting_url;
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { starts_at: inH(10) })).status).toBe(200);
    await runSync();
    const upd = kinds('updateEvent')[0]!;
    if (upd.kind !== 'updateEvent') throw new Error('x');
    expect(upd.event.meeting).toBeUndefined();
    expect((await meetingRow(a.id)).meeting_url).toBe(before);
    expect((await view(a.id)).video.url).toBe(before);
  });

  it('se puede AÑADIR la videollamada a una cita que ya está en Google', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv);
    await runSync();
    expect((await view(a.id)).video).toEqual({ enabled: false, state: 'none', url: null, error: null });
    expect((await call('PATCH', `/appointments/${a.id}`, T.carol, { video_call: true })).status).toBe(200);
    await runSync();
    const upd = kinds('updateEvent')[0]!;
    expect(upd.kind === 'updateEvent' && upd.event.meeting).toBeDefined();
    expect((await meetingRow(a.id)).meeting_state).toBe('ready');
    expect((await view(a.id)).video.state).toBe('ready');
  });

  it('cancelar la cita borra el evento y la reunión: el enlace deja de mostrarse', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    expect((await call('POST', `/appointments/${a.id}/cancel`, T.carol, { reason: 'No puede' })).status).toBe(200);
    await runSync();
    expect(await meetingRow(a.id)).toMatchObject({ meeting_state: 'none', meeting_url: null });
    expect((await view(a.id)).video).toEqual({ enabled: true, state: 'none', url: null, error: null });
    expect(gcal.events.size).toBe(0);
  });

  it('la base rechaza un enlace que no es de Meta y un estado «lista» sin enlace', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    await expect(admin.query(`UPDATE appointment_calendar_events SET meeting_url = 'https://evil.example/abc-defg-hij' WHERE appointment_id = $1`, [a.id])).rejects.toThrow(/meeting_valid/);
    await expect(admin.query(`UPDATE appointment_calendar_events SET meeting_url = NULL WHERE appointment_id = $1`, [a.id])).rejects.toThrow(/meeting_valid/);
    await expect(admin.query(`UPDATE appointments SET confirmation_text = 'x' WHERE id = $1`, [a.id])).rejects.toThrow(/confirmation_shape/);
  });

  it('A↔B: otra empresa sin calendario no puede pedirla y no ve la reunión de A', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true });
    await runSync();
    const b = await mkConv(ORG_B, IDS.bob);
    const r = await call('POST', '/appointments', T.bob, { conversation_id: b.conv, starts_at: inH(3), video_call: true }, idem());
    expect(r.status).toBe(409);
    expect((await call('GET', `/appointments/${a.id}`, T.bob)).status).toBe(404);
  });

  // ── confirmación al cliente ────────────────────────────────────────────────
  it('la confirmación sin videollamada resuelve las variables y sale como mensaje automático en cola; no se repite', async () => {
    const { conv } = await mkConv();
    const when = inH(5);
    const a = await mk(conv, { starts_at: when, confirmation_text: 'Hola {{primer_nombre}}: {{fecha}} a las {{hora}} con {{asesor}} ({{tipo}}).' });
    expect((await view(a.id)).confirmation).toEqual({ state: 'pending', reason: null });
    expect(await confirmAt()).toBe(1);
    const parts = whenParts(new Date(when), TZ);
    expect(await autos(conv)).toEqual([{ body: `Hola Cliente: ${parts.fecha} a las ${parts.hora} con Carolina Vera (Corte).`, status: 'queued' }]);
    expect(await row(a.id)).toMatchObject({ confirmation_state: 'sent' });
    expect((await row(a.id)).confirmation_message_id).not.toBeNull();
    expect(await confirmAt()).toBe(0);
  });

  it('con videollamada la confirmación espera el enlace y sale con él', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true, confirmation_text: 'Tu cita: {{fecha}}.\nEnlace: {{enlace_videollamada}}' });
    expect(await confirmAt()).toBe(0);
    expect(await autos(conv)).toHaveLength(0);
    await runSync();
    expect(await confirmAt()).toBe(1);
    const [m] = await autos(conv);
    expect(m!.body).toMatch(/\nEnlace: https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect(await row(a.id)).toMatchObject({ confirmation_state: 'sent' });
  });

  it('si el enlace tarda más de 2 minutos sale sin él y el enlace va aparte, una sola vez, cuando llega', async () => {
    gcal.meet = 'slow';
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true, confirmation_text: 'Tu cita: {{fecha}}.\nEnlace: {{enlace_videollamada}}' });
    await runSync();
    expect(await confirmAt(new Date(Date.now() + 60_000))).toBe(0); // a un minuto sigue esperando
    expect(await confirmAt(new Date(Date.now() + 125_000))).toBe(1);
    let msgs = await autos(conv);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).not.toMatch(/meet\.google\.com|Enlace/);
    expect((await row(a.id)).confirmation_state).toBe('sent_awaiting_link');
    expect(await confirmAt(new Date(Date.now() + 130_000))).toBe(0); // todavía sin enlace: no repite
    await runSync(new Date(Date.now() + 6_000));
    await runSync(new Date(Date.now() + 12_000));
    expect(await confirmAt(new Date(Date.now() + 140_000))).toBe(1);
    msgs = await autos(conv);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]!.body).toMatch(/^Aquí está el enlace de tu videollamada: https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect((await row(a.id)).confirmation_state).toBe('sent');
    expect(await confirmAt(new Date(Date.now() + 150_000))).toBe(0);
  });

  it('si Google no crea la reunión, la confirmación sale sin la línea del enlace y termina', async () => {
    gcal.meet = 'fail';
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true, confirmation_text: 'Tu cita.\nEnlace: {{enlace_videollamada}}' });
    await runSync();
    expect(await confirmAt()).toBe(1);
    expect((await autos(conv)).map((m) => m.body)).toEqual(['Tu cita.']);
    expect((await row(a.id)).confirmation_state).toBe('sent');
  });

  it('un contacto con el consentimiento revocado no recibe confirmación ni recordatorios: se omiten con nota', async () => {
    const { conv, contact } = await mkConv();
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [contact]);
    const a = await mk(conv, { reminders: [60], confirmation_text: 'Hola {{nombre}}' });
    expect(await confirmAt()).toBe(1);
    expect(await autos(conv)).toHaveLength(0);
    expect(await row(a.id)).toMatchObject({ confirmation_state: 'skipped', confirmation_reason: 'consent_revoked' });
    expect((await notesOf(conv)).join(' ')).toMatch(/confirmación de la cita no salió/);
    const at = new Date((await row(a.id)).starts_at.getTime() - 60 * 60_000 + 1_000);
    expect(await remindersAt(at)).toBe(1);
    expect((await admin.query(`SELECT status, reason FROM appointment_reminders WHERE appointment_id = $1`, [a.id])).rows[0]).toEqual({ status: 'skipped', reason: 'consent_revoked' });
    expect(await autos(conv)).toHaveLength(0);
  });

  it('el texto se valida: variable desconocida o enlace sin videollamada = 400; un dato que falta omite la confirmación con nota; cancelar antes la deja omitida', async () => {
    const { conv } = await mkConv();
    const post = (text: string) => call('POST', '/appointments', T.carol, { conversation_id: conv, starts_at: inH(3), confirmation_text: text }, idem());
    expect((await post('Hola {{nada}}')).status).toBe(400);
    expect((await post('Entra: {{enlace_videollamada}}')).status).toBe(400);
    expect((await admin.query(`SELECT count(*)::int AS n FROM appointments`)).rows[0].n).toBe(0);

    const missing = await mk(conv, { confirmation_text: 'Dato: {{contact.no_existe}}' });
    await confirmAt();
    expect(await row(missing.id)).toMatchObject({ confirmation_state: 'skipped', confirmation_reason: 'missing_variable' });
    expect((await notesOf(conv)).join(' ')).toContain('{{contact.no_existe}}');

    const other = await mkConv();
    const gone = await mk(other.conv, { starts_at: inH(5), confirmation_text: 'Hola' });
    expect((await call('POST', `/appointments/${gone.id}/cancel`, T.carol, { reason: 'No puede' })).status).toBe(200);
    expect(await row(gone.id)).toMatchObject({ confirmation_state: 'skipped', confirmation_reason: 'appointment_cancelled' });
    expect(await confirmAt()).toBe(0);
    expect(await autos(other.conv)).toHaveLength(0);
  });

  it('el recordatorio de una videollamada lleva el enlace', async () => {
    await connect(T.alice);
    const { conv } = await mkConv();
    const a = await mk(conv, { video_call: true, reminders: [60] });
    await runSync();
    const at = new Date((await row(a.id)).starts_at.getTime() - 60 * 60_000 + 1_000);
    expect(await remindersAt(at)).toBe(1);
    const [m] = await autos(conv);
    expect(m!.body).toMatch(/^Recordatorio: tienes una cita \(Corte\) el .*\nEnlace de la videollamada: https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/s);
  });
});
