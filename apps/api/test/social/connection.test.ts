// ADR-82 82.1 — Conectar y desconectar las cuentas de Facebook, Instagram y WhatsApp de cada empresa por Zernio. Rutas cubiertas (el registro de endpoints exige que este archivo escriba cada una tal cual):
//   GET /v1/social/accounts
//   POST /v1/social/connect
//   POST /v1/social/refresh
//   DELETE /v1/social/accounts/:id
//   GET /v1/integrations/zernio/connect/callback  (pública: valida el `state` firmado antes de hacer nada)
//   PUT /v1/platform/companies/:id/social-limit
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
import { OrganizationsModule } from '../../src/modules/organizations';
import { FakeSocialProvider, SOCIAL_PROVIDER, SocialConnectionService, SocialModule, type SocialOverview } from '../../src/modules/social';
import { connectStateKey, signConnectState } from '../../src/modules/social/connect-state';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, SocialModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  root: 'd0000000-0000-4000-8000-0000000000d0', // super_admin
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const KEY = randomBytes(32).toString('base64');
const FRONT = 'https://app.ejemplo.test';
const RETURN = `${FRONT}/settings/connections`;
const API_KEY = 'sk_clave-de-plataforma-de-prueba-0001';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let fake: FakeSocialProvider;
let T: Record<'alice' | 'carol' | 'bob' | 'root', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE social_routes, social_accounts, social_profiles, provider_credentials, provider_selection, platform_audit, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', 'Raíz']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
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

/** El Súper Admin carga la clave de Zernio y la pone en uso, por la API. */
async function configurePlatform(): Promise<void> {
  expect((await call('PUT', '/platform/providers/social_messaging/zernio/credentials', T.root, { values: { api_key: API_KEY } })).status).toBe(200);
  expect((await call('PUT', '/platform/providers/social_messaging/active', T.root, { provider: 'zernio' })).status).toBe(200);
}

const overview = async (token: string): Promise<SocialOverview> => {
  const r = await call('GET', '/social/accounts', token);
  expect(r.status).toBe(200);
  return json<SocialOverview>(r);
};

/** Pide conectar y devuelve la dirección de autorización que armó el servidor. */
async function startConnect(token: string, body: Record<string, unknown>): Promise<string> {
  const r = await call('POST', '/social/connect', token, body);
  expect(r.status, JSON.stringify(body)).toBe(200);
  return (await json<{ url: string }>(r)).url;
}

/** Lo que hace el navegador cuando vuelve de autorizar: llama a nuestra ruta pública y se queda con a dónde lo mandamos. */
async function back(redirect: URL): Promise<{ status: number; location: string; cache: string | null; referrer: string | null }> {
  const r = await fetch(`${base}${redirect.pathname.replace('/v1', '')}${redirect.search}`, { redirect: 'manual' });
  return { status: r.status, location: r.headers.get('location') ?? '', cache: r.headers.get('cache-control'), referrer: r.headers.get('referrer-policy') };
}

async function connect(token: string, platform: 'facebook' | 'instagram' | 'whatsapp' = 'facebook', who: Parameters<FakeSocialProvider['authorize']>[1] = {}): Promise<{ accountId: string; result: string }> {
  const url = await startConnect(token, { platform });
  const { accountId, redirect } = fake.authorize(url, who);
  const r = await back(redirect);
  return { accountId, result: new URL(r.location).searchParams.get('social')! };
}

const routes = async () => (await admin.query(`SELECT external_account_id, organization_id, platform, active FROM social_routes ORDER BY created_at, external_account_id`)).rows as Array<{ external_account_id: string; organization_id: string; platform: string; active: boolean }>;
const accountsIn = async (org: string) => (await admin.query(`SELECT * FROM social_accounts WHERE organization_id = $1 ORDER BY created_at, id`, [org])).rows as Array<Record<string, unknown>>;
const auditText = async () => JSON.stringify((await admin.query(`SELECT * FROM audit_logs`)).rows);
const disconnects = () => fake.calls.filter((c) => c.op === 'disconnectAccount').map((c) => c.detail['accountId']);

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER', 'ZERNIO_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: FRONT, MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', ZERNIO_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  fake = app.get<FakeSocialProvider>(SOCIAL_PROVIDER);
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  fake.reset();
  // La clave de la plataforma se guarda 30 s en memoria: cada prueba empieza sin ella
  const { PlatformCredentialsReader } = await import('../../src/modules/platform');
  app.get(PlatformCredentialsReader).invalidate();
});

describe('Zernio · permisos y disponibilidad', () => {
  it('sin sesión 401; un asesor no ve ni cambia nada (403)', async () => {
    const all: Array<[string, string, unknown?]> = [['GET', '/social/accounts'], ['POST', '/social/connect', { platform: 'facebook' }], ['POST', '/social/refresh'], ['DELETE', '/social/accounts/01890000-0000-7000-8000-000000000001']];
    for (const [m, p, b] of all) {
      expect((await call(m, p, undefined, b)).status, `${m} ${p} sin sesión`).toBe(401);
      expect((await call(m, p, T.carol, b)).status, `${m} ${p} asesora`).toBe(403);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('sin la clave de la plataforma no se puede conectar: lo dice con 503 y no habla con el proveedor', async () => {
    expect(await overview(T.alice)).toMatchObject({ available: false, unavailable_reason: 'platform_credentials', limit: 3, used: 0, accounts: [] });
    const r = await call('POST', '/social/connect', T.alice, { platform: 'facebook' });
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('SOCIAL_NOT_AVAILABLE');
    expect(fake.calls).toHaveLength(0);
  });

  it('solo acepta las tres redes (TikTok no) y el tipo de alta solo en WhatsApp', async () => {
    await configurePlatform();
    for (const body of [{ platform: 'tiktok' }, { platform: 'facebook', whatsapp_onboarding: 'api' }, { platform: 'facebook', extra: 1 }, {}]) {
      expect((await call('POST', '/social/connect', T.alice, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe('Zernio · conectar', () => {
  it('crea un perfil opaco, manda a autorizar y al volver anota la cuenta; la clave y el nombre de la empresa no se filtran', async () => {
    await configurePlatform();
    const url = await startConnect(T.alice, { platform: 'facebook' });
    const profile = (await admin.query(`SELECT * FROM social_profiles`)).rows[0] as { id: string; organization_id: string; zernio_profile_id: string };
    expect(profile.organization_id).toBe(ORG_A);
    const created = fake.calls.find((c) => c.op === 'createProfile')!;
    expect(created).toMatchObject({ apiKey: API_KEY, detail: { externalId: profile.id, name: `ss-${profile.id}` } });
    const redirectUrl = new URL(new URL(url).searchParams.get('redirect_url')!);
    expect(redirectUrl.origin + redirectUrl.pathname).toBe(`${FRONT}/v1/integrations/zernio/connect/callback`);
    expect(redirectUrl.searchParams.get('ss_state')).toBeTruthy();
    expect(url).not.toContain(API_KEY);

    const { accountId, redirect } = fake.authorize(url, { username: 'barberia.norte', platformUserId: 'page-100' });
    const r = await back(redirect);
    expect(r).toMatchObject({ status: 302, location: `${RETURN}?social=connected&platform=facebook`, cache: 'no-store', referrer: 'no-referrer' });
    const v = await overview(T.alice);
    expect(v).toMatchObject({ available: true, used: 1, accounts: [{ platform: 'facebook', username: 'barberia.norte', status: 'connected' }] });
    expect(JSON.stringify(v)).not.toContain(API_KEY);
    expect(await routes()).toEqual([{ external_account_id: accountId, organization_id: ORG_A, platform: 'facebook', active: true }]);
    const audit = await auditText();
    expect(audit).toContain('facebook:connected');
    expect(audit).not.toContain(API_KEY);
    expect(await (await call('GET', '/platform/providers', T.root)).text()).not.toContain(API_KEY);
  });

  it('una red por perfil: la segunda cuenta de Facebook usa otro perfil y la de Instagram reutiliza el primero', async () => {
    await configurePlatform();
    await connect(T.alice, 'facebook');
    await connect(T.alice, 'facebook');
    await connect(T.alice, 'instagram');
    expect((await admin.query(`SELECT count(*)::int AS n FROM social_profiles`)).rows[0].n).toBe(2);
    expect((await overview(T.alice)).used).toBe(3);
  });

  it('un intento que no se termina no deja perfiles de sobra: el siguiente reutiliza el vacío', async () => {
    await configurePlatform();
    await startConnect(T.alice, { platform: 'whatsapp' });
    await startConnect(T.alice, { platform: 'whatsapp', whatsapp_onboarding: 'api' });
    expect(fake.profiles.size).toBe(1);
    expect(fake.calls.filter((c) => c.op === 'connectUrl').map((c) => c.detail['whatsappOnboarding'])).toEqual([undefined, 'api']);
  });

  it('el regreso se rechaza sin nuestro state firmado y vigente, si la persona canceló o si el proveedor no lista la cuenta en ESE perfil', async () => {
    await configurePlatform();
    const url = await startConnect(T.alice, { platform: 'facebook' });
    const { redirect } = fake.authorize(url);
    const at = async (change: (u: URL) => void): Promise<string> => {
      const u = new URL(redirect);
      change(u);
      return new URL((await back(u)).location).searchParams.get('social')!;
    };
    expect(await at((u) => u.searchParams.delete('ss_state'))).toBe('invalid');
    expect(await at((u) => u.searchParams.set('ss_state', 'forjado.xxx'))).toBe('invalid');
    expect(await at((u) => u.searchParams.set('accountId', 'cuenta-inventada'))).toBe('mismatch');
    expect(await at((u) => u.searchParams.set('profileId', 'otro-perfil'))).toBe('mismatch');
    expect(await at((u) => u.searchParams.delete('accountId'))).toBe('mismatch');
    const expired = signConnectState(connectStateKey(KEY), { o: ORG_A, u: IDS.alice, p: (await admin.query(`SELECT id FROM social_profiles`)).rows[0].id as string, f: 'facebook', e: Date.now() - 1000 });
    expect(await at((u) => u.searchParams.set('ss_state', expired))).toBe('invalid');
    expect(new URL((await back(fake.deny(url))).location).searchParams.get('social')).toBe('denied');
    expect(new URL((await back(fake.deny(url, 'whatsapp_number_already_connected'))).location).searchParams.get('social')).toBe('in_use');
    expect(await accountsIn(ORG_A)).toHaveLength(0);
    expect(await routes()).toHaveLength(0);
  });

  it('si el proveedor falla al volver no se anota nada', async () => {
    await configurePlatform();
    const url = await startConnect(T.alice, { platform: 'facebook' });
    const { redirect } = fake.authorize(url);
    fake.failNext = 'unavailable';
    expect(new URL((await back(redirect)).location).searchParams.get('social')).toBe('error');
    expect(await accountsIn(ORG_A)).toHaveLength(0);
    expect(new URL((await back(redirect)).location).searchParams.get('social')).toBe('connected'); // se puede reintentar
  });
});

describe('Zernio · tope por empresa', () => {
  it('solo el Súper Admin lo cambia; sale en la lista de empresas', async () => {
    expect((await call('PUT', `/platform/companies/${ORG_A}/social-limit`, T.alice, { social_account_limit: 9 })).status).toBe(403);
    expect((await call('PUT', `/platform/companies/${ORG_A}/social-limit`, T.root, { social_account_limit: 51 })).status).toBe(400);
    expect((await call('PUT', `/platform/companies/${ORG_A}/social-limit`, T.root, { social_account_limit: 1 })).status).toBe(200);
    const list = await json<{ items: Array<{ id: string; social_account_limit: number }> }>(await call('GET', '/platform/companies', T.root));
    expect(list.items.find((c) => c.id === ORG_A)!.social_account_limit).toBe(1);
    expect(list.items.find((c) => c.id === ORG_B)!.social_account_limit).toBe(3);
    expect((await admin.query(`SELECT count(*)::int AS n FROM platform_audit WHERE action = 'company.social_limit_changed'`)).rows[0].n).toBe(1);
  });

  it('al tope no se empieza otra; y dos autorizaciones a la vez no lo pasan: la que sobra se desconecta en el proveedor', async () => {
    await configurePlatform();
    await call('PUT', `/platform/companies/${ORG_A}/social-limit`, T.root, { social_account_limit: 1 });
    const one = await startConnect(T.alice, { platform: 'facebook' });
    const two = await startConnect(T.alice, { platform: 'instagram' });
    const first = fake.authorize(one);
    const second = fake.authorize(two);
    expect(new URL((await back(first.redirect)).location).searchParams.get('social')).toBe('connected');
    expect(new URL((await back(second.redirect)).location).searchParams.get('social')).toBe('limit');
    expect(disconnects()).toEqual([second.accountId]);
    expect((await overview(T.alice)).used).toBe(1);
    const r = await call('POST', '/social/connect', T.alice, { platform: 'whatsapp' });
    expect(r.status).toBe(409);
    expect(await code(r)).toBe('SOCIAL_ACCOUNT_LIMIT');
  });
});

describe('Zernio · aislamiento A↔B', () => {
  it('B no ve, no desconecta, no reconecta ni refresca las cuentas de A', async () => {
    await configurePlatform();
    await connect(T.alice, 'facebook');
    const [mine] = (await overview(T.alice)).accounts;
    expect((await overview(T.bob)).accounts).toEqual([]);
    expect((await call('DELETE', `/social/accounts/${mine!.id}`, T.bob)).status).toBe(404);
    expect((await call('POST', '/social/connect', T.bob, { platform: 'facebook', account_id: mine!.id })).status).toBe(404);
    fake.calls.length = 0;
    expect((await call('POST', '/social/refresh', T.bob)).status).toBe(200);
    expect(fake.calls).toHaveLength(0); // B no tiene perfiles: no se pregunta por los de A
    expect((await overview(T.alice)).used).toBe(1);
    expect((await routes())[0]).toMatchObject({ organization_id: ORG_A, active: true });
  });

  it('un state de A que apunta a un perfil de B no sirve', async () => {
    await configurePlatform();
    const urlB = await startConnect(T.bob, { platform: 'facebook' });
    const { redirect } = fake.authorize(urlB);
    const profileB = (await admin.query(`SELECT id FROM social_profiles WHERE organization_id = $1`, [ORG_B])).rows[0].id as string;
    redirect.searchParams.set('ss_state', signConnectState(connectStateKey(KEY), { o: ORG_A, u: IDS.alice, p: profileB, f: 'facebook', e: Date.now() + 60_000 }));
    expect(new URL((await back(redirect)).location).searchParams.get('social')).toBe('invalid');
    expect(await routes()).toHaveLength(0);
  });

  it('una misma página no queda activa en dos empresas; la de A no se toca', async () => {
    await configurePlatform();
    const a = await connect(T.alice, 'facebook', { platformUserId: 'page-compartida' });
    const b = await connect(T.bob, 'facebook', { platformUserId: 'page-compartida' });
    expect(b.result).toBe('in_use');
    expect(disconnects()).toEqual([b.accountId]); // solo la que B acababa de autorizar
    expect((await overview(T.bob)).accounts).toEqual([]);
    expect(await routes()).toEqual([{ external_account_id: a.accountId, organization_id: ORG_A, platform: 'facebook', active: true }]);
  });

  it('si el proveedor entrega a B el MISMO identificador de cuenta, no se acepta ni se desconecta (sería la de A)', async () => {
    await configurePlatform();
    const a = await connect(T.alice, 'facebook', { platformUserId: 'page-a' });
    const b = await connect(T.bob, 'facebook', { accountId: a.accountId, platformUserId: 'page-a' });
    expect(b.result).toBe('in_use');
    expect(disconnects()).toEqual([]);
    expect((await routes())[0]).toMatchObject({ organization_id: ORG_A, active: true });
  });
});

describe('Zernio · estado, reconectar y desconectar', () => {
  it('desconectar avisa al proveedor, deja la cuenta fuera y libera la página para otra empresa; repetirlo no falla', async () => {
    await configurePlatform();
    const a = await connect(T.alice, 'facebook', { platformUserId: 'page-100' });
    const [mine] = (await overview(T.alice)).accounts;
    const r = await call('DELETE', `/social/accounts/${mine!.id}`, T.alice);
    expect(r.status).toBe(200);
    expect(await json<SocialOverview>(r)).toMatchObject({ used: 0, accounts: [] });
    expect(disconnects()).toEqual([a.accountId]);
    expect((await accountsIn(ORG_A))[0]).toMatchObject({ status: 'disconnected' });
    expect((await routes())[0]).toMatchObject({ active: false });
    expect((await call('DELETE', `/social/accounts/${mine!.id}`, T.alice)).status).toBe(200);
    expect(disconnects()).toHaveLength(1);
    expect((await connect(T.bob, 'facebook', { platformUserId: 'page-100' })).result).toBe('connected');
  });

  it('si el proveedor no responde, la cuenta sigue conectada y se puede reintentar', async () => {
    await configurePlatform();
    await connect(T.alice);
    const [mine] = (await overview(T.alice)).accounts;
    fake.failNext = 'unavailable';
    const r = await call('DELETE', `/social/accounts/${mine!.id}`, T.alice);
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('SOCIAL_PROVIDER_ERROR');
    expect((await overview(T.alice)).used).toBe(1);
    fake.failNext = 'rate_limited';
    const limited = await call('DELETE', `/social/accounts/${mine!.id}`, T.alice);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
  });

  it('actualizar marca la que pide volver a autorizar; reconectar renueva la misma cuenta', async () => {
    await configurePlatform();
    const a = await connect(T.alice, 'instagram');
    fake.accounts = fake.accounts.map((x) => ({ ...x, needsReconnect: true, active: false }));
    const stale = await json<SocialOverview>(await call('POST', '/social/refresh', T.alice));
    expect(stale.accounts).toMatchObject([{ status: 'needs_reconnect' }]);
    const url = await startConnect(T.alice, { platform: 'instagram', account_id: stale.accounts[0]!.id });
    expect(new URL(url).searchParams.get('reconnectAccountId')).toBe(a.accountId);
    expect(new URL((await back(fake.authorize(url).redirect)).location).searchParams.get('social')).toBe('connected');
    expect((await overview(T.alice)).accounts).toMatchObject([{ id: stale.accounts[0]!.id, status: 'connected' }]);
    expect(await accountsIn(ORG_A)).toHaveLength(1);
  });

  it('actualizar recoge una autorización cuyo regreso se perdió y quita la que el proveedor ya no tiene', async () => {
    await configurePlatform();
    const url = await startConnect(T.alice, { platform: 'facebook' });
    const lost = fake.authorize(url);
    expect((await json<SocialOverview>(await call('POST', '/social/refresh', T.alice))).used).toBe(1);
    fake.accounts = [];
    expect((await json<SocialOverview>(await call('POST', '/social/refresh', T.alice))).used).toBe(0);
    expect((await routes())[0]).toMatchObject({ external_account_id: lost.accountId, active: false });
    expect(await auditText()).toContain('disconnected:provider');
  });

  it('el borrado definitivo de la empresa desconecta sus cuentas en el proveedor', async () => {
    await configurePlatform();
    const a = await connect(T.alice, 'facebook');
    await connect(T.bob, 'facebook');
    const r = await TenantContext.run({ organizationId: ORG_A, userId: IDS.root, actingAs: 'super_admin' }, () => app.get(SocialConnectionService).disconnectAllForPurge());
    expect(r).toEqual({ accounts: 1, failed: 0, skipped: false, retryable: false });
    expect(disconnects()).toEqual([a.accountId]);
  });
});
