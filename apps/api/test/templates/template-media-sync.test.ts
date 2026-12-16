// Enmienda ADR-86 (Tres mejoras · Parte 3) — Sincronizar como archivo por defecto el archivo de ejemplo que Meta ya tenía guardado al aprobar una plantilla con imagen, video o documento
// en el encabezado: así nadie tiene que volver a subir lo mismo que ya subió al crear la plantilla en Meta. Solo la conexión oficial (el adaptador necesita el token de la empresa).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_TEMPLATES, FAKE_WHATSAPP_TOKEN, FakeWhatsAppProvider, WHATSAPP_PROVIDER } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { LibraryModule } from '../../src/modules/library';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, InboxModule, LibraryModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = { platformOrg: '00000000-0000-4000-8000-0000000000f0', alice: 'a0000000-0000-4000-8000-00000000000a', root: 'f0000000-0000-4000-8000-0000000000f1' };
const KEY = randomBytes(32).toString('base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(600, 7)]);
const META_URL = 'https://scontent.whatsapp.net/v/t61.example/catalogo-imagen';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'root', string>;
let channelA = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE message_template_media, message_templates, media_assets, media_folders, audit_logs, member_permissions, whatsapp_accounts, channel_accounts, channel_routes, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email] of [[IDS.alice, 'alice@a.test'], [IDS.root, 'root@plat.test']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at) VALUES ($1,$2,$3,'active',now())`, [id, email, hash]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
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
const ok = async <X,>(r: Response, status = 200): Promise<X> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return json<X>(r);
};
async function connect(token: string, phoneId: string, name: string): Promise<string> {
  const r = await call('POST', '/channels', token, { name, waba_id: '1234567890123', phone_number_id: phoneId, access_token: FAKE_WHATSAPP_TOKEN });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

interface Tpl { id: string; name: string; default_media: { asset_id: string; name: string; format: string } | null }
interface TplList { items: Tpl[] }
interface Asset { id: string }

const fake = (): FakeWhatsAppProvider => app.get(WHATSAPP_PROVIDER, { strict: false }) as FakeWhatsAppProvider;
const catalog = async (token = T.alice): Promise<TplList> => ok<TplList>(await call('GET', `/channels/${channelA}/templates`, token));
const sync = async (token = T.alice): Promise<void> => { await ok(await call('POST', `/channels/${channelA}/templates/sync`, token)); };
const byName = (l: TplList, name: string): Tpl => l.items.find((t) => t.name === name)!;
const putMedia = (tpl: string, assetId: string) => call('PUT', `/channels/${channelA}/templates/${tpl}/media`, T.alice, { asset_id: assetId });
const delMedia = (tpl: string) => call('DELETE', `/channels/${channelA}/templates/${tpl}/media`, T.alice);
const asset = async (bytes: Buffer, mime: string, name: string): Promise<Asset> => {
  const r = await fetch(`${base}/library/assets`, { method: 'POST', headers: { 'content-type': mime, 'x-filename': encodeURIComponent(name), authorization: `Bearer ${T.alice}` }, body: bytes });
  expect(r.status, await r.clone().text()).toBe(201);
  return json<Asset>(r);
};
const mediaRow = async (templateId: string): Promise<{ source: string; asset_id: string } | null> =>
  (await admin.query(`SELECT source, asset_id FROM message_template_media WHERE template_id = $1`, [templateId])).rows[0] ?? null;
const autoSyncedAt = async (templateId: string): Promise<Date | null> => (await admin.query(`SELECT header_media_auto_synced_at FROM message_templates WHERE id = $1`, [templateId])).rows[0].header_media_auto_synced_at as Date | null;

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
/** Clona `catalogo_imagen` con una dirección de ejemplo de Meta (y, si se pide, otro nombre externo para no chocar con la de antes). */
const withExample = (url: string | null, externalId = 'tpl-img-ej') => ({ ...imageTpl, externalId, header: { ...imageTpl.header!, mediaExampleUrl: url } });

beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), root: await login('root@plat.test') };
  channelA = await connect(T.alice, '1090123456789', 'Ventas');
  const f = fake();
  f.media.clear();
  f.downloaded.length = 0;
});

// ═════════════════════════════════════════════════════════════════════════════
describe('sincronizar el archivo de ejemplo de Meta como archivo por defecto', () => {
  it('con dirección y archivo disponibles, la primera sincronización lo deja como archivo por defecto, auditado con origen `meta` y marcado `meta_sync`', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(META_URL)];
    f.media.set(META_URL, { bytes: JPEG, mimeType: 'image/jpeg' });
    await sync();
    expect(f.downloaded).toEqual([META_URL]);
    const tpl = byName(await catalog(), 'catalogo_imagen');
    expect(tpl.default_media).toMatchObject({ format: 'image', name: 'catalogo_imagen (ejemplo de Meta)' });
    const row = await mediaRow(tpl.id);
    expect(row).toMatchObject({ source: 'meta_sync', asset_id: tpl.default_media!.asset_id });
    expect(await autoSyncedAt(tpl.id)).not.toBeNull();
    const audit = (await admin.query(`SELECT source, new_value FROM audit_logs WHERE entity_type = 'message_template' AND entity_id = $1 AND field = 'default_media'`, [tpl.id])).rows as Array<{ source: string; new_value: { source?: string } }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.source).toBe('meta');
    expect(audit[0]!.new_value).toMatchObject({ source: 'meta_sync' });
  });

  it('se intenta como máximo una vez: cambiar el archivo a mano después no se deshace al volver a sincronizar, y ya no se vuelve a descargar', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(META_URL)];
    f.media.set(META_URL, { bytes: JPEG, mimeType: 'image/jpeg' });
    await sync();
    const tpl = byName(await catalog(), 'catalogo_imagen');
    const mine = await asset(Buffer.concat([JPEG, Buffer.from('2')]), 'image/jpeg', 'propio.jpg');
    await ok(await putMedia(tpl.id, mine.id));
    f.downloaded.length = 0;
    await sync(); // vuelve a sincronizar con Meta: la plantilla sigue igual, con la misma dirección de ejemplo
    expect(f.downloaded).toEqual([]); // ya se había resuelto (headerMediaAutoSyncedAt): ni se vuelve a mirar
    expect(byName(await catalog(), 'catalogo_imagen').default_media).toMatchObject({ asset_id: mine.id });
  });

  it('quitar el archivo por defecto después de la sincronización automática no hace que vuelva solo', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(META_URL)];
    f.media.set(META_URL, { bytes: JPEG, mimeType: 'image/jpeg' });
    await sync();
    const tpl = byName(await catalog(), 'catalogo_imagen');
    await ok(await delMedia(tpl.id));
    expect(byName(await catalog(), 'catalogo_imagen').default_media).toBeNull();
    await sync();
    expect(byName(await catalog(), 'catalogo_imagen').default_media).toBeNull();
  });

  it('si Meta todavía no entrega el archivo (o ya no existe), no se pone nada por ahora y se vuelve a intentar en la próxima sincronización', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(META_URL)]; // sin registrar el archivo en `f.media`: 404 de mentira
    await sync();
    let tpl = byName(await catalog(), 'catalogo_imagen');
    expect(tpl.default_media).toBeNull();
    expect(await autoSyncedAt(tpl.id)).toBeNull(); // no se da por vencido: se reintentará
    f.media.set(META_URL, { bytes: JPEG, mimeType: 'image/jpeg' }); // ahora Meta ya lo tiene
    await sync();
    tpl = byName(await catalog(), 'catalogo_imagen');
    expect(tpl.default_media).toMatchObject({ format: 'image' });
  });

  it('un archivo que no corresponde al formato del encabezado (Meta dio un PDF para un encabezado de imagen) no se usa ni se audita', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(META_URL)];
    f.media.set(META_URL, { bytes: PDF, mimeType: 'application/pdf' });
    await sync();
    const tpl = byName(await catalog(), 'catalogo_imagen');
    expect(tpl.default_media).toBeNull();
    expect(await mediaRow(tpl.id)).toBeNull();
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_logs WHERE entity_type = 'message_template'`)).rows[0].n).toBe(0);
  });

  it('sin dirección de ejemplo (Meta no la dio) no se intenta descargar nada', async () => {
    const f = fake();
    f.templates = [...FAKE_TEMPLATES.filter((t) => t.name !== 'catalogo_imagen'), withExample(null)];
    await sync();
    expect(f.downloaded).toEqual([]);
    expect(byName(await catalog(), 'catalogo_imagen').default_media).toBeNull();
  });
});
