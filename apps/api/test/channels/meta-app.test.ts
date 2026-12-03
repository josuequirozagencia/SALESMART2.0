// ADR-80 (rebanada 80.1) — La app de Meta propia de cada empresa. Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/channels/meta/app
//   PUT /v1/channels/meta/app
//   POST /v1/channels/meta/app/verify-token
//   DELETE /v1/channels/meta/app
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import type { AppLogger } from '../../src/logger';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule, FAKE_APP_SECRET, FAKE_UNAVAILABLE_ID } from '../../src/modules/channels';
import { OrganizationsModule } from '../../src/modules/organizations';
import { CredentialVault, VaultOpenError } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { APP_LOGGER } from '../../src/tokens';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ChannelsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const AG1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // client_admin de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // client_admin de B
  dave: 'd0000000-0000-4000-8000-0000000000d4', // agencia (AG1), con acceso a A
  root: 'f0000000-0000-4000-8000-0000000000f1',
};
const KEY = randomBytes(32).toString('base64');
const APP_A = '1860900395067844';
const APP_B = '954020204445354';
const SECRET_A = `${FAKE_APP_SECRET}-AAAA-0001`;
const SECRET_B = `${FAKE_APP_SECRET}-BBBB-0002`;
const BASE_URL = 'https://app.ejemplo.test';

interface View {
  app_id: string; app_name: string | null; app_secret_last4: string | null; verify_token: string | null; webhook_path: string; webhook_url: string | null; verified_at: string | null; created_at: string; updated_at: string;
}
interface Got { app: View | null; vault: { available: boolean } }
interface Err { error: { code: string; message: string } }
interface Row { organization_id: string; app_id: string; credentials_sealed: string | null; key_version: number | null; app_secret_last4: string | null; verified_at: Date | null; removed_at: Date | null }

let admin: Client;
const apps: INestApplication[] = [];
let base = '';
let hash = '';
const logged: string[] = [];
const saved = { ...process.env };

async function start(env: Record<string, string | undefined>, captureLogs = false): Promise<string> {
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PROVIDER_CREDENTIALS_KEY', 'WHATSAPP_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: captureLogs ? 'trace' : 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: BASE_URL, MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake' });
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  delete process.env['DATABASE_URL_OWNER'];
  const app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  if (captureLogs) {
    // Todo lo que el registro estructurado escriba queda en `logged` en vez de salir por la consola
    const logger = app.get<AppLogger>(APP_LOGGER);
    const stream = (logger as unknown as Record<symbol, { write: (line: string) => boolean }>)[pino.symbols.streamSym]!;
    stream.write = (line: string) => { logged.push(line); return true; };
  }
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return `${await app.getUrl()}/v1`;
}

async function seed() {
  await admin.query('TRUNCATE meta_apps, meta_app_routes, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  const orgs: Array<[string, string, string]> = [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Jakilu Academy'], [ORG_B, 'client', 'Growth Consulting'], [AG1, 'agency', 'Agencia Uno']];
  for (const [id, kind, name] of orgs) await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  const users: Array<[string, string]> = [[IDS.alice, 'alice@a.test'], [IDS.carol, 'carol@a.test'], [IDS.bob, 'bob@b.test'], [IDS.dave, 'dave@agencia1.test'], [IDS.root, 'root@plat.test']];
  for (const [id, email] of users) await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at) VALUES ($1,$2,$3,'active',now())`, [id, email, hash]);
  const members: Array<[string, string, string, string | null]> = [[IDS.alice, ORG_A, 'client_admin', null], [IDS.carol, ORG_A, 'advisor', null], [IDS.bob, ORG_B, 'client_admin', null], [IDS.dave, AG1, 'agency', 'admin'], [IDS.dave, ORG_A, 'agency', 'admin'], [IDS.root, IDS.platformOrg, 'super_admin', null]];
  for (const [u, o, r, lv] of members) await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role,access_level) VALUES (gen_random_uuid(),$1,$2,$3,$4)`, [u, o, r, lv]);
}

const json = async <T,>(r: Response): Promise<T> => (await r.json()) as T;
const callAt = (b: string, method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${b}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const call = (method: string, path: string, token?: string, body?: unknown) => callAt(base, method, path, token, body);
async function loginAt(b: string, email: string): Promise<string> {
  const r = await callAt(b, 'POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
let T: Record<'alice' | 'carol' | 'bob' | 'dave' | 'root', string>;
const code = async (r: Response): Promise<string> => (await json<Err>(r)).error.code;
const ok = async <X,>(r: Response, status = 200): Promise<X> => {
  expect(r.status, JSON.stringify(await r.clone().json().catch(() => null))).toBe(status);
  return json<X>(r);
};
const get = async (t: string): Promise<Got> => ok<Got>(await call('GET', '/channels/meta/app', t));
const put = (t: string, appId: string, secret: string) => call('PUT', '/channels/meta/app', t, { app_id: appId, app_secret: secret });
const configure = async (t: string, appId = APP_A, secret = SECRET_A): Promise<View> => ok<View>(await put(t, appId, secret));
const rows = async (org: string) => (await admin.query<Row>('SELECT organization_id, app_id, credentials_sealed, key_version, app_secret_last4, verified_at, removed_at FROM meta_apps WHERE organization_id = $1 ORDER BY created_at, id', [org])).rows;
const routeIds = async (org: string) => (await admin.query('SELECT id FROM meta_app_routes WHERE organization_id = $1', [org])).rows.map((r: { id: string }) => r.id);
const audits = async (org: string) => (await admin.query(`SELECT field, old_value, new_value, source FROM audit_logs WHERE organization_id = $1 AND entity_type = 'meta_app' ORDER BY at, id`, [org])).rows as Array<{ field: string; old_value: unknown; new_value: unknown; source: string }>;
const vault = CredentialVault.fromConfig({ current: { version: 1, key: KEY }, previous: undefined })!;
const ENDPOINTS = [['GET', '/channels/meta/app'], ['PUT', '/channels/meta/app'], ['POST', '/channels/meta/app/verify-token'], ['DELETE', '/channels/meta/app']] as const;
const bodyFor = (m: string) => (m === 'PUT' ? { app_id: APP_A, app_secret: SECRET_A } : undefined);

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  base = await start({ PROVIDER_CREDENTIALS_KEY: KEY }, true);
});
afterAll(async () => { for (const a of apps) await a.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await loginAt(base, 'alice@a.test'), carol: await loginAt(base, 'carol@a.test'), bob: await loginAt(base, 'bob@b.test'), dave: await loginAt(base, 'dave@agencia1.test'), root: await loginAt(base, 'root@plat.test') };
  logged.length = 0;
});

describe('configurar la app propia', () => {
  it('sin configurar no hay app; al guardar se comprueba contra Meta, se cifra y devuelve la dirección y el token para pegar, nunca el secreto', async () => {
    expect(await get(T.alice)).toEqual({ app: null, vault: { available: true } });
    const r = await put(T.alice, APP_A, SECRET_A);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const text = await r.clone().text();
    const v = await ok<View>(r);
    expect(v).toMatchObject({ app_id: APP_A, app_name: 'App de prueba 7844', app_secret_last4: '0001', verified_at: null });
    expect(v.verify_token).toMatch(/^ssv_[A-Za-z0-9_-]{43}$/);
    const [route] = await routeIds(ORG_A);
    expect(v.webhook_path).toBe(`/v1/channels/meta/webhook/${route}`);
    expect(v.webhook_url).toBe(`${BASE_URL}/v1/channels/meta/webhook/${route}`);
    expect(text).not.toContain(SECRET_A);
    expect(JSON.stringify(await get(T.alice))).not.toContain(SECRET_A);

    // En la base, los dos secretos solo existen cifrados y atados a la empresa
    const [row] = await rows(ORG_A);
    expect(row!.credentials_sealed).not.toContain(SECRET_A);
    expect(row!.credentials_sealed).not.toContain(v.verify_token!);
    expect(vault.open(row!.credentials_sealed!, `wa-app/${ORG_A}`)).toEqual({ app_secret: SECRET_A, verify_token: v.verify_token });
    expect(() => vault.open(row!.credentials_sealed!, `wa-app/${ORG_B}`)).toThrow(VaultOpenError);
    expect(row!.app_secret_last4).toBe('0001');

    // Ni la auditoría ni los registros llevan el secreto o el token
    const a = await audits(ORG_A);
    expect(a).toEqual([{ field: 'created', old_value: null, new_value: { app_id: APP_A }, source: 'manual' }]);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(SECRET_A);
      expect(line).not.toContain(v.verify_token!);
    }
  });

  it('cambiar el secreto conserva la dirección, el token y la verificación; cambiar de app borra la verificación', async () => {
    const first = await configure(T.alice);
    await admin.query('UPDATE meta_apps SET verified_at = now() WHERE organization_id = $1', [ORG_A]);
    const rotated = await configure(T.alice, APP_A, `${FAKE_APP_SECRET}-nuevo-9999`);
    expect(rotated.verify_token).toBe(first.verify_token);
    expect(rotated.webhook_path).toBe(first.webhook_path);
    expect(rotated.app_secret_last4).toBe('9999');
    expect(rotated.verified_at).not.toBeNull();
    const other = await configure(T.alice, APP_B, SECRET_B);
    expect(other).toMatchObject({ app_id: APP_B, verify_token: first.verify_token, webhook_path: first.webhook_path, verified_at: null });
    expect(await rows(ORG_A)).toHaveLength(1);
    const a = await audits(ORG_A);
    expect(a.map((x) => x.field)).toEqual(['created', 'secret_saved', 'app_id', 'secret_saved']);
    expect(a.find((x) => x.field === 'app_id')).toMatchObject({ old_value: APP_A, new_value: APP_B });
    expect(JSON.stringify(a)).not.toContain(FAKE_APP_SECRET);
  });

  it('un par que Meta no acepta no se guarda (400); si Meta no responde, 503; los formatos inválidos son 400', async () => {
    const bad = await put(T.alice, APP_A, 'secreto-equivocado-123456');
    expect(bad.status).toBe(400);
    const text = await bad.clone().text();
    expect(await code(bad)).toBe('META_APP_INVALID');
    expect(text).not.toContain('secreto-equivocado');
    const down = await put(T.alice, FAKE_UNAVAILABLE_ID, SECRET_A);
    expect(down.status).toBe(503);
    expect(await code(down)).toBe('CHANNEL_PROVIDER_UNAVAILABLE');
    for (const b of [{ app_id: 'abc', app_secret: SECRET_A }, { app_id: APP_A, app_secret: 'corto' }, { app_id: APP_A, app_secret: 'con espacios dentro del secreto' }, { app_id: APP_A }, { app_id: APP_A, app_secret: SECRET_A, verify_token: 'mio' }]) {
      expect((await call('PUT', '/channels/meta/app', T.alice, b)).status, JSON.stringify(b)).toBe(400);
    }
    expect(await rows(ORG_A)).toEqual([]);
    expect((await get(T.alice)).app).toBeNull();
  });

  it('regenerar el token de verificación: token nuevo, misma dirección, sin verificación; el secreto se conserva', async () => {
    const first = await configure(T.alice);
    await admin.query('UPDATE meta_apps SET verified_at = now() WHERE organization_id = $1', [ORG_A]);
    const next = await ok<View>(await call('POST', '/channels/meta/app/verify-token', T.alice));
    expect(next.verify_token).not.toBe(first.verify_token);
    expect(next.verify_token).toMatch(/^ssv_/);
    expect(next.webhook_path).toBe(first.webhook_path);
    expect(next.verified_at).toBeNull();
    const [row] = await rows(ORG_A);
    expect(vault.open(row!.credentials_sealed!, `wa-app/${ORG_A}`)).toEqual({ app_secret: SECRET_A, verify_token: next.verify_token });
    // La auditoría anota quién y cuándo; al ser un campo «token», su valor además queda oculto
    expect((await audits(ORG_A)).at(-1)).toMatchObject({ field: 'verify_token_regenerated', new_value: { redacted: true }, source: 'manual' });
    expect(JSON.stringify(await audits(ORG_A))).not.toContain(next.verify_token!);
  });

  it('quitar la app borra sus credenciales y deja la fila como historia; volver a configurarla conserva la dirección y estrena token', async () => {
    const first = await configure(T.alice);
    expect(await ok(await call('DELETE', '/channels/meta/app', T.alice))).toEqual({ removed: true });
    expect((await get(T.alice)).app).toBeNull();
    const [gone] = await rows(ORG_A);
    expect(gone).toMatchObject({ credentials_sealed: null, key_version: null, app_secret_last4: null });
    expect(gone!.removed_at).not.toBeNull();
    expect((await call('DELETE', '/channels/meta/app', T.alice)).status).toBe(404);
    expect((await call('POST', '/channels/meta/app/verify-token', T.alice)).status).toBe(404);
    const again = await configure(T.alice);
    expect(again.webhook_path).toBe(first.webhook_path);
    expect(again.verify_token).not.toBe(first.verify_token);
    expect(await rows(ORG_A)).toHaveLength(2);
    expect(await routeIds(ORG_A)).toHaveLength(1);
  });

  it('dos altas a la vez dejan una sola app vigente y una sola dirección', async () => {
    const rs = await Promise.all([put(T.alice, APP_A, SECRET_A), put(T.alice, APP_A, SECRET_A), put(T.alice, APP_A, SECRET_A)]);
    for (const r of rs) expect([200, 409], JSON.stringify(await r.clone().json())).toContain(r.status);
    expect(rs.some((r) => r.status === 200)).toBe(true);
    expect((await rows(ORG_A)).filter((r) => r.removed_at === null)).toHaveLength(1);
    expect(await routeIds(ORG_A)).toHaveLength(1);
  });

  it('sin la clave maestra del servidor no se guarda nada (503), y la consulta lo avisa', async () => {
    const b = await start({});
    const token = await loginAt(b, 'alice@a.test');
    const r = await callAt(b, 'PUT', '/channels/meta/app', token, { app_id: APP_A, app_secret: SECRET_A });
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('CHANNEL_VAULT_UNAVAILABLE');
    expect(await ok(await callAt(b, 'GET', '/channels/meta/app', token))).toEqual({ app: null, vault: { available: false } });
    expect(await rows(ORG_A)).toEqual([]);
    expect(await routeIds(ORG_A)).toEqual([]);
  });
});

describe('permisos y aislamiento A↔B', () => {
  it('sin sesión 401; asesor y Súper Admin sin contexto 403', async () => {
    for (const [m, p] of ENDPOINTS) {
      expect((await call(m, p, undefined, bodyFor(m))).status, `${m} ${p} sin sesión`).toBe(401);
      expect((await call(m, p, T.carol, bodyFor(m))).status, `${m} ${p} asesor`).toBe(403);
      expect((await call(m, p, T.root, bodyFor(m))).status, `${m} ${p} plataforma`).toBe(403);
    }
    expect(await rows(ORG_A)).toEqual([]);
  });

  it('una agencia con nivel administrador puede; en «lectura» no', async () => {
    expect((await call('POST', '/context/switch', T.dave, { target: ORG_A })).status).toBe(200);
    await configure(T.dave);
    expect(await rows(ORG_A)).toHaveLength(1);
    await admin.query(`UPDATE organization_members SET access_level = 'read' WHERE user_id = $1 AND organization_id = $2`, [IDS.dave, ORG_A]);
    for (const [m, p] of ENDPOINTS) expect((await call(m, p, T.dave, bodyFor(m))).status, `${m} ${p} lectura`).toBe(403);
  });

  it('GET /v1/channels/meta/app, PUT /v1/channels/meta/app, POST /v1/channels/meta/app/verify-token y DELETE /v1/channels/meta/app: B no ve ni toca la app de A', async () => {
    const a = await configure(T.alice);
    expect((await get(T.bob)).app).toBeNull();
    expect((await call('POST', '/channels/meta/app/verify-token', T.bob)).status).toBe(404);
    expect((await call('DELETE', '/channels/meta/app', T.bob)).status).toBe(404);
    const b = await configure(T.bob, APP_B, SECRET_B);
    expect(b.webhook_path).not.toBe(a.webhook_path);
    expect(b.verify_token).not.toBe(a.verify_token);
    await ok(await call('POST', '/channels/meta/app/verify-token', T.bob));
    await ok(await call('DELETE', '/channels/meta/app', T.bob));
    expect((await get(T.alice)).app).toEqual(a);
    expect((await audits(ORG_B)).map((x) => x.field)).toEqual(['created', 'verify_token_regenerated', 'removed']);
    expect((await audits(ORG_A)).map((x) => x.field)).toEqual(['created']);
  });

  it('la base de datos tampoco deja cruzar: con el contexto de B no se ven filas de A, y la dirección no es legible por el rol de la aplicación', async () => {
    await configure(T.alice);
    const rw = new Client({ connectionString: info.rwUrl });
    await rw.connect();
    try {
      await rw.query('BEGIN');
      await rw.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_B]);
      expect((await rw.query('SELECT count(*)::int AS n FROM meta_apps')).rows[0].n).toBe(0);
      await rw.query('ROLLBACK');
      await expect(rw.query('SELECT * FROM meta_app_routes')).rejects.toThrow(/permission denied/);
      await expect(rw.query('DELETE FROM meta_apps')).rejects.toThrow(/permission denied/);
    } finally {
      await rw.end();
    }
  });
});
