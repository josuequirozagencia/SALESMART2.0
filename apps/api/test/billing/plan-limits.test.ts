// ADR-103 — Límites del plan: usuarios, conexiones y departamentos. Solo frenan agregar; lo que ya existe se conserva. Dos altas a la vez no pasan el límite.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { BillingModule } from '../../src/modules/billing';
import { ChannelsModule } from '../../src/modules/channels';
import { OrganizationsModule } from '../../src/modules/organizations';
import { PlatformCredentialsReader, PlatformModule } from '../../src/modules/platform';
import { FAKE_QR_KEY, QrModule } from '../../src/modules/qr';
import { QueuesModule } from '../../src/modules/queues';
import { TeamModule } from '../../src/modules/team';
import { Argon2idHasher } from '../../src/security';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, PlatformModule, QueuesModule, ChannelsModule, QrModule, TeamModule, BillingModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const KEY = randomBytes(32).toString('base64');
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
  await admin.query('TRUNCATE qr_accounts, channel_accounts, queues, invitations, member_history, qr_routes, payment_events, subscriptions, billing_orders, payment_products, credit_packs, ai_ledger, ai_holds, ai_wallets, provider_credentials, provider_selection, platform_audit, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users, plans CASCADE');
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
const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'PAYMENT_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'https://app.ejemplo.test', MAIL_PROVIDER: 'none', CAPTCHA_PROVIDER: 'fake', PAYMENT_PROVIDER: 'fake', QR_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
});
afterAll(async () => {
  await app?.close();
  await admin?.end();
  process.env = saved;
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await seed();
  vi.spyOn(app.get(PlatformCredentialsReader), 'active').mockImplementation((service: string) => Promise.resolve(service === 'whatsapp_qr' ? { provider: 'evolution', values: { base_url: 'https://evolution.ejemplo.com', api_key: FAKE_QR_KEY } } : null));
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
});

const PLAN = '00000000-0000-4000-8000-00000000aa01';
/** Deja a la empresa A en un plan con estos límites. */
async function plan(users: number | null, connections: number | null, queues: number | null): Promise<void> {
  await admin.query(`INSERT INTO plans(id,name,max_users,max_connections,max_queues) VALUES ($1,'Prueba',$2,$3,$4) ON CONFLICT (id) DO UPDATE SET max_users=$2, max_connections=$3, max_queues=$4`, [PLAN, users, connections, queues]);
  await admin.query('UPDATE organizations SET plan_id = $1 WHERE id = $2', [PLAN, ORG_A]);
}
const queue = (name: string, t = T.alice) => call('POST', '/queues', t, { name });
const qr = (name: string, t = T.alice) => call('POST', '/qr-channels', t, { name });
const invite = (email: string, t = T.alice) => call('POST', '/users/invitations', t, { email, role: 'advisor' });
async function refused(r: Response, text: RegExp): Promise<void> {
  expect(r.status).toBe(409);
  expect((await json<{ error: { code: string; message: string } }>(r)).error).toMatchObject({ code: 'PLAN_LIMIT', message: expect.stringMatching(text) as string });
}

describe('límites del plan', () => {
  it('sin plan (prueba gratis) no hay límites, y el plan de una empresa no limita a otra', async () => {
    expect((await queue('Uno')).status).toBe(201);
    await plan(1, 1, 1);
    await refused(await queue('Dos'), /incluye 1 departamento y ya lo estás usando/);
    for (const n of ['Uno', 'Dos']) expect((await queue(n, T.bob)).status).toBe(201);
  });

  it('departamentos: archivar libera el lugar y dos altas a la vez no pasan el límite', async () => {
    await plan(null, null, 2);
    const first = await json<{ id: string }>(await queue('Ventas'));
    const both = await Promise.all([queue('Soporte'), queue('Cobros')]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await call('DELETE', `/queues/${first.id}`, T.alice)).status).toBeLessThan(300);
    expect((await queue('Otro')).status).toBe(201);
  });

  it('conexiones: cuentan las de WhatsApp y las sociales encendidas, no la de GoHighLevel ni una social desconectada', async () => {
    await plan(null, 2, null);
    for (const [p, st] of [['ghl', 'active'], ['zernio', 'disabled'], ['zernio', 'active']] as const) {
      await admin.query(`INSERT INTO channel_accounts(id,organization_id,provider,is_official,name,status) VALUES (gen_random_uuid(),$1,$2,true,$3,$4)`, [ORG_A, p, `${p} ${st}`, st]);
    }
    const r = await qr('Línea 1');
    expect(r.status, await r.clone().text()).toBe(201);
    await refused(await qr('Línea 2'), /incluye 2 conexiones y ya las estás usando/);
    const { id } = await json<{ id: string }>(r);
    expect((await call('DELETE', `/qr-channels/${id}`, T.alice)).status).toBeLessThan(300);
    expect((await qr('Línea 2')).status).toBe(201);
  });

  it('usuarios: las invitaciones vigentes ocupan lugar, cancelar lo libera y nadie entra a un equipo completo', async () => {
    await plan(3, null, null); // Alicia y Carolina: queda un lugar
    const r = await invite('nora@a.test');
    expect(r.status, await r.clone().text()).toBe(201);
    const inv = await json<{ id: string; invite_url: string }>(r);
    await refused(await invite('otra@a.test'), /incluye 3 usuarios/);
    // el plan baja mientras la invitación espera: al aceptar ya no cabe, y no queda una cuenta a medias
    await plan(2, null, null);
    const accept = () => call('POST', '/auth/invitations/accept', undefined, { token: decodeURIComponent(inv.invite_url.split('#token=')[1]!), password: 'Otra-Clave-Larga-9!', full_name: 'Nora Díaz', phone: '+593987654321' });
    const full = await accept();
    expect(full.status).toBe(409);
    expect((await json<{ error: { code: string } }>(full)).error.code).toBe('TEAM_FULL');
    expect((await admin.query(`SELECT 1 FROM users WHERE email = 'nora@a.test'`)).rowCount).toBe(0);
    await plan(3, null, null);
    expect((await accept()).status).toBe(200);
    expect((await call('POST', `/users/${IDS.carol}/deactivate`, T.alice, { conversations: { action: 'unassign' } })).status).toBeLessThan(300);
    expect((await invite('otra@a.test')).status).toBe(201);
    await refused(await call('POST', `/users/${IDS.carol}/reactivate`, T.alice), /incluye 3 usuarios/);
  });

  it('por encima del límite se conserva todo, no se agrega más y «Plan y pagos» lo dice', async () => {
    for (const n of ['Uno', 'Dos', 'Tres']) expect((await queue(n)).status).toBe(201);
    await plan(1, 5, 1);
    await refused(await queue('Cuatro'), /1 departamento/);
    await refused(await invite('x@a.test'), /1 usuario/);
    expect((await json<{ items: unknown[] }>(await call('GET', '/queues', T.alice))).items).toHaveLength(3);
    expect((await call('GET', '/queues', T.carol)).status).not.toBe(401);
    const { usage } = await json<{ usage: unknown }>(await call('GET', '/billing', T.alice));
    expect(usage).toEqual({ users: { used: 2, max: 1 }, connections: { used: 0, max: 5 }, queues: { used: 3, max: 1 } });
    // la otra empresa ve lo suyo
    expect((await json<{ usage: unknown }>(await call('GET', '/billing', T.bob))).usage).toEqual({ users: { used: 1, max: null }, connections: { used: 0, max: null }, queues: { used: 0, max: null } });
  });
});
