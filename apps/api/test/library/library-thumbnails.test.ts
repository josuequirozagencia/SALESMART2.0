// Miniaturas de la Biblioteca (ADR-75, enmienda). Rutas cubiertas:
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { FakeThumbnailer, StorageGateway, THUMBNAILER } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { LibraryModule } from '../../src/modules/library';
import { LibraryThumbnailsService } from '../../src/modules/library/library-thumbnails.service';
import { OrganizationsModule } from '../../src/modules/organizations';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, LibraryModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
  root: 'f0000000-0000-4000-8000-0000000000f1', // Súper Admin
};

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE media_assets, media_folders, platform_audit, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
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

const JPEG = (n = 404, fill = 5) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n - 4, fill)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(600, 7)]);

interface Asset { id: string; name: string; description: string | null; kind: string; mime_type: string; size_bytes: number; folder_id: string | null; usable_by_advisors: boolean; usable_by_ai: boolean; state: string; scan_status: string; archived_at: string | null }
interface Folder { id: string; name: string; asset_count: number }
interface Listing { folders: Folder[]; items: Asset[]; next_cursor: string | null; usage: { used_bytes: number; quota_bytes: number; available_bytes: number; assets: number } | null; access: { manage: boolean }; storage_available: boolean }

const upload = (token: string | null, bytes: Buffer, mime: string, filename = 'archivo', query = '') =>
  fetch(`${base}/library/assets${query}`, { method: 'POST', headers: { 'content-type': mime, 'x-filename': encodeURIComponent(filename), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: bytes });
const upOk = async (token: string, bytes: Buffer, mime: string, filename = 'archivo', query = ''): Promise<Asset> => {
  const r = await upload(token, bytes, mime, filename, query);
  expect(r.status, await r.clone().text()).toBe(201);
  return json<Asset>(r);
};
const list = (token: string, query = '') => call('GET', `/library${query}`, token).then((r) => json<Listing>(r));
const storage = () => app.get(StorageGateway);
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org }, fn);

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'REQUIRE_VIRUS_SCAN', 'THUMBNAILER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', THUMBNAILER: 'fake' });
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
});


const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(16, 0), Buffer.from('mdat', 'latin1'), Buffer.alloc(300, 9)]);
const runThumbs = (org: string, now = new Date()): Promise<number> => inOrg(org, () => app.get(LibraryThumbnailsService).runDue(now));
const stateOf = async (id: string) => (await admin.query('SELECT thumbnail_state AS s, thumbnail_key AS k, thumbnail_attempts AS a FROM media_assets WHERE id = $1', [id])).rows[0] as { s: string; k: string | null; a: number };
const fake = () => app.get<FakeThumbnailer>(THUMBNAILER);
const urlOf = (token: string, id: string, variant = '') => call('GET', `/library/assets/${id}/url${variant}`, token);

describe('miniaturas de video y PDF', () => {
  it('subir deja el archivo usable y la miniatura pendiente; la tarea la genera y aparece has_thumbnail y la URL firmada', async () => {
    const img = await upOk(T.alice, JPEG(), 'image/jpeg', 'foto.jpg');
    const pdf = await upOk(T.alice, PDF, 'application/pdf', 'precios.pdf');
    const vid = await upOk(T.alice, MP4, 'video/mp4', 'demo.mp4');
    expect((await stateOf(img.id)).s).toBe('not_applicable');
    expect((await stateOf(pdf.id)).s).toBe('pending');
    expect((await stateOf(vid.id)).s).toBe('pending');
    expect((await list(T.alice)).items.every((i) => (i as Asset & { has_thumbnail: boolean }).has_thumbnail === false)).toBe(true);
    // el archivo ya se puede ver y enviar aunque no haya miniatura; la miniatura todavía no existe
    expect((await urlOf(T.alice, pdf.id)).status).toBe(200);
    expect((await urlOf(T.alice, pdf.id, '?variant=thumb')).status).toBe(404);
    expect(await runThumbs(ORG_A)).toBe(2);
    const s = await stateOf(pdf.id);
    expect(s).toMatchObject({ s: 'ready' });
    expect(s.k).toMatch(/^org\/[0-9a-f-]+\/library\/[0-9a-f-]+-thumb\.jpg$/);
    expect(fake().made.map((m) => m.kind).sort()).toEqual(['pdf', 'video']);
    const l = await list(T.alice);
    expect(l.items.filter((i) => (i as Asset & { has_thumbnail: boolean }).has_thumbnail).map((i) => i.id).sort()).toEqual([pdf.id, vid.id].sort());
    const r = await urlOf(T.alice, pdf.id, '?variant=thumb');
    expect(r.status).toBe(200);
    expect(await json<{ mime_type: string; kind: string }>(r)).toMatchObject({ mime_type: 'image/jpeg', kind: 'image' });
    const bytes = await storage().get(s.k!);
    expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8'); // un JPEG de verdad
    // las miniaturas no cuentan en el espacio de la empresa (derivadas)
    expect(l.usage!.used_bytes).toBe(JPEG().length + PDF.length + MP4.length);
  });

  it('un archivo ilegible falla tras 3 intentos con espera, nunca bloquea y se queda sin miniatura', async () => {
    const bad = await upOk(T.alice, Buffer.concat([PDF, Buffer.from('FAKE-BROKEN-THUMB')]), 'application/pdf', 'roto.pdf');
    const t0 = new Date();
    await runThumbs(ORG_A, t0);
    expect(await stateOf(bad.id)).toMatchObject({ s: 'pending', a: 1 });
    expect(await runThumbs(ORG_A, new Date(t0.getTime() + 1000))).toBe(0); // en espera
    await runThumbs(ORG_A, new Date(t0.getTime() + 2 * 60_000));
    await runThumbs(ORG_A, new Date(t0.getTime() + 20 * 60_000));
    expect(await stateOf(bad.id)).toMatchObject({ s: 'failed', k: null, a: 3 });
    expect((await urlOf(T.alice, bad.id)).status).toBe(200); // el archivo sigue usable
    expect((await urlOf(T.alice, bad.id, '?variant=thumb')).status).toBe(404);
    expect((await list(T.alice)).items.find((i) => i.id === bad.id)).toMatchObject({ has_thumbnail: false });
  });

  it('sin herramienta (no disponible) no gasta intentos y se reintenta cuando vuelve', async () => {
    const a = await upOk(T.alice, MP4, 'video/mp4', 'x.mp4');
    fake().down = true;
    const t0 = new Date();
    await runThumbs(ORG_A, t0);
    expect(await stateOf(a.id)).toMatchObject({ s: 'pending', a: 0 });
    fake().down = false;
    expect(await runThumbs(ORG_A, new Date(t0.getTime() + 11 * 60_000))).toBe(1);
    expect((await stateOf(a.id)).s).toBe('ready');
  });

  it('dos pasadas a la vez no repiten la misma miniatura', async () => {
    for (let i = 0; i < 3; i += 1) await upOk(T.alice, Buffer.concat([MP4, Buffer.from([i])]), 'video/mp4', `v${i}.mp4`);
    const before = fake().made.length;
    const [x, y] = await Promise.all([runThumbs(ORG_A), runThumbs(ORG_A)]);
    expect(x + y).toBe(3);
    expect(fake().made.length - before).toBe(3);
  });

  it('A↔B: la miniatura de otra empresa responde 404 y la tarea de A no toca lo de B; el asesor solo ve la de lo marcado para asesores', async () => {
    const a = await upOk(T.alice, PDF, 'application/pdf', 'a.pdf');
    const hidden = await upOk(T.alice, Buffer.concat([PDF, Buffer.from('2')]), 'application/pdf', 'interno.pdf');
    await call('PATCH', `/library/assets/${hidden.id}`, T.alice, { usable_by_advisors: false });
    const b = await upOk(T.bob, Buffer.concat([PDF, Buffer.from('b')]), 'application/pdf', 'b.pdf');
    expect(await runThumbs(ORG_A)).toBe(2);
    expect((await stateOf(b.id)).s).toBe('pending');
    expect((await urlOf(T.bob, a.id, '?variant=thumb')).status).toBe(404);
    expect((await urlOf(T.carol, a.id, '?variant=thumb')).status).toBe(200);
    expect((await urlOf(T.carol, hidden.id, '?variant=thumb')).status).toBe(404);
    expect(await runThumbs(ORG_B)).toBe(1);
    expect((await urlOf(T.bob, b.id, '?variant=thumb')).status).toBe(200);
  });
});

describe('migración 0186: relleno por empresa', () => {
  it('los videos y PDF que ya existían pasan a pendientes (en cada empresa) y lo demás no', async () => {
    const ins = (org: string, kind: string, mime: string, key: string) => admin.query(`INSERT INTO media_assets(id, organization_id, name, kind, mime_type, size_bytes, storage_key, checksum, scan_status) VALUES (gen_random_uuid(), $1, $2, $3, $4, 10, $5, 'x', 'clean')`, [org, key, kind, mime, `org/${org}/library/${key}`]);
    for (const org of [ORG_A, ORG_B]) {
      await ins(org, 'video', 'video/mp4', 'v'); await ins(org, 'document', 'application/pdf', 'p'); await ins(org, 'document', 'application/msword', 'w'); await ins(org, 'image', 'image/png', 'i');
    }
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sqlText = fs.readFileSync(path.join(process.cwd(), 'src/db/migrations/0186_biblioteca_miniaturas.sql'), 'utf8');
    const block = /DO \$\$[\s\S]*?END \$\$;/.exec(sqlText)![0];
    await admin.query(block);
    const r = (await admin.query(`SELECT organization_id AS o, name, thumbnail_state AS s FROM media_assets ORDER BY organization_id, name`)).rows as Array<{ o: string; name: string; s: string }>;
    for (const org of [ORG_A, ORG_B]) {
      const mine = Object.fromEntries(r.filter((x) => x.o === org).map((x) => [x.name, x.s]));
      expect(mine).toEqual({ i: 'not_applicable', p: 'pending', v: 'pending', w: 'not_applicable' });
    }
  });
});

