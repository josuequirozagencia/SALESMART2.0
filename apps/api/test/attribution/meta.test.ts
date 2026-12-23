// M6.4 — Conexión de cada empresa con la API de Conversiones de Meta y panel de eventos (ADR-45 #5/ADR-51). Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/meta/settings
//   PUT /v1/meta/settings
//   POST /v1/meta/settings/test
//   GET /v1/meta/events
//   POST /v1/meta/events/:id/retry
//   POST /v1/meta/events/retry-all
//   POST /v1/meta/messaging-dataset
//   GET /v1/meta/alert
//   PUT /v1/meta/alert
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AdNamesService, AttributionModule, AttributionService, CapiSendError, CapiSenderService, DEFAULT_GRACE_MINUTES, FakeCapiProvider, MetaAlertJob, MetaAlertService } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ContactsModule } from '../../src/modules/contacts';
import { NotificationsModule } from '../../src/modules/notifications';
import { OrganizationsModule } from '../../src/modules/organizations';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

/** Como el adaptador real: SIN credenciales de la empresa no envía. */
class CredFake extends FakeCapiProvider {
  override readonly requiresCredentials = true;
}
const fake = new CredFake();

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, NotificationsModule, AttributionModule.register({ capi: fake }), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const TOKEN_A = 'EAAGm0PX4ZCpsBAalicia0123456789abcdef';
const TOKEN_B = 'EAAGm0PX4ZCpsBAbeto0123456789abcdefgh';
const DATASET_A = '111122223333444';
const DATASET_B = '555566667777888';
// Relativo a hoy: Meta no acepta eventos de más de 7 días y el sender también caduca por la hora del hecho (v20)
const NOW = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000);
const DAY = 24 * 60 * 60_000;

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE notifications, notification_preferences, meta_settings, meta_branches, meta_events, ad_creatives, conversations, whatsapp_accounts, channel_accounts, contact_tags, tags, contact_phones, contacts, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);

interface Settings { configured: boolean; available: boolean; dataset_id: string | null; token_last4: string | null; grace_minutes: number; test_event_code: string | null; enabled: boolean; last_error: string | null; last_check_at: string | null; counts: Record<string, number> }
interface EventRow { id: string; event_id: string; type: string; status: string; attempts: number; contact: { id: string; name: string } | null; last_error: string | null; can_retry: boolean }
const save = (token: string, body: Record<string, unknown>) => call('PUT', '/meta/settings', token, body);
const good = (over: Record<string, unknown> = {}) => ({ dataset_id: DATASET_A, access_token: TOKEN_A, grace_minutes: 30, test_event_code: null, enabled: true, ...over });
const events = (token: string, q = '') => call('GET', `/meta/events${q}`, token).then((r) => json<{ items: EventRow[]; next_cursor: string | null }>(r));

let seq = 0;
/** Un contacto que llegó por un anuncio, y un Purchase pendiente de él (el evento se arma con el servicio de atribución, como al vender). */
async function purchase(org: string, over: { amount?: number; now?: Date; saleId?: string } = {}): Promise<{ contactId: string; saleId: string; eventId: string }> {
  seq += 1;
  const contactId = (await admin.query(`INSERT INTO contacts(id, organization_id, name, ctwa_cl_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, `ctwa-${seq}`])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contactId, `+59397000${String(seq).padStart(4, '0')}`]);
  const saleId = over.saleId ?? randomUUID();
  const r = await inOrg(org, () => app.get(Database).withTenant((tx) => app.get(AttributionService).onSaleTagSet(tx, { contactId, saleId, amount: over.amount ?? 100, currency: 'USD' }, over.now ?? NOW)));
  return { contactId, saleId, eventId: r.eventId };
}
const run = (org: string, now: Date) => inOrg(org, () => app.get(CapiSenderService).runDue(now));
const status = async (eventId: string): Promise<string> => (await admin.query(`SELECT status FROM meta_events WHERE event_id = $1`, [eventId])).rows[0].status as string;
// «Reintentar» deja el evento listo desde la hora REAL: la hora de la prueba no puede quedar en el pasado de hoy
const due = (): Date => new Date(Math.max(NOW.getTime() + 3 * DAY, Date.now() + 60_000));

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
  fake.sent.length = 0;
  fake.credentials.length = 0;
  fake.verified.length = 0;
  fake.datasetName = 'Pixel de la barbería';
});

describe('conexión con Meta · permisos y aislamiento', () => {
  it('sin sesión 401; un asesor no ve ni cambia nada (403); solo el administrador', async () => {
    for (const [m, p, b] of [['GET', '/meta/settings'], ['PUT', '/meta/settings', good()], ['POST', '/meta/settings/test'], ['GET', '/meta/events'], ['POST', `/meta/events/${randomUUID()}/retry`], ['POST', '/meta/events/retry-all'], ['POST', '/meta/messaging-dataset', {}]] as Array<[string, string, unknown?]>) {
      expect((await call(m, p, undefined, b)).status, `${m} ${p}`).toBe(401);
      expect((await call(m, p, T.carol, b)).status, `${m} ${p} asesor`).toBe(403);
    }
    expect((await call('GET', '/meta/settings', T.alice)).status).toBe(200);
  });

  it('cada empresa tiene SU conexión: lo que guarda A no lo ve B, ni el dataset ni el token ni los eventos', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    expect((await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }))).status).toBe(200);
    const a = await json<Settings>(await call('GET', '/meta/settings', T.alice));
    const b = await json<Settings>(await call('GET', '/meta/settings', T.bob));
    expect(a).toMatchObject({ dataset_id: DATASET_A, token_last4: TOKEN_A.slice(-4) });
    expect(b).toMatchObject({ dataset_id: DATASET_B, token_last4: TOKEN_B.slice(-4) });
    const pa = await purchase(ORG_A);
    expect((await events(T.alice)).items.map((e) => e.event_id)).toEqual([pa.eventId]);
    expect((await events(T.bob)).items).toEqual([]);
    expect((await call('POST', `/meta/events/${(await events(T.alice)).items[0]!.id}/retry`, T.bob)).status).toBe(404);
    expect(await admin.query(`SELECT count(*)::int n FROM meta_settings`).then((r) => r.rows[0].n)).toBe(2);
  });
});

describe('conexión con Meta · guardar', () => {
  it('antes de configurar: sin credenciales, ventana por omisión y encendida=false', async () => {
    expect(await json<Settings>(await call('GET', '/meta/settings', T.alice))).toMatchObject({ configured: false, available: true, dataset_id: null, token_last4: null, grace_minutes: DEFAULT_GRACE_MINUTES, enabled: false, last_error: null });
  });

  it('guarda tras comprobar el token con Meta; el token NO vuelve en ninguna respuesta, no queda en claro en la base ni en la auditoría', async () => {
    const r = await save(T.alice, good({ grace_minutes: 45, test_event_code: 'TEST12345' }));
    expect(r.status).toBe(200);
    const text = JSON.stringify(await r.json());
    expect(text).not.toContain(TOKEN_A);
    expect(JSON.parse(text)).toMatchObject({ configured: true, dataset_id: DATASET_A, token_last4: 'cdef', grace_minutes: 45, test_event_code: 'TEST12345', enabled: true, last_error: null });
    expect(fake.verified).toEqual([{ datasetId: DATASET_A, accessToken: TOKEN_A, testEventCode: 'TEST12345' }]);
    expect(JSON.stringify(await (await call('GET', '/meta/settings', T.alice)).json())).not.toContain(TOKEN_A);
    const row = (await admin.query(`SELECT credentials_sealed, token_last4 FROM meta_settings`)).rows[0];
    expect(row.credentials_sealed).not.toContain(TOKEN_A);
    expect(row.credentials_sealed).not.toContain('alicia');
    const audit = JSON.stringify((await admin.query(`SELECT field, old_value, new_value FROM audit_logs WHERE entity_type = 'meta_settings'`)).rows);
    expect(audit).not.toContain(TOKEN_A);
  });

  it('si Meta rechaza el token o el dataset, NO se guarda nada y el motivo llega a la persona', async () => {
    fake.failNextVerify(new CapiSendError('Meta rechazó las credenciales: Invalid OAuth access token', false, true));
    const r = await save(T.alice, good());
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain('Meta rechazó las credenciales');
    expect(await admin.query(`SELECT count(*)::int n FROM meta_settings`).then((x) => x.rows[0].n)).toBe(0);
    fake.failNextVerify(new CapiSendError('Meta no pudo atender', true));
    const down = await save(T.alice, good());
    expect(down.status).toBe(503);
    expect(await code(down)).toBe('META_UNREACHABLE');
    expect(await admin.query(`SELECT count(*)::int n FROM meta_settings`).then((x) => x.rows[0].n)).toBe(0);
  });

  it('valida los datos: dataset solo dígitos, token mínimo, ventana de 0 a 24 h, código de prueba acotado, y el token es obligatorio la primera vez', async () => {
    for (const body of [good({ dataset_id: '12ab' }), good({ dataset_id: '../x' }), good({ access_token: 'corto' }), good({ access_token: 'tiene espacios en el medio del token ok' }), good({ grace_minutes: -1 }), good({ grace_minutes: 1441 }), good({ grace_minutes: 1.5 }), good({ test_event_code: 'con espacios' }), good({ enabled: 'si' }), { ...good(), extra: 1 }]) {
      expect((await save(T.alice, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect((await save(T.alice, { dataset_id: DATASET_A, grace_minutes: 30, test_event_code: null, enabled: true })).status).toBe(400); // sin token la primera vez
    expect(await admin.query(`SELECT count(*)::int n FROM meta_settings`).then((x) => x.rows[0].n)).toBe(0);
  });

  it('cambiar ventana, código de prueba o encendido no pide el token y conserva el guardado; cambiar de dataset sí lo pide', async () => {
    await save(T.alice, good());
    const rest = { dataset_id: DATASET_A, grace_minutes: 0, test_event_code: 'PRUEBA1', enabled: false };
    const r = await save(T.alice, rest);
    expect(r.status).toBe(200);
    expect(await json<Settings>(r)).toMatchObject({ grace_minutes: 0, test_event_code: 'PRUEBA1', enabled: false, token_last4: 'cdef' });
    expect(fake.verified).toHaveLength(1); // solo se comprobó al pegar el token
    const other = await save(T.alice, { ...rest, dataset_id: '999988887777666' });
    expect(other.status).toBe(400);
    expect(JSON.stringify(await other.json())).toContain('token');
    expect((await save(T.alice, { ...rest, dataset_id: '999988887777666', access_token: TOKEN_B })).status).toBe(200);
    const fields = (await admin.query(`SELECT field FROM audit_logs WHERE entity_type = 'meta_settings' AND field IS NOT NULL ORDER BY field`)).rows.map((x) => x.field);
    expect(fields).toEqual(expect.arrayContaining(['access_token', 'dataset_id', 'enabled', 'grace_minutes', 'test_event_code']));
  });

  it('«Probar conexión» vuelve a comprobar con Meta y anota el resultado; sin conexión guardada, 404', async () => {
    expect((await call('POST', '/meta/settings/test', T.alice)).status).toBe(404);
    await save(T.alice, good());
    const ok = await call('POST', '/meta/settings/test', T.alice);
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ ok: true, dataset_name: 'Pixel de la barbería', messaging_dataset_name: null });
    expect(fake.verified.at(-1)).toMatchObject({ accessToken: TOKEN_A }); // usó el token guardado
    fake.failNextVerify(new CapiSendError('Meta rechazó las credenciales: token vencido', false, true));
    const bad = await call('POST', '/meta/settings/test', T.alice);
    expect(bad.status).toBe(400);
    expect((await json<Settings>(await call('GET', '/meta/settings', T.alice))).last_error).toContain('token vencido');
    expect((await json<Settings>(await call('GET', '/meta/settings', T.alice))).last_check_at).not.toBeNull();
    await call('POST', '/meta/settings/test', T.alice);
    expect((await json<Settings>(await call('GET', '/meta/settings', T.alice))).last_error).toBeNull();
  });

  it('sucursales (Fase 1): la sucursal «Por omisión» queda igual a la conexión de la empresa al guardar y al probar; cada empresa la suya', async () => {
    const branchOf = async (org: string) => (await admin.query(`SELECT * FROM meta_branches WHERE organization_id = $1`, [org])).rows;
    expect(await branchOf(ORG_A)).toHaveLength(0);
    await save(T.alice, good({ test_event_code: 'TEST1' }));
    const settings = (await admin.query(`SELECT * FROM meta_settings WHERE organization_id = $1`, [ORG_A])).rows[0];
    let [b] = await branchOf(ORG_A);
    expect(b).toMatchObject({ name: 'Por omisión', is_default: true, status: 'active', dataset_id: DATASET_A, credentials_sealed: settings.credentials_sealed, key_version: settings.key_version, token_last4: 'cdef', legacy_aad: true, test_event_code: 'TEST1', created_by: IDS.alice });
    await save(T.alice, { dataset_id: '999988887777666', access_token: TOKEN_B, grace_minutes: 30, test_event_code: null, enabled: true });
    [b] = await branchOf(ORG_A);
    expect(b).toMatchObject({ dataset_id: '999988887777666', token_last4: 'efgh', test_event_code: null });
    fake.failNextVerify(new CapiSendError('Meta rechazó las credenciales: token vencido', false, true));
    await call('POST', '/meta/settings/test', T.alice);
    expect((await branchOf(ORG_A))[0].last_error).toContain('token vencido');
    expect(await branchOf(ORG_A)).toHaveLength(1); // nunca una segunda «por omisión»
    expect(await branchOf(ORG_B)).toHaveLength(0); // B no configuró nada
    expect(JSON.stringify(await branchOf(ORG_A))).not.toContain(TOKEN_B);
  });

  it('la base no deja borrar la conexión a la aplicación y rechaza valores fuera de rango', async () => {
    await save(T.alice, good());
    const c = new Client({ connectionString: info.rwUrl });
    await c.connect();
    try {
      await expect(c.query(`DELETE FROM meta_settings`)).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
    await expect(admin.query(`UPDATE meta_settings SET grace_minutes = 2000`)).rejects.toThrow(/meta_settings_grace_valid/);
    await expect(admin.query(`UPDATE meta_settings SET dataset_id = 'abc'`)).rejects.toThrow(/meta_settings_dataset_shape/);
    await expect(admin.query(`INSERT INTO meta_settings(organization_id, id, dataset_id, credentials_sealed, key_version, token_last4) VALUES ($1, gen_random_uuid(), '12345678', 'x', 1, 'abcd')`, [ORG_A])).rejects.toThrow(/meta_settings_org_uq/);
  });
});

describe('envío con las credenciales de cada empresa', () => {
  it('sin conexión guardada (o apagada) los eventos NO se pierden: siguen pendientes; con ella salen con el dataset y el token de ESA empresa', async () => {
    const pa = await purchase(ORG_A);
    const pb = await purchase(ORG_B);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    expect(await run(ORG_A, due())).toBe(0);
    expect(fake.sent).toEqual([]);
    expect([await status(pa.eventId), await status(pb.eventId)]).toEqual(['pending', 'pending']);

    await save(T.alice, good({ test_event_code: 'TESTA' }));
    expect(await run(ORG_A, due())).toBe(1);
    expect(fake.credentials).toEqual([{ datasetId: DATASET_A, accessToken: TOKEN_A, testEventCode: 'TESTA' }]);
    expect(fake.sent.map((e) => e.eventId)).toEqual([pa.eventId]);
    expect(await status(pa.eventId)).toBe('sent');
    expect(await status(pb.eventId)).toBe('pending'); // B no configuró nada: la tarea de A no toca lo suyo

    await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }));
    expect(await run(ORG_B, due())).toBe(1);
    expect(fake.credentials.at(-1)).toEqual({ datasetId: DATASET_B, accessToken: TOKEN_B, testEventCode: null });

    await save(T.alice, { dataset_id: DATASET_A, grace_minutes: 30, test_event_code: null, enabled: false });
    const again = await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET send_after = $1 WHERE event_id = $2`, [NOW, again.eventId]);
    expect(await run(ORG_A, due())).toBe(0);
    expect(await status(again.eventId)).toBe('pending');
  });

  it('agrega la cuenta de WhatsApp Business al evento al enviarlo (la del número por el que habló el contacto, o la primera de la empresa)', async () => {
    const ch = (await admin.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
    await admin.query(`INSERT INTO whatsapp_accounts(organization_id, channel_account_id, waba_id, phone_number_id) VALUES ($1, $2, '777888999000111', '1090123456789')`, [ORG_A, ch]);
    await save(T.alice, good());
    const p = await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    expect(await run(ORG_A, due())).toBe(1);
    const sent = fake.sent[0]!.payload as { user_data: Record<string, unknown> };
    expect(sent.user_data['whatsapp_business_account_id']).toBe('777888999000111');
    expect(sent.user_data['ctwa_clid']).toMatch(/^ctwa-/);
    expect(p.eventId).toBe(fake.sent[0]!.eventId);
  });

  it('si Meta rechaza las credenciales, el evento queda BLOQUEADO (no fallido), se anota en la conexión y no se insiste con los demás; tras corregir se reintenta desde el panel', async () => {
    await save(T.alice, good());
    const [p1, p2] = [await purchase(ORG_A), await purchase(ORG_A)];
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    fake.failNext(new CapiSendError('Meta rechazó las credenciales: Invalid OAuth access token', false, true));
    await run(ORG_A, due());
    const statuses = [await status(p1.eventId), await status(p2.eventId)].sort();
    expect(statuses).toEqual(['blocked', 'pending']); // el segundo ni se intentó
    const s = await json<Settings>(await call('GET', '/meta/settings', T.alice));
    expect(s.last_error).toContain('Meta rechazó las credenciales');
    expect(s.counts).toMatchObject({ blocked: 1, pending: 1 });
    const blocked = (await events(T.alice, '?status=blocked')).items[0]!;
    expect(blocked).toMatchObject({ can_retry: true, attempts: 1 });
    const retry = await call('POST', `/meta/events/${blocked.id}/retry`, T.alice);
    expect(retry.status).toBe(200);
    expect(await json<EventRow>(retry)).toMatchObject({ status: 'pending', attempts: 0, last_error: null });
    await run(ORG_A, due());
    expect(fake.sent).toHaveLength(2);
    expect((await json<Settings>(await call('GET', '/meta/settings', T.alice))).last_error).toBeNull(); // un envío correcto limpia el aviso
  });

  it('un fallo pasajero se reintenta con espera; tras 5 intentos queda FALLIDO y se puede reintentar desde el panel', async () => {
    await save(T.alice, good());
    const p = await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    let t = due();
    for (let i = 0; i < 5; i++) {
      fake.failNext(new CapiSendError('Meta no pudo atender el envío ahora', true));
      await run(ORG_A, t);
      t = new Date(t.getTime() + 2 * 60 * 60_000);
    }
    expect(await status(p.eventId)).toBe('failed');
    const row = (await events(T.alice, '?status=failed')).items[0]!;
    expect(row).toMatchObject({ attempts: 5, can_retry: true, last_error: 'Meta no pudo atender el envío ahora' });
    expect((await call('POST', `/meta/events/${row.id}/retry`, T.alice)).status).toBe(200);
    await run(ORG_A, t);
    expect(await status(p.eventId)).toBe('sent');
  });
});

describe('panel de eventos', () => {
  it('lista con filtros por estado y tipo, con el nombre del contacto, de más reciente a más antiguo y por cursor', async () => {
    const made = [] as string[];
    for (let i = 0; i < 3; i++) {
      made.push((await purchase(ORG_A, { now: new Date(NOW.getTime() + i * 1000) })).eventId);
      await new Promise((r) => setTimeout(r, 5));
    }
    const all = await events(T.alice);
    expect(all.items.map((e) => e.event_id)).toEqual([...made].reverse());
    expect(all.items[0]!.contact?.name).toMatch(/^Cliente/);
    const p1 = await events(T.alice, '?limit=2');
    expect(p1.items).toHaveLength(2);
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await events(T.alice, `?limit=2&cursor=${p1.next_cursor}`);
    expect(p2.items.map((e) => e.event_id)).toEqual([made[0]]);
    expect(p2.next_cursor).toBeNull();
    expect((await events(T.alice, '?status=sent')).items).toEqual([]);
    expect((await events(T.alice, '?type=Purchase')).items).toHaveLength(3);
    expect((await events(T.alice, '?type=Lead')).items).toEqual([]);
    expect((await call('GET', '/meta/events?status=otro', T.alice)).status).toBe(400);
    expect((await call('GET', '/meta/events?cursor=basura', T.alice)).status).toBe(400);
  });

  it('solo se reintentan los fallidos o bloqueados con menos de 7 días; los enviados, pendientes o vencidos no', async () => {
    const sent = await purchase(ORG_A);
    const failed = await purchase(ORG_A);
    const old = await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET status = 'sent' WHERE event_id = $1`, [sent.eventId]);
    await admin.query(`UPDATE meta_events SET status = 'failed', attempts = 5, last_error = 'x' WHERE event_id = $1`, [failed.eventId]);
    await admin.query(`UPDATE meta_events SET status = 'failed', created_at = now() - interval '8 days' WHERE event_id = $1`, [old.eventId]);
    const byId = async (eventId: string) => (await events(T.alice)).items.find((e) => e.event_id === eventId)!;
    expect((await byId(sent.eventId)).can_retry).toBe(false);
    expect((await byId(old.eventId)).can_retry).toBe(false);
    expect(await code(await call('POST', `/meta/events/${(await byId(sent.eventId)).id}/retry`, T.alice))).toBe('EVENT_NOT_RETRYABLE');
    expect(await code(await call('POST', `/meta/events/${(await byId(old.eventId)).id}/retry`, T.alice))).toBe('EVENT_TOO_OLD');
    expect((await call('POST', `/meta/events/${(await byId(failed.eventId)).id}/retry`, T.alice)).status).toBe(200);
    expect((await call('POST', `/meta/events/${randomUUID()}/retry`, T.alice)).status).toBe(404);
  });
});

describe('ventana de gracia del Purchase', () => {
  it('el Purchase espera lo que la empresa configuró (0 = al instante, máximo 24 h); sin configurar, 30 minutos; cada empresa la suya', async () => {
    const wait = async (org: string): Promise<number> => {
      const p = await purchase(org);
      return ((await admin.query(`SELECT send_after FROM meta_events WHERE event_id = $1`, [p.eventId])).rows[0].send_after as Date).getTime() - NOW.getTime();
    };
    expect(await wait(ORG_A)).toBe(DEFAULT_GRACE_MINUTES * 60_000);
    await save(T.alice, good({ grace_minutes: 120 }));
    expect(await wait(ORG_A)).toBe(120 * 60_000);
    await save(T.alice, good({ grace_minutes: 0 }));
    expect(await wait(ORG_A)).toBe(0);
    await save(T.alice, good({ grace_minutes: 1440 }));
    expect(await wait(ORG_A)).toBe(1440 * 60_000);
    expect(await wait(ORG_B)).toBe(DEFAULT_GRACE_MINUTES * 60_000); // B no configuró nada
  });
});

describe('nombres de anuncio, conjunto y campaña (v20 · ADR-55)', () => {
  const AD1 = '120250251830440318';
  const AD2 = '120250251830440319';
  const names = { adName: 'Prefiero sufrir así', adsetId: '1202', adsetName: 'SERVICIOS PASIEL RMKT', campaignId: '1201', campaignName: 'SERVICIOS PASIEL - RMKT NOV 2026' };
  const creative = (org: string, sourceId: string) => admin.query(`INSERT INTO ad_creatives(id, organization_id, source_id, headline) VALUES (gen_random_uuid(), $1, $2, 'Titular')`, [org, sourceId]);
  const row = async (org: string, sourceId: string) => (await admin.query(`SELECT ad_name, adset_name, campaign_name, names_status, names_checked_at FROM ad_creatives WHERE organization_id = $1 AND source_id = $2`, [org, sourceId])).rows[0] as { ad_name: string | null; adset_name: string | null; campaign_name: string | null; names_status: string | null; names_checked_at: Date | null };
  const lookup = (org: string, now = new Date()) => inOrg(org, () => app.get(AdNamesService).run(now));

  beforeEach(() => {
    fake.lookups.length = 0;
    fake.ads.clear();
    fake.imageLookups.length = 0;
    fake.adImages.clear();
  });

  it('sin conexión con Meta no consulta nada y el anuncio sigue sin consultar', async () => {
    await creative(ORG_A, AD1);
    expect(await lookup(ORG_A)).toBe(0);
    expect(fake.lookups).toEqual([]);
    expect((await row(ORG_A, AD1)).names_status).toBeNull();
  });

  it('con la conexión de la empresa guarda el nombre del anuncio, del conjunto y de la campaña; lo que Meta no devuelve queda «no encontrado»', async () => {
    await save(T.alice, good());
    await creative(ORG_A, AD1);
    await creative(ORG_A, AD2);
    fake.ads.set(AD1, names);
    expect(await lookup(ORG_A)).toBe(2);
    expect(fake.lookups).toHaveLength(1);
    expect([...fake.lookups[0]!].sort()).toEqual([AD1, AD2]);
    expect(await row(ORG_A, AD1)).toMatchObject({ ad_name: 'Prefiero sufrir así', adset_name: 'SERVICIOS PASIEL RMKT', campaign_name: 'SERVICIOS PASIEL - RMKT NOV 2026', names_status: 'ok' });
    expect(await row(ORG_A, AD2)).toMatchObject({ ad_name: null, campaign_name: null, names_status: 'not_found' });
    // ya consultados: no se vuelven a pedir hasta que toque
    expect(await lookup(ORG_A)).toBe(0);
  });

  it('aislamiento A↔B: la tarea de A solo toca los anuncios de A (con el token de A) y B sin conexión no se consulta', async () => {
    await save(T.alice, good());
    await creative(ORG_A, AD1);
    await creative(ORG_B, AD1);
    fake.ads.set(AD1, names);
    await lookup(ORG_A);
    expect((await row(ORG_A, AD1)).names_status).toBe('ok');
    expect((await row(ORG_B, AD1)).names_status).toBeNull();
    expect(await lookup(ORG_B)).toBe(0);
  });

  it('si el token no puede leer anuncios los marca «sin acceso» y reintenta pasadas 6 horas, no antes; un fallo pasajero reintenta a la hora', async () => {
    await save(T.alice, good());
    await creative(ORG_A, AD1);
    const t0 = new Date();
    fake.failNextLookup(new CapiSendError('Meta rechazó las credenciales', false, true));
    expect(await lookup(ORG_A, t0)).toBe(1);
    expect((await row(ORG_A, AD1)).names_status).toBe('no_access');
    expect(await lookup(ORG_A, new Date(t0.getTime() + 3_600_000))).toBe(0);
    fake.ads.set(AD1, names);
    fake.failNextLookup(new CapiSendError('límite', true));
    expect(await lookup(ORG_A, new Date(t0.getTime() + 7 * 3_600_000))).toBe(1);
    expect((await row(ORG_A, AD1)).names_status).toBe('error');
    expect(await lookup(ORG_A, new Date(t0.getTime() + 7 * 3_600_000 + 30 * 60_000))).toBe(0);
    expect(await lookup(ORG_A, new Date(t0.getTime() + 9 * 3_600_000))).toBe(1);
    expect(await row(ORG_A, AD1)).toMatchObject({ names_status: 'ok', campaign_name: 'SERVICIOS PASIEL - RMKT NOV 2026' });
  });

  const thumb = async (org: string, sourceId: string) => (await admin.query(`SELECT thumbnail_pending_url, thumbnail_attempts, next_thumbnail_attempt_at FROM ad_creatives WHERE organization_id = $1 AND source_id = $2`, [org, sourceId])).rows[0] as { thumbnail_pending_url: string | null; thumbnail_attempts: number; next_thumbnail_attempt_at: Date | null };
  const images = (org: string, now = new Date()) => inOrg(org, () => app.get(AdNamesService).images(now));

  it('miniaturas que faltan: pide a Meta la imagen de los anuncios sin miniatura y la deja pendiente de descarga; lo que Meta no da se vuelve a pedir en un día', async () => {
    expect(await images(ORG_A)).toBe(0); // sin conexión no consulta
    expect(fake.imageLookups).toEqual([]);
    await save(T.alice, good());
    await creative(ORG_A, AD1);
    await creative(ORG_A, AD2);
    await creative(ORG_B, AD1);
    fake.adImages.set(AD1, 'https://scontent.fbcdn.net/anuncio1.jpg');
    const t0 = new Date();
    expect(await images(ORG_A, t0)).toBe(2);
    expect([...fake.imageLookups[0]!].sort()).toEqual([AD1, AD2]);
    expect(await thumb(ORG_A, AD1)).toMatchObject({ thumbnail_pending_url: 'https://scontent.fbcdn.net/anuncio1.jpg', thumbnail_attempts: 0, next_thumbnail_attempt_at: null });
    const second = await thumb(ORG_A, AD2);
    expect(second.thumbnail_pending_url).toBeNull();
    expect(new Date(second.next_thumbnail_attempt_at!).getTime()).toBe(t0.getTime() + 24 * 3_600_000);
    expect((await thumb(ORG_B, AD1)).thumbnail_pending_url).toBeNull(); // B no se toca
    // AD1 ya tiene dirección pendiente y AD2 espera su día: nada que pedir
    expect(await images(ORG_A, new Date(t0.getTime() + 3_600_000))).toBe(0);
  });

  it('miniaturas que faltan: solo se aceptan direcciones de Meta, y un token sin acceso espera 6 horas', async () => {
    await save(T.alice, good());
    await creative(ORG_A, AD1);
    fake.adImages.set(AD1, 'https://malo.test/a.jpg');
    const t0 = new Date();
    expect(await images(ORG_A, t0)).toBe(1);
    expect((await thumb(ORG_A, AD1)).thumbnail_pending_url).toBeNull();
    const t1 = new Date(t0.getTime() + 25 * 3_600_000);
    fake.failNextImageLookup(new CapiSendError('Meta rechazó las credenciales', false, true));
    expect(await images(ORG_A, t1)).toBe(1);
    expect(new Date((await thumb(ORG_A, AD1)).next_thumbnail_attempt_at!).getTime()).toBe(t1.getTime() + 6 * 3_600_000);
  });
});

describe('mensajería por WhatsApp: cuenta, dataset de mensajes y envío (v20 · ADR-55)', () => {
  const WABA = '935383352872554';
  const MSG_DATASET = '1030123066792188';
  const msg = (over: Record<string, unknown> = {}) => good({ waba_id: WABA, messaging_dataset_id: MSG_DATASET, ...over });
  /** Un Lead de mensajería en cola, como lo arma la atribución al llegar un clic de anuncio. */
  async function lead(org: string, contactId: string): Promise<string> {
    const eventId = `lead:${contactId}:test`;
    await admin.query(
      `INSERT INTO meta_events(organization_id, id, event_id, type, contact_id, status, send_after, payload) VALUES ($1, gen_random_uuid(), $2, 'Lead', $3, 'pending', $4, $5::jsonb)`,
      [org, eventId, contactId, NOW, JSON.stringify({ event_name: 'Lead', event_time: Math.floor(NOW.getTime() / 1000), event_id: eventId, action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data: { ctwa_clid: 'ctwa-lead-1' } })],
    );
    return eventId;
  }

  beforeEach(() => {
    fake.messagingDatasets.clear();
    fake.ensured.length = 0;
  });

  it('guarda la cuenta de WhatsApp Business y el dataset de mensajes; los valida, los conserva si se omiten y los borra con null; todo auditado', async () => {
    expect(await json<Settings & { waba_id: string | null; messaging_dataset_id: string | null }>(await call('GET', '/meta/settings', T.alice))).toMatchObject({ waba_id: null, messaging_dataset_id: null });
    for (const body of [msg({ waba_id: '12ab' }), msg({ messaging_dataset_id: '../x' }), msg({ waba_id: 935383352872554 })]) expect((await save(T.alice, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    const r = await save(T.alice, msg());
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ waba_id: WABA, messaging_dataset_id: MSG_DATASET });
    const keep = await save(T.alice, { dataset_id: DATASET_A, grace_minutes: 30, test_event_code: null, enabled: true });
    expect(await json(keep)).toMatchObject({ waba_id: WABA, messaging_dataset_id: MSG_DATASET });
    const cleared = await save(T.alice, { dataset_id: DATASET_A, grace_minutes: 30, test_event_code: null, enabled: true, waba_id: null, messaging_dataset_id: null });
    expect(await json(cleared)).toMatchObject({ waba_id: null, messaging_dataset_id: null });
    const fields = (await admin.query(`SELECT field FROM audit_logs WHERE entity_type = 'meta_settings' AND field IS NOT NULL`)).rows.map((x) => x.field);
    expect(fields).toEqual(expect.arrayContaining(['waba_id', 'messaging_dataset_id']));
    await expect(admin.query(`UPDATE meta_settings SET waba_id = 'abc'`)).rejects.toThrow(/meta_settings_waba_shape/);
    await expect(admin.query(`UPDATE meta_settings SET messaging_dataset_id = 'abc'`)).rejects.toThrow(/meta_settings_messaging_dataset_shape/);
  });

  it('con dataset de mensajes: la compra y el Lead salen a ESE dataset con la cuenta guardada (sin conexiones oficiales, como en QR) y el Lead se llama LeadSubmitted', async () => {
    await save(T.alice, msg({ test_event_code: 'TESTM' }));
    const p = await purchase(ORG_A);
    const l = await lead(ORG_A, p.contactId);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    expect(await run(ORG_A, due())).toBe(2);
    expect(fake.credentials.map((c) => c.datasetId)).toEqual([MSG_DATASET, MSG_DATASET]);
    expect(fake.credentials[0]).toMatchObject({ accessToken: TOKEN_A, testEventCode: 'TESTM' });
    const sentLead = fake.sent.find((e) => e.eventId === l)!.payload as { event_name: string; user_data: Record<string, unknown> };
    expect(sentLead.event_name).toBe('LeadSubmitted');
    expect(sentLead.user_data).toMatchObject({ whatsapp_business_account_id: WABA, ctwa_clid: 'ctwa-lead-1' });
    expect((fake.sent.find((e) => e.eventId === p.eventId)!.payload as { user_data: Record<string, unknown> }).user_data['whatsapp_business_account_id']).toBe(WABA);
    expect(await status(l)).toBe('sent');
    // lo guardado sigue siendo `Lead`: el cambio de nombre es solo al enviar
    expect((await admin.query(`SELECT payload->>'event_name' n FROM meta_events WHERE event_id = $1`, [l])).rows[0].n).toBe('Lead');
  });

  it('sin dataset de mensajes los eventos siguen al dataset de siempre, y la cuenta guardada se usa si no hay conexión oficial', async () => {
    await save(T.alice, good({ waba_id: WABA }));
    const p = await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    expect(await run(ORG_A, due())).toBe(1);
    expect(fake.credentials[0]!.datasetId).toBe(DATASET_A);
    expect((fake.sent[0]!.payload as { user_data: Record<string, unknown> }).user_data['whatsapp_business_account_id']).toBe(WABA);
    expect(await status(p.eventId)).toBe('sent');
  });

  it('con dataset de mensajes manda la cuenta guardada aunque haya una conexión oficial distinta: el dataset está vinculado a esa cuenta y Meta rechaza otra', async () => {
    const ch = (await admin.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
    await admin.query(`INSERT INTO whatsapp_accounts(organization_id, channel_account_id, waba_id, phone_number_id) VALUES ($1, $2, '777888999000111', '1090123456789')`, [ORG_A, ch]);
    await save(T.alice, msg());
    await purchase(ORG_A);
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    await run(ORG_A, due());
    expect((fake.sent[0]!.payload as { user_data: Record<string, unknown> }).user_data['whatsapp_business_account_id']).toBe(WABA);
  });

  it('las citas por mensajería no se envían a Meta (no están en su lista): quedan omitidas con su motivo', async () => {
    await save(T.alice, msg());
    const p = await purchase(ORG_A);
    const appt = await inOrg(ORG_A, () => app.get(Database).withTenant((tx) => app.get(AttributionService).onAppointmentCreated(tx, { contactId: p.contactId, appointmentId: randomUUID(), startsAt: new Date(NOW.getTime() + DAY) }, NOW)));
    await admin.query(`UPDATE meta_events SET send_after = $1`, [NOW]);
    await run(ORG_A, due());
    expect(await status(appt.eventId)).toBe('skipped');
    expect(fake.sent.map((e) => e.eventId)).toEqual([p.eventId]);
    expect((await admin.query(`SELECT last_error FROM meta_events WHERE event_id = $1`, [appt.eventId])).rows[0].last_error).toContain('pendiente de validar');
  });

  it('«Crear o recuperar el dataset de mensajes»: pide a Meta el de la cuenta con el token guardado y lo guarda; permisos, aislamiento, errores y cuenta obligatoria', async () => {
    expect((await call('POST', '/meta/messaging-dataset', undefined, { waba_id: WABA })).status).toBe(401);
    expect((await call('POST', '/meta/messaging-dataset', T.carol, { waba_id: WABA })).status).toBe(403);
    expect((await call('POST', '/meta/messaging-dataset', T.alice, { waba_id: WABA })).status).toBe(404); // sin conexión guardada
    await save(T.alice, good());
    await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }));
    expect((await call('POST', '/meta/messaging-dataset', T.alice, {})).status).toBe(400); // sin cuenta ni guardada
    expect((await call('POST', '/meta/messaging-dataset', T.alice, { waba_id: 'abc' })).status).toBe(400);
    fake.messagingDatasets.set(WABA, MSG_DATASET);
    const ok = await call('POST', '/meta/messaging-dataset', T.alice, { waba_id: WABA });
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ waba_id: WABA, messaging_dataset_id: MSG_DATASET, dataset_id: DATASET_A });
    expect(fake.ensured).toEqual([{ wabaId: WABA, credentials: expect.objectContaining({ accessToken: TOKEN_A, datasetId: DATASET_A }) }]);
    expect(JSON.stringify(await (await call('GET', '/meta/settings', T.alice)).json())).not.toContain(TOKEN_A);
    // la cuenta guardada se reutiliza si no se manda
    expect((await call('POST', '/meta/messaging-dataset', T.alice, {})).status).toBe(200);
    // B no vio nada de A
    expect(await json(await call('GET', '/meta/settings', T.bob))).toMatchObject({ waba_id: null, messaging_dataset_id: null });
    // si Meta no lo da, no se guarda nada y el motivo llega a la persona
    fake.failNextEnsure(new CapiSendError('Meta rechazó el evento: Permisos insuficientes (200)', false));
    const bad = await call('POST', '/meta/messaging-dataset', T.alice, { waba_id: '111122223333444' });
    expect(bad.status).toBe(400);
    const body = await json<{ error: { details: Array<{ path: string; message: string }> } }>(bad);
    expect(body.error.details[0]).toMatchObject({ path: 'waba_id' });
    expect(JSON.stringify(body)).toContain('Permisos insuficientes');
    expect(await json(await call('GET', '/meta/settings', T.alice))).toMatchObject({ waba_id: WABA, messaging_dataset_id: MSG_DATASET });
  });

  it('«Probar conexión» comprueba también el dataset de mensajes', async () => {
    await save(T.alice, msg());
    fake.verified.length = 0;
    const r = await call('POST', '/meta/settings/test', T.alice);
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ ok: true, dataset_name: 'Pixel de la barbería', messaging_dataset_name: 'Pixel de la barbería' });
    expect(fake.verified.map((c) => c.datasetId)).toEqual([DATASET_A, MSG_DATASET]);
  });

  it('«Reintentar todos»: vuelve a la cola lo fallido o bloqueado de los últimos 7 días y vence lo más viejo; solo de SU empresa', async () => {
    await save(T.alice, good());
    await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }));
    const [a1, a2, old, b1] = [await purchase(ORG_A), await purchase(ORG_A), await purchase(ORG_A), await purchase(ORG_B)];
    await admin.query(`UPDATE meta_events SET status = 'failed', attempts = 5, last_error = 'Invalid parameter' WHERE event_id IN ($1, $2, $3)`, [a1.eventId, a2.eventId, b1.eventId]);
    await admin.query(`UPDATE meta_events SET status = 'blocked' WHERE event_id = $1`, [a2.eventId]);
    await admin.query(`UPDATE meta_events SET status = 'failed', created_at = now() - interval '9 days' WHERE event_id = $1`, [old.eventId]);
    expect((await call('POST', '/meta/events/retry-all', T.carol)).status).toBe(403);
    const r = await call('POST', '/meta/events/retry-all', T.alice);
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ requeued: 2, expired: 1 });
    expect([await status(a1.eventId), await status(a2.eventId), await status(old.eventId), await status(b1.eventId)]).toEqual(['pending', 'pending', 'expired', 'failed']);
    expect((await admin.query(`SELECT attempts, last_error FROM meta_events WHERE event_id = $1`, [a1.eventId])).rows[0]).toEqual({ attempts: 0, last_error: null });
    expect(await json(await call('POST', '/meta/events/retry-all', T.alice))).toEqual({ requeued: 0, expired: 0 });
  });
});

describe('detalle de cada envío a Meta (2026-12-23)', () => {
  interface Delivery { dataset_id: string; test_code: string | null; events_received: number | null; trace_id: string | null }
  const list = async (token: string) => (await events(token)).items as unknown as Array<{ event_id: string; status: string; sent_at: string | null; delivery: Delivery | null }>;
  const settings = (token: string) => call('GET', '/meta/settings', token).then((r) => json<Settings & { last_event_at: string | null }>(r));

  it('cada evento dice a qué dataset salió, con qué código de prueba y qué contestó Meta; la conexión, cuándo fue el último que Meta aceptó', async () => {
    expect((await save(T.alice, good({ test_event_code: 'TEST46132' }))).status).toBe(200);
    expect(await settings(T.alice)).toMatchObject({ last_event_at: null });
    const sale = await purchase(ORG_A);
    expect((await list(T.alice))[0]).toMatchObject({ status: 'pending', delivery: null });
    const at = new Date(NOW.getTime() + DAY);
    await run(ORG_A, at);
    const [sent] = await list(T.alice);
    expect(sent).toMatchObject({ event_id: sale.eventId, status: 'sent', sent_at: at.toISOString(), delivery: { dataset_id: DATASET_A, test_code: 'TEST46132', events_received: 1 } });
    expect(sent!.delivery!.trace_id).toMatch(/^fake-trace-/);
    expect(await settings(T.alice)).toMatchObject({ last_event_at: at.toISOString() });
    const view = await call('GET', '/meta/branches', T.alice).then((r) => json<{ branches: Array<{ is_default: boolean; last_event_at: string | null }> }>(r));
    expect(view.branches.find((b) => b.is_default)).toMatchObject({ last_event_at: at.toISOString() });
    // B no ve nada de A
    expect(await settings(T.bob)).toMatchObject({ last_event_at: null });
  });

  it('un envío que falla también guarda a dónde se intentó y el código de seguimiento, sin contarlo como aceptado', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    await purchase(ORG_A);
    fake.failNext(new CapiSendError('Meta rechazó el evento: Invalid parameter', false, false, 'Zz9'));
    await run(ORG_A, new Date(NOW.getTime() + DAY));
    expect((await list(T.alice))[0]).toMatchObject({ status: 'failed', delivery: { dataset_id: DATASET_A, test_code: null, events_received: null, trace_id: 'Zz9' } });
    expect(await settings(T.alice)).toMatchObject({ last_event_at: null });
  });
});

describe('aviso de eventos a Meta sin salir (2026-12-23)', () => {
  const pass = (org: string, now: Date) => inOrg(org, () => app.get(MetaAlertService).alertPass(now));
  const alerts = async (org: string) => (await admin.query(`SELECT user_id, read_at FROM notifications WHERE organization_id = $1 AND type = 'meta_events_stuck' ORDER BY created_at, id`, [org])).rows as Array<{ user_id: string; read_at: Date | null }>;
  const bell = async (token: string) => (await call('GET', '/notifications?limit=20', token).then((r) => json<{ items: Array<{ type: string }>; unread: number }>(r)));
  /** El momento en que el evento se creó de verdad en la base (la prueba avanza el reloj desde ahí). */
  const later = (ms: number) => new Date(Date.now() + ms);
  const HOUR = 60 * 60_000;

  async function failed(org: string): Promise<string> {
    const sale = await purchase(org);
    await admin.query(`UPDATE meta_events SET status = 'failed', last_error = 'Meta rechazó el evento' WHERE event_id = $1`, [sale.eventId]);
    return sale.eventId;
  }

  it('avisa UNA vez al administrador (no al asesor) cuando hay un evento fallido, y retira el aviso cuando se resuelve', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    const eventId = await failed(ORG_A);
    expect(await pass(ORG_A, later(0))).toBe(1);
    expect(await alerts(ORG_A)).toEqual([{ user_id: IDS.alice, read_at: null }]);
    expect((await bell(T.alice)).items.map((n) => n.type)).toContain('meta_events_stuck');
    expect((await bell(T.carol)).items).toHaveLength(0);
    // Mientras siga igual no se repite
    expect(await pass(ORG_A, later(HOUR))).toBe(0);
    await admin.query(`UPDATE meta_events SET status = 'sent' WHERE event_id = $1`, [eventId]);
    expect(await pass(ORG_A, later(2 * HOUR))).toBe(0);
    expect((await alerts(ORG_A))[0]!.read_at).not.toBeNull();
    expect(await alerts(ORG_B)).toEqual([]);
  });

  it('aunque lo lea, si sigue sin resolverse se recuerda como mucho una vez al día', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    await failed(ORG_A);
    expect(await pass(ORG_A, later(0))).toBe(1);
    await admin.query(`UPDATE notifications SET read_at = now() WHERE type = 'meta_events_stuck'`);
    expect(await pass(ORG_A, later(HOUR))).toBe(0);
    expect(await pass(ORG_A, later(25 * HOUR))).toBe(1);
    expect(await alerts(ORG_A)).toHaveLength(2);
  });

  it('un pendiente avisa solo si lleva más de un día sin salir; la espera normal y lo que ya cumplió 7 días no', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    await purchase(ORG_A, { now: new Date() });
    expect(await pass(ORG_A, later(HOUR))).toBe(0);
    expect(await pass(ORG_A, later(26 * HOUR))).toBe(1);
    await admin.query(`DELETE FROM notifications`);
    expect(await pass(ORG_A, later(8 * DAY))).toBe(0);
  });

  it('sin conexión con Meta, o apagada a propósito, no avisa', async () => {
    await failed(ORG_A);
    expect(await pass(ORG_A, later(0))).toBe(0);
    expect((await save(T.alice, good({ enabled: false }))).status).toBe(200);
    expect(await pass(ORG_A, later(0))).toBe(0);
    expect(await alerts(ORG_A)).toEqual([]);
  });

  it('el interruptor es de cada persona: viene encendido, apagado no llega y quita el que había; solo quien administra lo tiene y B no toca el de A', async () => {
    expect((await call('GET', '/meta/alert')).status).toBe(401);
    expect((await call('GET', '/meta/alert', T.carol)).status).toBe(403);
    expect((await call('PUT', '/meta/alert', T.carol, { enabled: false })).status).toBe(403);
    expect((await call('PUT', '/meta/alert', T.alice, { enabled: false, user_id: IDS.bob })).status).toBe(400);
    expect(await json(await call('GET', '/meta/alert', T.alice))).toEqual({ enabled: true });

    expect((await save(T.alice, good())).status).toBe(200);
    expect((await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }))).status).toBe(200);
    await failed(ORG_A);
    await failed(ORG_B);
    expect(await pass(ORG_A, later(0))).toBe(1);
    expect(await json(await call('PUT', '/meta/alert', T.alice, { enabled: false }))).toEqual({ enabled: false });
    expect((await alerts(ORG_A))[0]!.read_at).not.toBeNull();
    expect(await pass(ORG_A, later(25 * HOUR))).toBe(0);
    // B sigue con el suyo y con su aviso
    expect(await json(await call('GET', '/meta/alert', T.bob))).toEqual({ enabled: true });
    expect(await pass(ORG_B, later(0))).toBe(1);
    expect(await json(await call('PUT', '/meta/alert', T.alice, { enabled: true }))).toEqual({ enabled: true });
    expect(await pass(ORG_A, later(25 * HOUR))).toBe(1);
  });

  it('la tarea recorre las empresas y avisa en cada una', async () => {
    expect((await save(T.alice, good())).status).toBe(200);
    expect((await save(T.bob, good({ dataset_id: DATASET_B, access_token: TOKEN_B }))).status).toBe(200);
    await failed(ORG_A);
    await failed(ORG_B);
    expect(await app.get(MetaAlertJob).run(later(0))).toBe(2);
  });
});
