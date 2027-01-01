// ADR-107 — «Registro completado», eventos de cita y venta de quien llegó por un formulario, primer y último clic y recorrido del contacto. Rutas cubiertas:
//   PUT /v1/contacts/:id/registration
//   DELETE /v1/contacts/:id/registration
//   GET /v1/contacts/:id/journey
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgendasModule } from '../../src/modules/agendas';
import { AppointmentsModule } from '../../src/modules/appointments';
import { AdNamesJob, AttributionModule, AttributionService, CapiSenderService, FakeCapiProvider } from '../../src/modules/attribution';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { CalendarModule, FakeCalendarProvider } from '../../src/modules/calendar';
import { ChannelsModule } from '../../src/modules/channels';
import { FormsModule } from '../../src/modules/forms';
import { NotificationsModule } from '../../src/modules/notifications';
import { AutomationsModule } from '../../src/modules/automations';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

const meta = new FakeCapiProvider();
const gcal = new FakeCalendarProvider();
@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AgendasModule, ChannelsModule, TemplatesModule, AttributionModule.register({ capi: meta }), NotificationsModule, AppointmentsModule, FormsModule, AutomationsModule, CalendarModule.register({ provider: gcal }), HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
const book = (token: string, key: string, startsAt: string, origin?: string | null) => pub('POST', `/public/forms/${token}/book`, { key, body: { starts_at: startsAt }, ...(origin !== undefined ? { origin } : {}) });
const slots = async (token: string, from?: string): Promise<string[]> => {
  const r = await pub('GET', `/public/forms/${token}/slots${from ? `?from=${from}` : ''}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.days as Array<{ slots: string[] }>).flatMap((d) => d.slots);
};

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
  await admin.query('TRUNCATE ad_creatives, notifications, appointment_calendar_events, calendar_connections, provider_credentials, provider_selection, platform_audit, appointment_reminders, appointments, forms, form_routes, appointment_types, agendas, message_templates, messages, conversations, channel_accounts, channel_routes, tasks, meta_events, pipelines, tags, contacts, queues, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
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

const send = async (token: string, body: Row = {}, phone?: string): Promise<{ key: string; r: Pub }> => {
  phones += 1;
  const key = `envio-${randomUUID()}`;
  return { key, r: await pub('POST', `/public/forms/${token}/submit`, { key, body: { values: { nombre: 'Lucía Paredes', whatsapp: phone ?? `09842${String(27000 + phones)}`, inversion: 'Más de $300' }, consent: true, captcha_token: 'fake-pass', ...body } }) };
};
const FBC = `fb.1.1767100000000.${'A'.repeat(180)}`;
const events = (type: string) => rows(`SELECT * FROM meta_events WHERE type = $1 ORDER BY created_at, id`, [type]);
const contactId = async (): Promise<string> => (await rows(`SELECT id FROM contacts ORDER BY created_at DESC LIMIT 1`))[0]!['id'] as string;
const inA = <R,>(fn: (s: AttributionService, db: Database) => Promise<R>): Promise<R> => TenantContext.run({ organizationId: ORG_A }, () => fn(app.get(AttributionService), app.get(Database)));
const sell = (contact: string, saleId = randomUUID()) => inA((s, db) => db.withTenant((tx) => s.onSaleTagSet(tx, { contactId: contact, saleId, amount: 4500, currency: 'USD', graceMs: 0 })));
const mark = async (id: string, method: 'PUT' | 'DELETE' = 'PUT', t = T.alice) => good<{ registration: boolean; event: string }>(call(method, `/contacts/${id}/registration`, t));
interface Step { type: string; at: string; first: boolean; last: boolean; campaign: string | null; ad: string | null; ad_id: string | null; detail: string | null; amount: string | null; starts_at: string | null }
const journey = async (id: string, t = T.alice) => (await good<{ steps: Step[] }>(call('GET', `/contacts/${id}/journey`, t))).steps;

describe('«Registro completado»', () => {
  it('formulario con la casilla: etiqueta, un evento de sitio web con los datos de la visita y el mismo id que anuncia la página', async () => {
    const f = await ready({ mark_registration: true });
    const { key, r } = await send(f.public_token, { event_id: 'pixel-evt-0001', fbc: FBC, fbp: 'fb.1.1.2', source_url: 'https://landing.test/?utm_campaign=x' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ lead: false, registration_event_id: 'reg:pixel-evt-0001' });
    const again = await pub('POST', `/public/forms/${f.public_token}/submit`, { key, body: { values: { nombre: 'x', whatsapp: '0984217999', inversion: 'Más de $300' }, consent: true, captcha_token: 'fake-pass' } });
    expect(again.body).toMatchObject({ registration_event_id: 'reg:pixel-evt-0001' });
    const ev = await events('CompleteRegistration');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ event_id: 'reg:pixel-evt-0001', status: 'pending', payload: { event_name: 'CompleteRegistration', event_id: 'reg:pixel-evt-0001', action_source: 'website', user_data: { fbc: FBC, fbp: 'fb.1.1.2' } } });
    expect((await events('Lead'))[0]).toMatchObject({ status: 'held' }); // el Lead sigue esperando su etiqueta
    const id = await contactId();
    // la etiqueta ya está y su evento va en camino: ponerla a mano no manda otro, tampoco al quitarla y volverla a poner
    expect(await mark(id)).toEqual({ registration: true, event: 'none' });
    await mark(id, 'DELETE');
    expect(await mark(id)).toEqual({ registration: true, event: 'none' });
    expect(await events('CompleteRegistration')).toHaveLength(1);
    await TenantContext.run({ organizationId: ORG_A }, () => app.get(CapiSenderService).runDue(new Date(Date.now() + 1000)));
    expect(meta.sent.map((e) => [e.type, e.eventId])).toEqual([['CompleteRegistration', 'reg:pixel-evt-0001']]);
  });

  it('sin la casilla no sale nada; a mano o por automatización sale una vez con esa visita; quitarla en cola lo cancela', async () => {
    const f = await ready({});
    const { r } = await send(f.public_token, { fbc: FBC });
    expect(r.body).toMatchObject({ registration_event_id: null });
    expect(await events('CompleteRegistration')).toEqual([]);
    const id = await contactId();
    expect(await mark(id)).toEqual({ registration: true, event: 'queued' });
    expect(await mark(id, 'DELETE')).toEqual({ registration: false, event: 'none' });
    expect((await events('CompleteRegistration')).map((e) => e['status'])).toEqual(['cancelled']);
    expect(await mark(id)).toEqual({ registration: true, event: 'queued' });
    expect(await events('CompleteRegistration')).toMatchObject([{ event_id: `registration-tag:${id}`, status: 'pending', payload: { user_data: { fbc: FBC } } }]);
    expect((await rows(`SELECT new_value, source FROM audit_logs WHERE entity_id = $1 AND field = 'tag' AND new_value IS NOT NULL`, [id])).every((x) => x['source'] === 'manual')).toBe(true);
  });

  it('un contacto que nunca llenó un formulario: se etiqueta y el evento se omite con su motivo', async () => {
    const c = await good<{ id: string }>(call('POST', '/contacts', T.alice, { name: 'A mano', phones: ['+593984210001'] }), 201);
    expect(await mark(c.id)).toEqual({ registration: true, event: 'skipped' });
    expect((await events('CompleteRegistration'))[0]!['last_error']).toContain('no llenó un formulario');
  });

  it('si la empresa ya tenía una etiqueta suya con ese nombre, se conserva y la del sistema nace con otro', async () => {
    await admin.query(`INSERT INTO tags(id, organization_id, name, color, is_system) VALUES (gen_random_uuid(), $1, 'registro completado', '#112233', false)`, [ORG_A]);
    const tags = (await good<{ items: Array<{ name: string; system_key: string | null }> }>(call('GET', '/tags', T.alice))).items;
    expect(tags.filter((t) => t.name.toLowerCase().startsWith('registro')).map((t) => [t.name, t.system_key]).sort()).toEqual([['Registro completado (Meta)', 'registration'], ['registro completado', null]]);
  });
});

describe('cita y venta de quien llegó por el formulario', () => {
  it('Schedule y Purchase salen como eventos de sitio web con la misma visita; la página recibe el id de la cita', async () => {
    const type = await mkType(T.alice);
    const f = await ready({ booking_type_id: type, booking_agenda_id: await mkAgenda(T.alice) });
    const { key } = await send(f.public_token, { fbc: FBC, source_url: 'https://landing.test/' });
    const at = (await slots(f.public_token))[0]!;
    const b = await book(f.public_token, key, at);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const [s] = await events('Schedule');
    expect(s).toMatchObject({ status: 'pending', event_id: (b.body as unknown as { event_id: string }).event_id, payload: { action_source: 'website', event_source_url: 'https://landing.test/', user_data: { fbc: FBC }, custom_data: { appointment_time: at } } });
    const id = await contactId();
    expect((await sell(id)).status).toBe('pending');
    expect((await events('Purchase'))[0]).toMatchObject({ payload: { action_source: 'website', user_data: { fbc: FBC }, custom_data: { value: 4500, currency: 'USD' } } });
  });

  it('con un anuncio de WhatsApp y una visita sin clic manda el anuncio; sin anuncio ni formulario se omite', async () => {
    const f = await ready({});
    await send(f.public_token, {}, '0984212222');
    const id = await contactId();
    await inA((s) => s.record({ phone: '+593984212222', ctwa_cl_id: 'CLID-J', source: 'meta_ctwa' } as never));
    await sell(id);
    expect((await events('Purchase'))[0]).toMatchObject({ payload: { action_source: 'business_messaging', user_data: { ctwa_clid: 'CLID-J' } } });
    const c = await good<{ id: string }>(call('POST', '/contacts', T.alice, { name: 'A mano', phones: ['+593984210002'] }), 201);
    expect((await sell(c.id)).status).toBe('skipped');
  });
});

describe('primer y último clic, y el recorrido', () => {
  const ago = (days: number): number => Math.floor(Date.now() / 1000) * 1000 - days * DAY;
  const visit = (days: number, campaign: string, ad: string, adId: string) => ({ at: ago(days), utm: { utm_source: 'facebook', utm_campaign: campaign, utm_term: ad, utm_ad_id: adId }, url: 'https://landing.test/' });

  it('guarda las llegadas que recordaba el navegador: el primer clic es el de hace 5 días y el último el más reciente; reenviar no repite', async () => {
    const f = await ready({});
    const visits = [visit(1, 'Remarketing', 'Video 2', '120000000000002'), visit(5, 'Prospección', 'Video 1', '120000000000001')];
    await send(f.public_token, { visits }, '0984213333');
    await send(f.public_token, { visits }, '0984213333');
    const c = (await rows(`SELECT * FROM contacts`))[0]!;
    expect(c).toMatchObject({ first_touch_campaign: 'Prospección', first_touch_ad_id: '120000000000001', last_touch_campaign: 'Remarketing', last_touch_ad_id: '120000000000002', last_touch_ad: 'Video 2' });
    // los anuncios quedan anotados (sin repetirse) para pedirle a Meta su nombre y su miniatura
    expect((await rows(`SELECT source_id, organization_id FROM ad_creatives ORDER BY source_id`)).map((a) => [a['source_id'], a['organization_id']])).toEqual([['120000000000001', ORG_A], ['120000000000002', ORG_A]]);
    const clicks = (await journey(c['id'] as string)).filter((s) => s.type === 'click');
    expect(clicks.map((s) => [s.campaign, s.first, s.last])).toEqual([['Prospección', true, false], ['Remarketing', false, true]]);
  });

  it('anuncios que mandan los ids sin utm_ad_id: la tarea le pregunta a Meta cuál es el anuncio y lo escribe en el contacto; otra empresa no se toca; repetir no cambia nada', async () => {
    const [C, SET, AD1, AD2] = ['120255212066100782', '120255225487370782', '120255225525600782', '120255225525610782'];
    const ids = (days: number, adId: string) => ({ at: ago(days), utm: { utm_campaign: C, utm_content: adId, utm_term: SET }, url: 'https://landing.test/' });
    const f = await ready({});
    await send(f.public_token, { visits: [ids(2, AD1!), ids(1, AD2!)] });
    const id = await contactId();
    // el de B tiene el mismo número, pero su empresa no conectó ese anuncio
    await admin.query(`INSERT INTO contacts(id, organization_id, name, last_touch_at, last_touch_adset) VALUES (gen_random_uuid(), $1, 'De B', now(), $2)`, [ORG_B, AD1]);
    meta.ads.clear();
    for (const [x, adName] of [[AD1!, 'OCUPACION#1'], [AD2!, 'OCUPACION#2']] as const) {
      meta.ads.set(x, { adName, adsetId: SET!, adsetName: 'Ocupación', campaignId: C!, campaignName: 'Dueños' });
      meta.adImages.set(x, `https://scontent.fbcdn.net/${x}.jpg`);
    }
    await app.get(AdNamesJob).run(new Date());
    expect(await rows(`SELECT source_id, names_status, thumbnail_pending_url FROM ad_creatives WHERE organization_id = $1 ORDER BY source_id`, [ORG_A])).toEqual([
      { source_id: SET, names_status: 'not_found', thumbnail_pending_url: null },
      { source_id: AD1, names_status: 'ok', thumbnail_pending_url: `https://scontent.fbcdn.net/${AD1}.jpg` },
      { source_id: AD2, names_status: 'ok', thumbnail_pending_url: `https://scontent.fbcdn.net/${AD2}.jpg` },
    ]);
    const touched = () => rows(`SELECT first_touch_ad_id, last_touch_ad_id FROM contacts ORDER BY organization_id = $1 DESC`, [ORG_A]);
    expect(await touched()).toEqual([{ first_touch_ad_id: AD1, last_touch_ad_id: AD2 }, { first_touch_ad_id: null, last_touch_ad_id: null }]);
    const audits = () => rows(`SELECT new_value FROM audit_logs WHERE entity_id = $1 AND field = 'attribution' AND new_value::text LIKE '%ad_id%'`, [id]);
    expect(await audits()).toHaveLength(2);
    await app.get(AdNamesJob).run(new Date());
    expect(await audits()).toHaveLength(2);
  });

  it('una llegada mal formada, del futuro o muy vieja se descarta sin impedir el envío; sin ninguna vale la de ahora', async () => {
    const f = await ready({});
    const bad = [null, 7, { at: 'ayer', utm: { utm_campaign: 'x' } }, { at: ago(-2), utm: { utm_campaign: 'futuro' } }, { at: ago(400), utm: { utm_campaign: 'vieja' } }];
    for (const visits of [bad, 'texto', { a: 1 }, [{ at: ago(1), utm: {} }], [{ at: ago(1), utm: { utm_campaign: { a: 1 } } }]]) expect((await send(f.public_token, { visits })).r.status).toBe(200);
    expect(await rows(`SELECT 1 FROM contact_touch_events WHERE kind = 'page_visit'`)).toEqual([]);
    await send(f.public_token, { utm: { utm_campaign: 'Ahora', utm_ad_id: '{{ad.id}}' } });
    expect(await rows(`SELECT campaign, ad_id FROM contact_touch_events WHERE kind = 'page_visit'`)).toEqual([{ campaign: 'Ahora', ad_id: null }]);
  });

  it('junta clics, formulario, etiquetas, cita y venta en orden; cada quien ve solo sus citas y ventas; otra empresa 404', async () => {
    const type = await mkType(T.alice);
    const f = await ready({ mark_registration: true, booking_type_id: type, booking_agenda_id: await mkAgenda(T.alice) });
    const { key } = await send(f.public_token, { visits: [visit(3, 'Academias', 'Video 1', '120000000000001')] });
    await book(f.public_token, key, (await slots(f.public_token))[0]!);
    const id = await contactId();
    await good(call('PUT', `/contacts/${id}/lead`, T.alice));
    await admin.query(`UPDATE contacts SET owner_id = $2 WHERE id = $1`, [id, IDS.carol]);
    await admin.query(`UPDATE appointments SET status = 'completed', completed_at = now() + interval '1 minute', owner_id = $1`, [IDS.alice]);
    const q = (await rows(`INSERT INTO queues(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Ventas') RETURNING id`, [ORG_A]))[0]!['id'];
    const p = (await rows(`INSERT INTO queue_products(id, organization_id, queue_id, name, kind, price) VALUES (gen_random_uuid(), $1, $2, 'Plan academia', 'service', 4500) RETURNING id`, [ORG_A, q]))[0]!['id'];
    await admin.query(`INSERT INTO sales(id, organization_id, contact_id, queue_id, product_id, product_name, product_kind, amount, currency, seller_id, idempotency_key, created_by, created_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Plan academia', 'service', 4500, 'USD', $5, 'venta-0001', $5, now() + interval '2 minutes')`, [ORG_A, id, q, p, IDS.carol]);
    const steps = await journey(id);
    expect(steps.map((s) => s.type)).toEqual(['click', 'form', 'registration', 'appointment_scheduled', 'lead', 'appointment_completed', 'sale']);
    expect(steps[0]).toMatchObject({ campaign: 'Academias', ad: 'Video 1', first: true, last: true });
    expect(steps[3]).toMatchObject({ detail: 'Diagnóstico' });
    expect(steps[6]).toMatchObject({ detail: 'Plan academia', amount: '4500.00', currency: 'USD' });
    // la asesora ve su contacto y su venta, no la cita que atiende otra persona
    expect((await journey(id, T.carol)).map((s) => s.type)).toEqual(['click', 'form', 'registration', 'lead', 'sale']);
    await admin.query(`UPDATE contacts SET owner_id = $2 WHERE id = $1`, [id, IDS.alice]);
    for (const [m, path] of [['GET', 'journey'], ['PUT', 'registration'], ['DELETE', 'registration']] as const) {
      expect((await call(m, `/contacts/${id}/${path}`)).status, `${m} ${path} sin sesión`).toBe(401);
      expect((await call(m, `/contacts/${id}/${path}`, T.bob)).status, `${m} ${path} otra empresa`).toBe(404);
      expect((await call(m, `/contacts/${id}/${path}`, T.carol)).status, `${m} ${path} asesora ajena`).toBe(404);
      expect((await call(m, `/contacts/no-es-id/${path}`, T.alice)).status).toBe(400);
    }
    expect((await rows(`SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE t.system_key = 'registration'`)).length).toBe(1);
  });
});
