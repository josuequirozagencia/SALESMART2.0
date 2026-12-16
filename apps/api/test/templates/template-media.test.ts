// Tres mejoras · Parte 3 (ADR-86) — Plantillas de WhatsApp con imagen, video o documento en el encabezado: elegir el archivo por defecto y enviarlas desde una conversación. Rutas cubiertas
// (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   PUT /v1/channels/:id/templates/:templateId/media
//   DELETE /v1/channels/:id/templates/:templateId/media
//   POST /v1/conversations/:id/template
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { Database, DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_TEMPLATES, FAKE_WHATSAPP_TOKEN, FakeWhatsAppProvider, WHATSAPP_PROVIDER } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, OutboundDispatcher } from '../../src/modules/inbox';
import { LibraryModule } from '../../src/modules/library';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { TemplatesService } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, LibraryModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // client_admin de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A, dueña de la conversación
  bob: 'b0000000-0000-4000-8000-00000000000b', // client_admin de B
  root: 'f0000000-0000-4000-8000-0000000000f1',
};
const KEY = randomBytes(32).toString('base64');
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): Date => new Date(Date.now() - ms);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(600, 7)]);

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
let channelA = '';
let channelB = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE message_template_media, message_templates, response_timers, member_permissions, media_assets, media_folders, message_attachments, messages, conversations, webhook_events, queue_distribution_state, queue_members, whatsapp_accounts, channel_accounts, queues, channel_routes, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', null]] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const code = async (r: Response): Promise<string> => (await json<{ error: { code: string } }>(r)).error.code;
const ok = async <X,>(r: Response, status = 200): Promise<X> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return json<X>(r);
};
async function connect(token: string, phoneId: string, name: string, waba = '1234567890123'): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: waba, phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

interface Tpl { id: string; name: string; sendable: boolean; unsupported_reason: string | null; header_media: string | null; inbox_sendable: boolean; inbox_unsupported_reason: string | null; default_media: { asset_id: string; name: string; format: string } | null }
interface TplList { items: Tpl[] }
interface Asset { id: string; usable_by_advisors: boolean }
interface Att { id: string; kind: string }

let seq = 0;
async function mkConv(o: { owner?: string | null; org?: string; lastInbound?: Date | null } = {}): Promise<string> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const owner = o.owner === undefined ? IDS.carol : o.owner;
  const phone = `+59398700${String(seq).padStart(4, '0')}`;
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, phone]);
  return (await admin.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, $5, $6, $7, 1, $8) RETURNING id`, [org, contact, org === ORG_B ? channelB : channelA, owner, owner ? new Date() : null, ago(30 * MIN), o.lastInbound === undefined ? ago(HOUR) : o.lastInbound, phone.slice(1)])).rows[0].id as string;
}
const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;
const catalog = async (channel: string, token = T.alice): Promise<TplList> => ok<TplList>(await call('GET', `/channels/${channel}/templates`, token));
const sync = async (token: string, channel: string): Promise<void> => { await ok(await call('POST', `/channels/${channel}/templates/sync`, token)); };
const byName = (l: TplList, name: string): Tpl => l.items.find((t) => t.name === name && true)!;
const sendTpl = (token: string, conv: string, body: unknown) => call('POST', `/conversations/${conv}/template`, token, body);
const putMedia = (token: string, channel: string, tpl: string, assetId: string) => call('PUT', `/channels/${channel}/templates/${tpl}/media`, token, { asset_id: assetId });
const delMedia = (token: string, channel: string, tpl: string) => call('DELETE', `/channels/${channel}/templates/${tpl}/media`, token);
const dispatch = (org = ORG_A) => TenantContext.run({ organizationId: org }, () => app.get(OutboundDispatcher).runDue(new Date(Date.now() + 5_000)));
const asset = async (token: string, bytes: Buffer, mime: string, name: string): Promise<Asset> => {
  const r = await fetch(`${base}/library/assets`, { method: 'POST', headers: { 'content-type': mime, 'x-filename': encodeURIComponent(name), authorization: `Bearer ${token}` }, body: bytes });
  expect(r.status, await r.clone().text()).toBe(201);
  return json<Asset>(r);
};
const upload = async (token: string, conv: string, bytes: Buffer, mime: string, name: string): Promise<Att> => {
  const r = await fetch(`${base}/conversations/${conv}/attachments`, { method: 'POST', headers: { 'content-type': mime, 'x-filename': encodeURIComponent(name), authorization: `Bearer ${token}` }, body: bytes });
  expect(r.status, await r.clone().text()).toBe(201);
  return json<Att>(r);
};
const msgs = async (conv: string) => (await admin.query(`SELECT id, kind, status, error, meta FROM messages WHERE conversation_id = $1 AND kind <> 'note' ORDER BY sent_at, id`, [conv])).rows as Array<{ id: string; kind: string; status: string; error: string | null; meta: Record<string, unknown> }>;
const linked = async (messageId: string): Promise<number> => (await admin.query(`SELECT count(*)::int AS n FROM message_attachments WHERE message_id = $1`, [messageId])).rows[0].n as number;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'REQUIRE_VIRUS_SCAN']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AUDIO_TRANSCODER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });

const imageTpl = FAKE_TEMPLATES.find((t) => t.name === 'catalogo_imagen')!;
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  channelB = await connect(T.bob, '1090123456780', 'Soporte', '1234567890124');
  const f = fake();
  f.templates = [...FAKE_TEMPLATES, { ...imageTpl, externalId: 'tpl-video', name: 'promo_video', header: { format: 'video', text: null, examples: {}, mediaExampleUrl: null } }, { ...imageTpl, externalId: 'tpl-doc', name: 'lista_precios', header: { format: 'document', text: null, examples: {}, mediaExampleUrl: null } }];
  f.listed.length = 0;
  f.outbox.length = 0;
  await sync(T.alice, channelA);
  await sync(T.bob, channelB);
});

// ═════════════════════════════════════════════════════════════════════════════
describe('el catálogo dice qué plantillas llevan archivo', () => {
  it('imagen, video y documento aparecen con su formato y se pueden enviar desde el Inbox; `sendable` (campañas, automatizaciones, formularios) sigue en falso; las demás no cambian', async () => {
    const list = await catalog(channelA);
    for (const [name, format] of [['catalogo_imagen', 'image'], ['promo_video', 'video'], ['lista_precios', 'document']] as const) {
      expect(byName(list, name), name).toMatchObject({ header_media: format, sendable: false, inbox_sendable: true, inbox_unsupported_reason: null, default_media: null });
      expect(byName(list, name).unsupported_reason).toContain('en el encabezado');
    }
    expect(byName(list, 'bienvenida')).toMatchObject({ header_media: null, sendable: true, inbox_sendable: true });
    expect(byName(list, 'en_revision')).toMatchObject({ header_media: null, inbox_sendable: false, inbox_unsupported_reason: 'Meta todavía la está revisando' });
  });

  it('el servicio que usan campañas, automatizaciones, formularios y citas sigue rechazando las plantillas con archivo', async () => {
    const tpl = byName(await catalog(channelA), 'catalogo_imagen');
    const attempt = TenantContext.run({ organizationId: ORG_A }, () => app.get(Database).withTenant((tx) => app.get(TemplatesService, { strict: false }).getSendable(tx, channelA, tpl.id)));
    await expect(attempt).rejects.toMatchObject({ code: 'TEMPLATE_NOT_AVAILABLE' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('archivo por defecto: permisos, aislamiento y reglas', () => {
  it('sin sesión 401, la plataforma 403 y el asesor 403; A↔B: nadie toca la plantilla de otra empresa ni usa su archivo (404)', async () => {
    const tpl = byName(await catalog(channelA), 'catalogo_imagen');
    const a = await asset(T.alice, JPEG, 'image/jpeg', 'foto.jpg');
    for (const [m, token] of [['PUT', undefined], ['PUT', T.root], ['PUT', T.carol], ['DELETE', undefined], ['DELETE', T.root], ['DELETE', T.carol]] as const) {
      const r = await call(m, `/channels/${channelA}/templates/${tpl.id}/media`, token, m === 'PUT' ? { asset_id: a.id } : undefined);
      expect(r.status, `${m} ${token === undefined ? 'sin sesión' : token === T.root ? 'plataforma' : 'asesor'}`).toBe(token === undefined ? 401 : 403);
    }
    expect((await putMedia(T.bob, channelA, tpl.id, a.id)).status).toBe(404); // la conexión es de A
    expect((await delMedia(T.bob, channelA, tpl.id)).status).toBe(404);
    const tplB = byName(await catalog(channelB, T.bob), 'catalogo_imagen');
    expect((await putMedia(T.bob, channelB, tplB.id, a.id)).status).toBe(404); // el archivo es de A: B no lo ve
    expect((await putMedia(T.alice, channelA, tplB.id, a.id)).status).toBe(404); // la plantilla es de la conexión de B
    expect((await admin.query('SELECT count(*)::int AS n FROM message_template_media')).rows[0].n).toBe(0);
  });

  it('solo se elige un archivo que sirve: del formato del encabezado, vigente y marcado para asesores; una plantilla sin archivo en el encabezado no admite ninguno', async () => {
    const list = await catalog(channelA);
    const image = byName(list, 'catalogo_imagen');
    const doc = await asset(T.alice, PDF, 'application/pdf', 'precios.pdf');
    const photo = await asset(T.alice, JPEG, 'image/jpeg', 'foto.jpg');
    expect(await code(await putMedia(T.alice, channelA, image.id, doc.id))).toBe('TEMPLATE_MEDIA_MISMATCH'); // un PDF no es imagen
    expect(await code(await putMedia(T.alice, channelA, byName(list, 'promo_video').id, photo.id))).toBe('TEMPLATE_MEDIA_MISMATCH');
    expect(await code(await putMedia(T.alice, channelA, byName(list, 'bienvenida').id, photo.id))).toBe('TEMPLATE_NO_MEDIA_HEADER');
    await ok(await call('PATCH', `/library/assets/${photo.id}`, T.alice, { usable_by_advisors: false }));
    expect(await code(await putMedia(T.alice, channelA, image.id, photo.id))).toBe('LIBRARY_ASSET_NOT_FOR_ADVISORS');
    await ok(await call('PATCH', `/library/assets/${photo.id}`, T.alice, { usable_by_advisors: true }));
    await ok(await call('POST', `/library/assets/${photo.id}/archive`, T.alice));
    expect(await code(await putMedia(T.alice, channelA, image.id, photo.id))).toBe('LIBRARY_ASSET_ARCHIVED');
    expect((await putMedia(T.alice, channelA, image.id, '11111111-1111-4111-8111-111111111111')).status).toBe(404);
    expect((await admin.query('SELECT count(*)::int AS n FROM message_template_media')).rows[0].n).toBe(0);
  });

  it('elegirlo lo muestra en la plantilla, cambiarlo reemplaza, quitarlo lo borra (repetirlo no falla) y cada cambio queda auditado sin nombres', async () => {
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const one = await asset(T.alice, JPEG, 'image/jpeg', 'uno.jpg');
    const two = await asset(T.alice, Buffer.concat([JPEG, Buffer.from('2')]), 'image/jpeg', 'dos.jpg');
    expect(await ok<Tpl>(await putMedia(T.alice, channelA, image.id, one.id))).toMatchObject({ default_media: { asset_id: one.id, name: 'uno.jpg', format: 'image' } });
    expect(byName(await catalog(channelA), 'catalogo_imagen').default_media).toMatchObject({ asset_id: one.id });
    expect(await ok<Tpl>(await putMedia(T.alice, channelA, image.id, two.id))).toMatchObject({ default_media: { asset_id: two.id } });
    expect((await admin.query('SELECT count(*)::int AS n FROM message_template_media')).rows[0].n).toBe(1);
    expect(await ok<Tpl>(await delMedia(T.alice, channelA, image.id))).toMatchObject({ default_media: null });
    await ok(await delMedia(T.alice, channelA, image.id));
    expect(byName(await catalog(channelA), 'catalogo_imagen').default_media).toBeNull();
    const audit = (await admin.query(`SELECT old_value, new_value FROM audit_logs WHERE entity_type = 'message_template' AND field = 'default_media' ORDER BY at, id`)).rows as Array<{ old_value: unknown; new_value: unknown }>;
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain('uno.jpg');
  });

  it('si el archivo por defecto se archiva en la biblioteca deja de proponerse', async () => {
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const photo = await asset(T.alice, JPEG, 'image/jpeg', 'foto.jpg');
    await ok(await putMedia(T.alice, channelA, image.id, photo.id));
    await ok(await call('POST', `/library/assets/${photo.id}/archive`, T.alice));
    expect(byName(await catalog(channelA), 'catalogo_imagen').default_media).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('enviar una plantilla con archivo desde una conversación', () => {
  it('con un archivo subido: queda un mensaje de plantilla con su adjunto, sale a Meta con el archivo en el encabezado y el adjunto no se reutiliza', async () => {
    const conv = await mkConv();
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const att = await upload(T.carol, conv, JPEG, 'image/jpeg', 'oferta.jpg');
    const sent = await ok<{ id: string; kind: string }>(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: att.id }), 201);
    expect(sent.kind).toBe('template');
    expect(await linked(sent.id)).toBe(1);
    expect((await msgs(conv))[0]!.meta['template']).toMatchObject({ header_media: { format: 'image' } });
    await dispatch();
    const out = fake().outbox;
    expect(out).toHaveLength(1);
    expect(out[0]!.template).toMatchObject({ name: 'catalogo_imagen', headerMedia: { kind: 'image', mimeType: 'image/jpeg', size: JPEG.length } });
    expect((await msgs(conv))[0]).toMatchObject({ status: 'sent' });
    // el mismo adjunto no sirve para otro mensaje
    expect(await code(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: att.id }))).toBe('ATTACHMENT_ALREADY_SENT');
  });

  it('video y documento salen con su tipo; el documento lleva el nombre del archivo', async () => {
    const conv = await mkConv();
    const list = await catalog(channelA);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 1)]);
    const vid = await upload(T.carol, conv, mp4, 'video/mp4', 'demo.mp4');
    await ok(await sendTpl(T.carol, conv, { template_id: byName(list, 'promo_video').id, params: {}, header_attachment_id: vid.id }), 201);
    const doc = await upload(T.carol, conv, PDF, 'application/pdf', 'Precios.pdf');
    await ok(await sendTpl(T.carol, conv, { template_id: byName(list, 'lista_precios').id, params: {}, header_attachment_id: doc.id }), 201);
    await dispatch();
    expect(fake().outbox.map((o) => o.template?.headerMedia?.kind)).toEqual(['video', 'document']);
    expect(fake().outbox[1]!.template!.headerMedia!.filename).toBe('Precios.pdf');
  });

  it('sin archivo y sin archivo por defecto responde 400 TEMPLATE_MEDIA_REQUIRED y no queda nada en cola', async () => {
    const conv = await mkConv();
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const r = await sendTpl(T.carol, conv, { template_id: image.id, params: {} });
    expect(r.status).toBe(400);
    expect(await code(r)).toBe('TEMPLATE_MEDIA_REQUIRED');
    expect(await msgs(conv)).toEqual([]);
  });

  it('con archivo por defecto el asesor no tiene que elegir: se copia a un adjunto propio de la conversación y la biblioteca no se toca', async () => {
    const conv = await mkConv();
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const photo = await asset(T.alice, JPEG, 'image/jpeg', 'foto.jpg');
    await ok(await putMedia(T.alice, channelA, image.id, photo.id));
    const sent = await ok<{ id: string }>(await sendTpl(T.carol, conv, { template_id: image.id, params: {} }), 201);
    expect(await linked(sent.id)).toBe(1);
    await dispatch();
    expect(fake().outbox[0]!.template!.headerMedia).toMatchObject({ kind: 'image', size: JPEG.length });
    expect((await admin.query(`SELECT state FROM media_assets WHERE id = $1`, [photo.id])).rows[0].state).toBe('ready');
    // otro envío con el mismo archivo por defecto crea otro adjunto (la biblioteca es la fuente)
    await ok(await sendTpl(T.carol, conv, { template_id: image.id, params: {} }), 201);
    expect((await admin.query(`SELECT count(*)::int AS n FROM message_attachments WHERE conversation_id = $1 AND direction = 'out'`, [conv])).rows[0].n).toBe(2);
  });

  it('un archivo que no sirve se rechaza sin enviar: formato equivocado, de otra conversación, de otra empresa, o uno que la plantilla no pide', async () => {
    const conv = await mkConv();
    const other = await mkConv();
    const list = await catalog(channelA);
    const image = byName(list, 'catalogo_imagen');
    const pdf = await upload(T.carol, conv, PDF, 'application/pdf', 'precios.pdf');
    expect(await code(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: pdf.id }))).toBe('TEMPLATE_MEDIA_MISMATCH');
    const foreign = await upload(T.carol, other, JPEG, 'image/jpeg', 'foto.jpg');
    expect((await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: foreign.id })).status).toBe(404); // es de otra conversación
    const inB = await mkConv({ org: ORG_B, owner: IDS.bob });
    const attB = await upload(T.bob, inB, JPEG, 'image/jpeg', 'foto.jpg');
    expect((await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: attB.id })).status).toBe(404); // y de otra empresa
    const photo = await upload(T.carol, conv, JPEG, 'image/jpeg', 'foto.jpg');
    expect(await code(await sendTpl(T.carol, conv, { template_id: byName(list, 'bienvenida').id, params: {}, header_attachment_id: photo.id }))).toBe('TEMPLATE_MEDIA_NOT_USED');
    expect(await msgs(conv)).toEqual([]);
    expect(fake().outbox).toEqual([]);
  });

  it('se puede enviar fuera de las 24 h (es una plantilla) pero solo quien puede responder la conversación; A↔B: nadie envía en una conversación de otra empresa', async () => {
    const stale = await mkConv({ lastInbound: ago(48 * HOUR) });
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const att = await upload(T.carol, stale, JPEG, 'image/jpeg', 'foto.jpg');
    await ok(await sendTpl(T.carol, stale, { template_id: image.id, params: {}, header_attachment_id: att.id }), 201);
    const att2 = await upload(T.carol, stale, JPEG, 'image/jpeg', 'foto2.jpg');
    expect((await sendTpl(T.bob, stale, { template_id: image.id, params: {}, header_attachment_id: att2.id })).status).toBe(404);
    expect((await sendTpl(T.root, stale, { template_id: image.id, params: {}, header_attachment_id: att2.id })).status).toBe(403);
  });

  it('un adjunto infectado no se envía; y si el archivo se pierde del almacenamiento antes de salir, el mensaje queda fallido con su motivo (sin reintentar en bucle)', async () => {
    const conv = await mkConv();
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const infected = await upload(T.carol, conv, JPEG, 'image/jpeg', 'foto.jpg');
    await admin.query(`UPDATE message_attachments SET scan_status = 'infected', state = 'infected' WHERE id = $1`, [infected.id]);
    expect(await code(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: infected.id }))).toBe('ATTACHMENT_INFECTED');
    expect(await msgs(conv)).toEqual([]);
    // el archivo queda inservible entre el encolado y el envío: el despachador no lo manda y el mensaje falla con su motivo
    const att = await upload(T.carol, conv, JPEG, 'image/jpeg', 'foto2.jpg');
    const sent = await ok<{ id: string }>(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_attachment_id: att.id }), 201);
    fake().outbox.length = 0;
    await admin.query(`UPDATE messages SET status = 'queued', external_id = NULL, attempts = 0, next_attempt_at = now() WHERE id = $1`, [sent.id]);
    await admin.query(`UPDATE message_attachments SET state = 'failed' WHERE id = $1`, [att.id]);
    await dispatch();
    expect(fake().outbox).toEqual([]);
    expect((await msgs(conv)).find((m) => m.id === sent.id)).toMatchObject({ status: 'failed' });
  });
});

describe('archivo de la biblioteca elegido al enviar (header_asset_id)', () => {
  it('se copia a un adjunto propio y sale; no se combina con un archivo subido; hace falta ver la biblioteca; uno de otra empresa es 404', async () => {
    const conv = await mkConv();
    const image = byName(await catalog(channelA), 'catalogo_imagen');
    const photo = await asset(T.alice, JPEG, 'image/jpeg', 'foto.jpg');
    const sent = await ok<{ id: string }>(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_asset_id: photo.id }), 201);
    expect(await linked(sent.id)).toBe(1);
    await dispatch();
    expect(fake().outbox[0]!.template!.headerMedia).toMatchObject({ kind: 'image' });
    const att = await upload(T.carol, conv, JPEG, 'image/jpeg', 'otra.jpg');
    const both = await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_asset_id: photo.id, header_attachment_id: att.id });
    expect(both.status).toBe(400);
    const pdf = await asset(T.alice, PDF, 'application/pdf', 'precios.pdf');
    expect(await code(await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_asset_id: pdf.id }))).toBe('TEMPLATE_MEDIA_MISMATCH');
    const bPhoto = await asset(T.bob, JPEG, 'image/jpeg', 'foto-b.jpg');
    expect((await sendTpl(T.carol, conv, { template_id: image.id, params: {}, header_asset_id: bPhoto.id })).status).toBe(404);
  });
});
