// ADR-82 82.2 y 82.3 — Entrada y salida de los mensajes de Messenger, Instagram y WhatsApp por Zernio. Ruta cubierta (el registro de endpoints exige que este archivo la escriba tal cual):
//   POST /v1/integrations/zernio/webhook  (pública: firma HMAC del cuerpo exacto; la empresa se decide SOLO por la cuenta social)
// Los avisos tienen la forma documentada por Zernio y observada en el spike de Messenger y, para el texto de WhatsApp, en staging (V30). Instagram NO está validado contra avisos reales.
import 'reflect-metadata';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import type { AppLogger } from '../../src/logger';
import { AiModule } from '../../src/modules/ai';
import { AppointmentsModule } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { AutomationsJob, AutomationsModule } from '../../src/modules/automations';
import { InboundMediaService, StorageGateway } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule, OutboundDispatcher } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule, SocialRoutesService } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { FakeSocialProvider, SOCIAL_PROVIDER, SocialModule, type SocialOverview, type SocialPlatform } from '../../src/modules/social';
import { TemplatesModule, TemplatesSyncJob } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { APP_LOGGER } from '../../src/tokens';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';
import * as real from './whatsapp-real.fixtures';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, OpportunitiesModule, AttributionModule.register(), TemplatesModule, InboxModule, AppointmentsModule, AiModule, SocialModule, AutomationsModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  root: 'd0000000-0000-4000-8000-0000000000d0',
  alice: 'a0000000-0000-4000-8000-00000000000a',
  bob: 'b0000000-0000-4000-8000-00000000000b',
};
const KEY = randomBytes(32).toString('base64');
const FRONT = 'https://app.ejemplo.test';
const API_KEY = 'sk_clave-de-plataforma-de-prueba-0001';
const SECRET = 'whsec_secreto-del-webhook-de-prueba-0001';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let fake: FakeSocialProvider;
let T: Record<'alice' | 'bob' | 'root', string>;
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE message_templates, social_routes, social_accounts, social_profiles, provider_credentials, provider_selection, platform_audit, message_attachments, messages, conversations, webhook_events, webhook_ignored, agent_channels, agents, queue_distribution_state, queue_members, channel_accounts, queues, ad_creatives, contact_touch_events, contact_identities, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'America/Guayaquil')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.bob, 'bob@b.test', 'Beto Luna'], [IDS.root, 'root@plat.test', 'Raíz']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.bob, ORG_B, 'client_admin'], [IDS.root, IDS.platformOrg, 'super_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
}

const call = (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const json = async <X,>(r: Response, status = 200): Promise<X> => {
  const body = await r.text();
  expect(r.status, body).toBe(status);
  return JSON.parse(body) as X;
};
const errorCode = async (r: Response): Promise<string> => ((await r.json()) as { error: { code: string } }).error.code;
async function login(email: string): Promise<string> {
  return (await json<{ access_token: string }>(await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' }))).access_token;
}

async function configurePlatform(webhookSecret: string | null = SECRET): Promise<void> {
  await json(await call('PUT', '/platform/providers/social_messaging/zernio/credentials', T.root, { values: { api_key: API_KEY, ...(webhookSecret ? { webhook_secret: webhookSecret } : {}) } }));
  await json(await call('PUT', '/platform/providers/social_messaging/active', T.root, { provider: 'zernio' }));
}

interface Linked { accountId: string; socialId: string; channelId: string; zernioProfileId: string; profileId: string; platform: SocialPlatform }

/** Conecta una cuenta como lo hace la persona (pide, autoriza y vuelve) y devuelve cómo quedó. */
async function link(token: string, platform: SocialPlatform = 'facebook'): Promise<Linked> {
  const { url } = await json<{ url: string }>(await call('POST', '/social/connect', token, { platform }));
  const { accountId, redirect } = fake.authorize(url, { displayName: platform === 'facebook' ? 'Página Norte' : 'Cuenta Norte' });
  await fetch(`${base}${redirect.pathname.replace('/v1', '')}${redirect.search}`, { redirect: 'manual' });
  const row = (await admin.query(`SELECT s.id, s.channel_account_id, p.id AS profile_id, p.zernio_profile_id FROM social_accounts s JOIN social_profiles p ON p.id = s.profile_id WHERE s.external_account_id = $1`, [accountId])).rows[0] as { id: string; channel_account_id: string; profile_id: string; zernio_profile_id: string };
  expect(row.channel_account_id, 'la cuenta conectada tiene canal').toBeTruthy();
  return { accountId, socialId: row.id, channelId: row.channel_account_id, zernioProfileId: row.zernio_profile_id, profileId: row.profile_id, platform };
}

let seq = 0;
interface Opts { text?: string | undefined; participant?: string; name?: string; event?: 'message.received' | 'message.sent'; attachments?: unknown[]; metadata?: Record<string, unknown>; eventId?: string; messageId?: string; profile?: { id?: string; externalId?: string }; conversationId?: string; sender?: Record<string, unknown> }

/** Un aviso de mensaje con la forma de Zernio. */
function notice(l: Linked, o: Opts = {}): Record<string, unknown> {
  seq += 1;
  const event = o.event ?? 'message.received';
  const participant = o.participant ?? '7000000000000001';
  const incoming = event === 'message.received';
  const text = 'text' in o ? o.text : 'Hola, quiero información';
  return {
    id: o.eventId ?? `evt-${seq}`,
    event,
    timestamp: new Date().toISOString(),
    profiles: [{ id: o.profile?.id ?? l.zernioProfileId, externalId: o.profile?.externalId ?? l.profileId }],
    account: { accountId: l.accountId, platform: l.platform },
    conversation: { id: o.conversationId ?? `conv-${participant}`, participantId: participant, participantName: o.name ?? 'Pedro Gómez' },
    message: {
      id: o.messageId ?? `msg-${seq}`,
      conversationId: o.conversationId ?? `conv-${participant}`,
      platform: l.platform,
      platformMessageId: o.messageId ? `m_${o.messageId}` : `m_${seq}`,
      direction: incoming ? 'incoming' : 'outgoing',
      ...(text !== undefined ? { text } : {}),
      attachments: o.attachments ?? [],
      sender: o.sender ?? (incoming ? { id: participant, name: o.name ?? 'Pedro Gómez' } : { id: l.accountId }),
      sentAt: new Date().toISOString(),
    },
    ...(o.metadata ? { metadata: o.metadata } : {}),
  };
}

const sign = (raw: string, secret = SECRET): string => createHmac('sha256', secret).update(raw).digest('hex');
async function deliver(body: unknown, o: { signature?: string | null; secret?: string; raw?: string } = {}): Promise<Response> {
  const raw = o.raw ?? JSON.stringify(body);
  const signature = o.signature === undefined ? sign(raw, o.secret) : o.signature;
  return fetch(`${base}/integrations/zernio/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-zernio-signature': signature }) }, body: raw });
}
const received = async (body: unknown): Promise<void> => {
  const r = await deliver(body);
  expect(r.status, await r.clone().text()).toBe(200);
};

const rows = async <X = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<X[]> => (await admin.query(sql, params)).rows as X[];
const count = async (table: string, org: string): Promise<number> => Number((await rows<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE organization_id = $1`, [org]))[0]!.n);

interface Conv { id: string; status: string; unread_count: number; contact: { id: string; name: string; phone: string | null }; channel: { id: string; kind: string; network?: string; state: string }; queue: { id: string } | null; can: { reply: boolean; note: boolean } }
const listConvs = async (token: string, tab = 'pending'): Promise<Conv[]> => (await json<{ items: Conv[] }>(await call('GET', `/conversations?tab=${tab}`, token))).items;
interface Msg { direction: string; sender_type: string; kind: string; text: string | null; extra: Record<string, unknown> | null; attachment: { state: string } | null }
const thread = async (token: string, id: string): Promise<Msg[]> => (await json<{ items: Msg[] }>(await call('GET', `/conversations/${id}/messages`, token))).items;

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'WHATSAPP_PROVIDER', 'ZERNIO_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: FRONT, MAIL_PROVIDER: 'memory', CAPTCHA_PROVIDER: 'fake', WHATSAPP_PROVIDER: 'fake', ZERNIO_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AUDIO_TRANSCODER: 'fake', AI_PROVIDER: 'fake', PROVIDER_CREDENTIALS_KEY: KEY });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  fake = app.get<FakeSocialProvider>(SOCIAL_PROVIDER, { strict: false });
});
afterAll(async () => { await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  T = { alice: await login('alice@a.test'), bob: await login('bob@b.test'), root: await login('root@plat.test') };
  fake.reset();
  (app.get(StorageGateway, { strict: false }) as StorageGateway).fake.objects.clear();
  const { PlatformCredentialsReader } = await import('../../src/modules/platform');
  app.get(PlatformCredentialsReader, { strict: false }).invalidate();
});

describe('Zernio · la puerta de entrada', () => {
  it('sin el secreto del webhook responde 503 y no guarda nada', async () => {
    await configurePlatform(null);
    const a = await link(T.alice);
    const r = await deliver(notice(a));
    expect(r.status).toBe(503);
    expect(await errorCode(r)).toBe('WEBHOOK_NOT_CONFIGURED');
    expect(await count('webhook_events', ORG_A)).toBe(0);
  });

  it('sin firma o con una firma que no es la del cuerpo exacto: 403 y nada guardado', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const body = notice(a);
    for (const signature of [null, 'abc', sign(JSON.stringify(body), 'otro-secreto'), sign(JSON.stringify({ ...body, id: 'cambiado' }))]) {
      const r = await deliver(body, { signature });
      expect(r.status).toBe(403);
    }
    expect(await count('webhook_events', ORG_A)).toBe(0);
    expect(await count('contacts', ORG_A)).toBe(0);
  });

  it('una cuenta desconocida, un aviso de prueba o un perfil que no es el de la cuenta se aceptan y no se guardan', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice({ ...a, accountId: 'cuentadesconocida' }));
    await received({ ...notice(a), test: true });
    await received(notice(a, { profile: { externalId: '01890000-0000-7000-8000-000000000999' } }));
    await received(notice(a, { profile: { id: 'otroperfil' } }));
    expect(await count('webhook_events', ORG_A)).toBe(0);
    expect(await count('conversations', ORG_A)).toBe(0);
  });
});

// V30 (2026-12-05, staging): el navegador llamó dos veces al regreso, la ruta quedó con el identificador de ficha de una petición y la ficha con el de la otra, y todos los avisos se descartaron
describe('Zernio · la ruta y la ficha de una cuenta no se separan (V30)', () => {
  const gate = (): { open: () => void; wait: Promise<void> } => {
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    return { open, wait };
  };
  const routeAndRow = async (accountId: string) => ({
    route: (await rows<{ social_account_id: string; organization_id: string; active: boolean }>(`SELECT social_account_id, organization_id, active FROM social_routes WHERE external_account_id = $1`, [accountId]))[0]!,
    accounts: await rows<{ id: string }>(`SELECT id FROM social_accounts WHERE external_account_id = $1`, [accountId]),
  });

  it('dos regresos a la vez dejan una sola ficha, la ruta apuntando a ella, y sus avisos entran', async () => {
    await configurePlatform();
    const { url } = await json<{ url: string }>(await call('POST', '/social/connect', T.alice, { platform: 'whatsapp' }));
    const { accountId, redirect } = fake.authorize(url);
    const routes = app.get(SocialRoutesService, { strict: false });
    const original = routes.claim.bind(routes);
    // Orden forzado: los dos leen «no hay ficha», reclaman uno tras otro y el primero guarda la ficha antes de que el segundo siga
    const first = gate();
    const second = gate();
    let calls = 0;
    routes.claim = async (c) => {
      calls += 1;
      if (calls === 1) {
        const r = await original(c);
        first.open();
        await second.wait;
        return r;
      }
      await first.wait;
      const r = await original(c);
      second.open();
      for (let i = 0; i < 200 && (await routeAndRow(accountId)).accounts.length === 0; i += 1) await new Promise((done) => setTimeout(done, 25));
      return r;
    };
    const back = () => fetch(`${base}${redirect.pathname.replace('/v1', '')}${redirect.search}`, { redirect: 'manual' });
    try {
      const results = await Promise.all([back(), back()]);
      expect(results.map((r) => new URL(r.headers.get('location')!).searchParams.get('social'))).toEqual(['connected', 'connected']);
    } finally {
      routes.claim = original;
    }
    const state = await routeAndRow(accountId);
    expect(state.accounts).toHaveLength(1);
    expect(state.route).toEqual({ social_account_id: state.accounts[0]!.id, organization_id: ORG_A, active: true });

    const row = (await rows<{ profile_id: string; zernio_profile_id: string; channel_account_id: string }>(`SELECT p.id AS profile_id, p.zernio_profile_id, s.channel_account_id FROM social_accounts s JOIN social_profiles p ON p.id = s.profile_id WHERE s.external_account_id = $1`, [accountId]))[0]!;
    const linked: Linked = { accountId, socialId: state.accounts[0]!.id, channelId: row.channel_account_id, zernioProfileId: row.zernio_profile_id, profileId: row.profile_id, platform: 'whatsapp' };
    await received(notice(linked, { participant: '593987001122', sender: { id: '593987001122', phoneNumber: '+593987001122', name: 'Marta' } }));
    expect(await count('conversations', ORG_A)).toBe(1);
  });

  it('dos reclamos de una ruta nueva en el mismo instante: en una empresa los dos valen; entre dos empresas gana una', async () => {
    const routes = app.get(SocialRoutesService, { strict: false });
    const claim = (org: string, externalAccountId: string) => TenantContext.run({ organizationId: org }, () => routes.claim({ externalAccountId, socialAccountId: randomUUID(), platform: 'whatsapp', platformUserId: null }));
    for (let i = 0; i < 5; i += 1) {
      expect(await Promise.all([claim(ORG_A, `igual-${i}`), claim(ORG_A, `igual-${i}`)])).toEqual(['ok', 'ok']);
      expect((await Promise.all([claim(ORG_A, `cruce-${i}`), claim(ORG_B, `cruce-${i}`)])).sort()).toEqual(['account_taken', 'ok']);
    }
  });

  it('el aviso entra aunque la ruta guarde otro identificador de ficha, y «Actualizar cuentas» la deja bien', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await admin.query(`UPDATE social_routes SET social_account_id = gen_random_uuid() WHERE external_account_id = $1`, [a.accountId]);
    await received(notice(a));
    expect(await count('conversations', ORG_A)).toBe(1);

    await json(await call('POST', '/social/refresh', T.alice));
    expect((await routeAndRow(a.accountId)).route).toEqual({ social_account_id: a.socialId, organization_id: ORG_A, active: true });
    expect(await rows(`SELECT new_value FROM audit_logs WHERE entity_id = $1 AND field = 'route'`, [a.socialId])).toEqual([{ new_value: 'repaired' }]);
    await json(await call('POST', '/social/refresh', T.alice));
    expect(await rows(`SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND field = 'route'`, [a.socialId])).toEqual([{ n: 1 }]);
  });

  it('una cuenta conectada que se quedó sin ruta la recupera con «Actualizar cuentas»', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await admin.query(`UPDATE social_routes SET active = false WHERE external_account_id = $1`, [a.accountId]);
    await received(notice(a));
    expect(await count('conversations', ORG_A)).toBe(0);
    await json(await call('POST', '/social/refresh', T.alice));
    await received(notice(a));
    expect(await count('conversations', ORG_A)).toBe(1);
  });

  it('A↔B: «Actualizar cuentas» nunca quita la ruta a otra empresa, y ningún aviso llega a quien no tiene la ficha', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await admin.query(`UPDATE social_routes SET organization_id = $2 WHERE external_account_id = $1`, [a.accountId, ORG_B]);
    await json(await call('POST', '/social/refresh', T.alice));
    expect((await routeAndRow(a.accountId)).route).toMatchObject({ organization_id: ORG_B, active: true });
    await received(notice(a));
    expect(await count('conversations', ORG_A)).toBe(0);
    expect(await count('conversations', ORG_B)).toBe(0);
    expect(await count('webhook_events', ORG_B)).toBe(0);
  });
});

describe('Zernio · cada aviso deja su resultado en el registro (V30)', () => {
  type Line = { level: 'info' | 'warn'; fields: Record<string, unknown>; message: string; org: string | undefined };
  async function logged(fn: () => Promise<void>): Promise<Line[]> {
    const log = app.get<AppLogger>(APP_LOGGER, { strict: false });
    const lines: Line[] = [];
    const spies = (['info', 'warn'] as const).map((level) =>
      vi.spyOn(log, level).mockImplementation(((fields: Record<string, unknown>, message: string) => {
        if (String(message).startsWith('aviso de Zernio:')) lines.push({ level, fields, message, org: TenantContext.currentOrNull()?.organizationId });
      }) as never),
    );
    try {
      await fn();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return lines;
  }

  it('guardado, repetido, cuenta desconocida y perfil ajeno: se distinguen, con la empresa cuando se conoce y sin datos del cliente', async () => {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    const body = notice(a, { participant: '593987001122', sender: { id: '593987001122', phoneNumber: '+593987001122', name: 'Marta' }, text: 'dato privado del cliente' });
    const lines = await logged(async () => {
      await received(body);
      await received(body);
      await received(notice({ ...a, accountId: 'cuentadesconocida' }));
      await received(notice(a, { profile: { id: 'otroperfil' } }));
    });
    expect(lines.map((l) => [l.level, l.message, l.org])).toEqual([
      ['info', 'aviso de Zernio: stored', ORG_A],
      ['info', 'aviso de Zernio: duplicate', ORG_A],
      ['warn', 'aviso de Zernio: unknown_account(sin_ruta)', undefined],
      ['warn', 'aviso de Zernio: mismatch', ORG_A],
    ]);
    expect(lines[0]!.fields).toEqual({ event: 'message.received', account_tail: a.accountId.slice(-8), outcome: 'stored' });
    const text = JSON.stringify(lines);
    for (const secret of ['dato privado', '987001122', 'Marta']) expect(text).not.toContain(secret);
  });

  it('una ruta sin ficha y un mensaje de WhatsApp sin quién lo envía salen como advertencia', async () => {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    const lines = await logged(async () => {
      await received(notice(a, { participant: 'no es un teléfono', sender: { id: 'x' } }));
      await admin.query(`UPDATE social_accounts SET external_account_id = 'otra-cuenta' WHERE id = $1`, [a.socialId]);
      await received(notice(a));
    });
    expect(lines.map((l) => [l.level, l.message])).toEqual([
      ['warn', 'aviso de Zernio: ignored(no_phone)'],
      ['warn', 'aviso de Zernio: unknown_account(ruta_sin_ficha)'],
    ]);
  });
});

describe('Zernio · mensajes que entran', () => {
  it('Messenger crea un contacto sin teléfono y su conversación, a la que se puede responder', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a));
    const [conv] = await listConvs(T.alice);
    expect(conv).toMatchObject({ status: 'unassigned', unread_count: 1, contact: { name: 'Pedro Gómez', phone: null }, channel: { id: a.channelId, kind: 'social', network: 'facebook', state: 'active' } });
    expect(await rows(`SELECT source, channel FROM contacts WHERE organization_id = $1`, [ORG_A])).toEqual([{ source: 'messenger', channel: 'facebook' }]);
    expect(await rows(`SELECT kind, value FROM contact_identities WHERE organization_id = $1`, [ORG_A])).toEqual([{ kind: 'fb_sender', value: '7000000000000001' }]);

    await json(await call('POST', `/conversations/${conv!.id}/take`, T.alice));
    const mine = await json<Conv>(await call('GET', `/conversations/${conv!.id}`, T.alice));
    expect(mine.can).toMatchObject({ reply: true, note: true });
    await json(await call('POST', `/conversations/${conv!.id}/notes`, T.alice, { text: 'Nota interna' }), 201);

    const options = await json<{ templates_available: boolean; max_reminders: number; templates: unknown[] }>(await call('GET', `/appointments/options?conversation_id=${conv!.id}`, T.alice));
    expect(options).toMatchObject({ templates_available: false, templates: [] });
    expect(options.max_reminders).toBeGreaterThan(0);
  });

  it('el mismo aviso repetido no se guarda dos veces y la misma persona sigue en la misma conversación', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const first = notice(a);
    await received(first);
    await received(first);
    await received(notice(a, { text: 'Sigo aquí' }));
    expect(await count('contacts', ORG_A)).toBe(1);
    expect(await count('conversations', ORG_A)).toBe(1);
    expect(await count('messages', ORG_A)).toBe(2);
  });

  it('A↔B: cada aviso llega solo a la empresa dueña de la cuenta, aunque declare el perfil de la otra', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const b = await link(T.bob, 'instagram');
    await received(notice(b, { participant: '900000001', profile: { id: a.zernioProfileId, externalId: a.profileId } }));
    expect(await count('conversations', ORG_A)).toBe(0);
    expect(await count('conversations', ORG_B)).toBe(0);

    await received(notice(b, { participant: '900000001', name: 'Lucía' }));
    expect(await count('conversations', ORG_A)).toBe(0);
    const [convB] = await listConvs(T.bob);
    expect(convB).toMatchObject({ contact: { name: 'Lucía' }, channel: { kind: 'social', network: 'instagram' } });
    expect(await listConvs(T.alice)).toEqual([]);
    expect((await call('GET', `/conversations/${convB!.id}`, T.alice)).status).toBe(404);
    expect((await call('GET', `/contacts/${convB!.contact.id}`, T.alice)).status).toBe(404);
  });

  it('lo escrito fuera de Sales Smart entra como respuesta de una persona, sin sumar no leídos', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a));
    const [conv] = await listConvs(T.alice);
    await received(notice(a, { event: 'message.sent', text: 'Claro, te cuento' }));
    const after = await json<Conv>(await call('GET', `/conversations/${conv!.id}`, T.alice));
    expect(after.unread_count).toBe(1);
    const out = (await thread(T.alice, conv!.id)).find((m) => m.direction === 'out')!;
    expect(out).toMatchObject({ sender_type: 'human', text: 'Claro, te cuento', extra: { origin: 'external' } });
    expect(await count('contacts', ORG_A)).toBe(1);
  });

  it('por WhatsApp reconoce por teléfono al contacto que ya existe', async () => {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    const contact = await json<{ id: string }>(await call('POST', '/contacts', T.alice, { name: 'Marta', phones: ['+593987001122'] }), 201);
    await received(notice(a, { participant: '593987001122', sender: { id: '593987001122', phoneNumber: '+593987001122', name: 'Marta WhatsApp' } }));
    const [conv] = await listConvs(T.alice);
    expect(conv).toMatchObject({ contact: { id: contact.id }, channel: { kind: 'social', network: 'whatsapp' } });
    expect(await count('contacts', ORG_A)).toBe(1);
  });

  it('el anuncio del que viene queda en la atribución del contacto', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a, { metadata: { referral: { ad_id: '120000000000001', source: 'ADS', ads_context_data: { ad_title: 'Promo corte' } } } }));
    expect(await rows(`SELECT first_touch_ad_id FROM contacts WHERE organization_id = $1`, [ORG_A])).toEqual([{ first_touch_ad_id: '120000000000001' }]);
    expect(await rows(`SELECT kind, ad_id, headline FROM contact_touch_events WHERE organization_id = $1`, [ORG_A])).toEqual([{ kind: 'ad_click', ad_id: '120000000000001', headline: 'Promo corte' }]);
  });

  it('Escalamiento (enmienda a ADR-55): la miniatura del anuncio que trae Zernio queda pendiente de descargar en ad_creatives, nunca inventada', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a, { metadata: { referral: { ad_id: '120000000000002', source: 'ADS', ads_context_data: { ad_title: 'Promo corte', photo_url: 'https://scontent.fbcdn.net/thumb.jpg' } } } }));
    expect(await rows(`SELECT source_id, headline, thumbnail_key, thumbnail_pending_url, thumbnail_attempts FROM ad_creatives WHERE organization_id = $1`, [ORG_A])).toEqual([
      { source_id: '120000000000002', headline: 'Promo corte', thumbnail_key: null, thumbnail_pending_url: 'https://scontent.fbcdn.net/thumb.jpg', thumbnail_attempts: 0 },
    ]);
  });

  it('Escalamiento: sin dirección de miniatura, el anuncio queda sin ninguna (nunca una inventada)', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a, { metadata: { referral: { ad_id: '120000000000003', source: 'ADS', ads_context_data: { ad_title: 'Sin foto' } } } }));
    expect(await rows(`SELECT thumbnail_key, thumbnail_pending_url FROM ad_creatives WHERE organization_id = $1 AND source_id = $2`, [ORG_A, '120000000000003'])).toEqual([{ thumbnail_key: null, thumbnail_pending_url: null }]);
  });

  it('un archivo se descarga del enlace temporal, se guarda como adjunto y el enlace se borra', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const url = 'https://scontent.xx.fbcdn.net/v/t1/foto.jpg?oh=firma';
    fake.files.set(url, { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), mimeType: null });
    await received(notice(a, { text: undefined, attachments: [{ type: 'image', url }] }));
    await TenantContext.run({ organizationId: ORG_A }, () => app.get(InboundMediaService, { strict: false }).runDue(new Date(Date.now() + 1000)));
    expect(await rows(`SELECT state, mime_type FROM message_attachments WHERE organization_id = $1`, [ORG_A])).toEqual([{ state: 'ready', mime_type: 'image/jpeg' }]);
    const [m] = await rows<{ url: string | null }>(`SELECT media->>'url' AS url FROM messages WHERE organization_id = $1`, [ORG_A]);
    expect(m!.url).toBeNull();
  });

  it('un enlace fuera de los dominios permitidos no se descarga', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const url = 'https://malo.ejemplo.test/foto.jpg';
    fake.files.set(url, { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimeType: 'image/jpeg' });
    await received(notice(a, { text: undefined, attachments: [{ type: 'image', url }] }));
    await TenantContext.run({ organizationId: ORG_A }, () => app.get(InboundMediaService, { strict: false }).runDue(new Date(Date.now() + 1000)));
    expect(await rows(`SELECT state FROM message_attachments WHERE organization_id = $1`, [ORG_A])).toEqual([{ state: 'failed' }]);
  });
});

describe('Zernio · desconexión, departamentos y agentes', () => {
  const disconnected = (l: Linked, type: 'intentional' | 'unintentional') => ({ id: `evt-off-${type}`, event: 'account.disconnected', timestamp: new Date().toISOString(), account: { accountId: l.accountId, profileId: l.zernioProfileId, platform: l.platform, disconnectionType: type } });

  it('si la autorización se cae, la cuenta pide reconectar; la conexión sigue ahí con su departamento y sus conversaciones', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(disconnected(a, 'unintentional'));
    expect(await rows(`SELECT status FROM social_accounts WHERE id = $1`, [a.socialId])).toEqual([{ status: 'needs_reconnect' }]);
    expect(await rows(`SELECT status, deleted_at FROM channel_accounts WHERE id = $1`, [a.channelId])).toEqual([{ status: 'active', deleted_at: null }]);
  });

  it('si la desconectó una persona, queda desconectada, su conexión se apaga y sus avisos ya no entran', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(disconnected(a, 'intentional'));
    expect(await rows(`SELECT status FROM social_accounts WHERE id = $1`, [a.socialId])).toEqual([{ status: 'disconnected' }]);
    expect(await rows(`SELECT status FROM channel_accounts WHERE id = $1`, [a.channelId])).toEqual([{ status: 'disabled' }]);
    await received(notice(a));
    expect(await count('conversations', ORG_A)).toBe(0);
  });

  it('se le puede poner departamento y las conversaciones nuevas lo toman; otra empresa no puede', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const queue = await json<{ id: string }>(await call('POST', '/queues', T.alice, { name: 'Ventas' }), 201);
    const queueB = await json<{ id: string }>(await call('POST', '/queues', T.bob, { name: 'Soporte' }), 201);
    const foreign = await call('PUT', `/queues/${queueB.id}/connections`, T.bob, { connections: [{ kind: 'social', id: a.channelId }] });
    expect(foreign.status).toBe(404);
    expect((await call('PUT', `/queues/${queue.id}/connections`, T.alice, { connections: [{ kind: 'channel', id: a.channelId }] })).status).toBe(404);
    const saved = await json<{ channels: unknown[] }>(await call('PUT', `/queues/${queue.id}/connections`, T.alice, { connections: [{ kind: 'social', id: a.channelId }] }));
    expect(saved.channels).toMatchObject([{ id: a.channelId, kind: 'social' }]);
    const overview = await json<SocialOverview>(await call('GET', '/social/accounts', T.alice));
    expect(overview.accounts[0]!.channel).toEqual({ id: a.channelId, queue_id: queue.id });
    await received(notice(a));
    const [conv] = await listConvs(T.alice);
    expect(conv!.queue).toMatchObject({ id: queue.id });
  });

  it('se le puede poner un agente de IA, como a cualquier conexión', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const options = await json<{ channels: Array<{ id: string }> }>(await call('GET', '/agents/options', T.alice));
    expect(options.channels.map((c) => c.id)).toContain(a.channelId);
    const agent = await json<{ id: string }>(await call('POST', '/agents', T.alice, { name: 'Sofía' }), 201);
    await json(await call('PUT', `/agents/${agent.id}/channels`, T.alice, { channel_ids: [a.channelId] }));
    expect((await call('PUT', `/agents/${agent.id}/channels`, T.bob, { channel_ids: [] })).status).toBe(404);
  });
});

describe('Zernio · lo que sale (ADR-82, 82.3)', () => {
  const PEER = 'conv-7000000000000001';
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082', 'hex');
  const WA: Opts = { participant: '593987001122', sender: { id: '593987001122', phoneNumber: '+593987001122', name: 'Marta' } };

  /** Una conversación recién llegada, tomada por quien administra. */
  async function mine(platform: SocialPlatform = 'facebook', o: Opts = {}, token = T.alice): Promise<{ a: Linked; id: string }> {
    await configurePlatform();
    const a = await link(token, platform);
    await received(notice(a, o));
    const [c] = await listConvs(token);
    await json(await call('POST', `/conversations/${c!.id}/take`, token));
    return { a, id: c!.id };
  }
  const inboundAgo = async (id: string, hours: number): Promise<void> => {
    await admin.query(`UPDATE conversations SET last_inbound_at = now() - make_interval(hours => $2) WHERE id = $1`, [id, hours]);
  };
  const reply = (id: string, text: string, token = T.alice) => call('POST', `/conversations/${id}/messages`, token, { text });
  interface Out { id: string; status: string; external_id: string | null; error: string | null; meta: Record<string, unknown>; attempts: number; kind: string; body: string | null; wait: number | null }
  const outRows = (id: string): Promise<Out[]> =>
    rows<Out>(`SELECT id, status, external_id, error, meta, attempts, kind, body, extract(epoch FROM next_attempt_at - now())::int AS wait FROM messages WHERE conversation_id = $1 AND direction = 'out' AND status <> 'internal' ORDER BY sent_at, id`, [id]);
  const runQueue = (inMinutes: number, org = ORG_A): Promise<number> => TenantContext.run({ organizationId: org }, () => app.get(OutboundDispatcher, { strict: false }).runDue(new Date(Date.now() + inMinutes * 60_000)));
  const detail = (id: string, token = T.alice) => call('GET', `/conversations/${id}`, token);
  const errorMessage = async (r: Response, status: number): Promise<{ code: string; message: string }> => (await json<{ error: { code: string; message: string } }>(r, status)).error;
  /** Un aviso de estado (`message.delivered`, `message.read`, `message.failed`) de un mensaje nuestro. */
  const statusNotice = (a: Linked, event: string, externalId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const base = notice(a, { event: 'message.sent' });
    return { ...base, event, statusAt: new Date().toISOString(), message: { ...(base['message'] as Record<string, unknown>), platformMessageId: externalId }, ...extra };
  };

  it('dentro de las 24 h sale por la cuenta de la empresa, a la conversación de Zernio, con la llave del mensaje', async () => {
    const { a, id } = await mine();
    await json(await reply(id, 'Hola Pedro'), 201);
    const [m] = await outRows(id);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ accountId: a.accountId, conversationId: PEER, text: 'Hola Pedro', attachment: null, replyToId: null, humanAgent: false, idempotencyKey: m!.id });
    expect(m).toMatchObject({ status: 'sent', external_id: fake.sent[0]!.messageIds[0], error: null });
    expect(fake.calls.find((c) => c.op === 'sendMessage')!.apiKey).toBe(API_KEY);
  });

  it('Messenger e Instagram: pasadas las 24 h una persona sale como «agente humano»; a los 7 días ya no', async () => {
    const { id } = await mine('instagram');
    await inboundAgo(id, 30);
    const conv = await json<{ window: { open: boolean; human_until?: string }; can: { reply: boolean } }>(await detail(id));
    expect(conv.window.open).toBe(false);
    expect(Date.parse(conv.window.human_until!)).toBeGreaterThan(Date.now() + 5 * 86_400_000);
    await json(await reply(id, 'Sigo pendiente'), 201);
    expect(fake.sent[0]).toMatchObject({ humanAgent: true, text: 'Sigo pendiente' });

    await inboundAgo(id, 8 * 24);
    const closed = await errorMessage(await reply(id, 'Hola otra vez'), 409);
    expect(closed.code).toBe('WINDOW_CLOSED');
    expect(closed.message).toContain('7 días');
    expect((await json<{ window: { human_until?: string } }>(await detail(id))).window.human_until).toBeUndefined();
    expect(fake.sent).toHaveLength(1);
  });

  it('WhatsApp por Zernio: pasadas las 24 h el texto libre no sale y se explica que hace falta una plantilla', async () => {
    const { id } = await mine('whatsapp', WA);
    await inboundAgo(id, 30);
    const e = await errorMessage(await reply(id, 'Hola'), 409);
    expect(e.code).toBe('WINDOW_CLOSED');
    expect(e.message).toContain('plantilla aprobada');
    expect(fake.sent).toEqual([]);
  });

  interface Tpl { id: string; name: string; language: string; status: string; sendable: boolean; rejected_reason: string | null }
  interface Tpls { items: Tpl[]; synced_at: string | null; sync_error: string | null }
  const offered = async (id: string, token = T.alice) => json<Tpls>(await call('GET', `/conversations/${id}/templates`, token));
  const nuevaPlantilla = { name: 'aviso_promo', language: 'es', category: 'marketing', body: { text: 'Hola {{1}}, tenemos una promoción para ti.', examples: ['Marta'] }, footer: 'Barbería Norte' };

  it('82.4a · WhatsApp por Zernio ofrece las plantillas de SU cuenta y una persona las envía pasadas las 24 h: sale sola, una vez, y su eco no la duplica', async () => {
    const { a, id } = await mine('whatsapp', WA);
    await inboundAgo(id, 30);
    const list = await offered(id);
    expect(list.sync_error).toBeNull();
    expect(list.synced_at).not.toBeNull();
    const cita = list.items.find((t) => t.name === 'recordatorio_cita')!;
    expect(cita).toMatchObject({ status: 'approved', sendable: true });
    expect(fake.calls.find((c) => c.op === 'listTemplates')).toMatchObject({ apiKey: API_KEY, detail: { accountId: a.accountId } });

    const sent = await json<{ status: string; kind: string }>(await call('POST', `/conversations/${id}/template`, T.alice, { template_id: cita.id, params: { 'body:1': 'Marta', 'body:2': 'viernes', 'body:3': '10:00' } }), 201);
    expect(sent).toMatchObject({ kind: 'template', status: 'sent' });
    expect(fake.sent).toHaveLength(1);
    const [m] = await outRows(id);
    expect(fake.sent[0]).toMatchObject({ accountId: a.accountId, conversationId: 'conv-593987001122', text: null, attachment: null, humanAgent: false, idempotencyKey: m!.id, template: { name: 'recordatorio_cita', language: 'es', components: [{ type: 'body', parameters: [{ text: 'Marta' }, { text: 'viernes' }, { text: '10:00' }] }] } });
    expect(m).toMatchObject({ status: 'sent', external_id: fake.sent[0]!.messageIds[0] });
    expect(m!.body).toContain('Hola Marta');

    const echo = notice(a, { ...WA, event: 'message.sent' });
    await received({ ...echo, message: { ...(echo['message'] as Record<string, unknown>), platformMessageId: fake.sent[0]!.messageIds[0] } });
    expect(await outRows(id)).toHaveLength(1);
  });

  // Extensión 2026-12 (ADR-82, 82.4a): una plantilla con archivo en el encabezado también se envía por WhatsApp vía Zernio (su API v2, que la v1 no tiene). El archivo viaja por un
  // enlace firmado, igual que un adjunto suelto (ADR-86, aquí extendido a Zernio). SIN VALIDAR contra la cuenta real de Zernio.
  it('82.4a · extensión v2: una plantilla con archivo en el encabezado sale por Zernio con el enlace firmado al archivo', async () => {
    const { a, id } = await mine('whatsapp', WA);
    await inboundAgo(id, 30);
    const up = await fetch(`${base}/conversations/${id}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${T.alice}`, 'content-type': 'image/png', 'x-filename': 'foto.png' }, body: new Uint8Array(PNG) });
    const att = await json<{ id: string }>(up, 201);
    const cita = (await offered(id)).items.find((t) => t.name === 'catalogo_imagen')!;
    const sent = await json<{ status: string; kind: string }>(await call('POST', `/conversations/${id}/template`, T.alice, { template_id: cita.id, params: {}, header_attachment_id: att.id }), 201);
    expect(sent).toMatchObject({ kind: 'template', status: 'sent' });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ accountId: a.accountId, conversationId: 'conv-593987001122', template: { name: 'catalogo_imagen', language: 'es' } });
    // `filename` llega siempre del adjunto (como en ADR-86); el adaptador solo lo manda a Zernio para un documento
    expect(fake.sent[0]!.template!.headerMedia).toMatchObject({ kind: 'image', filename: 'foto.png' });
    expect(fake.sent[0]!.template!.headerMedia!.url).toMatch(/^https?:\/\//);
    const [m] = await outRows(id);
    expect(m).toMatchObject({ status: 'sent', external_id: fake.sent[0]!.messageIds[0] });
    // el mismo adjunto no sirve para otro mensaje (regla de ADR-86, sin cambios)
    const cita2 = (await offered(id)).items.find((t) => t.name === 'catalogo_imagen')!;
    expect(await errorMessage(await call('POST', `/conversations/${id}/template`, T.alice, { template_id: cita2.id, params: {}, header_attachment_id: att.id }), 409)).toMatchObject({ code: 'ATTACHMENT_ALREADY_SENT' });
  });

  it('82.4a · si WhatsApp rechaza la plantilla el mensaje queda fallido con la explicación; una caída se reintenta con la misma llave', async () => {
    const { id } = await mine('whatsapp', WA);
    await inboundAgo(id, 30);
    const cita = (await offered(id)).items.find((t) => t.name === 'bienvenida' && t.language === 'es')!;
    fake.failNext = 'rejected';
    await json(await call('POST', `/conversations/${id}/template`, T.alice, { template_id: cita.id, params: {} }), 201);
    const [first] = await outRows(id);
    expect(first).toMatchObject({ status: 'failed', meta: { error_code: 'social_template' } });
    expect(first!.error).toContain('método de pago');

    fake.failNext = 'unavailable';
    await json(await call('POST', `/messages/${first!.id}/retry`, T.alice), 200);
    expect((await outRows(id))[0]).toMatchObject({ status: 'queued', attempts: 1 });
    await runQueue(10);
    expect((await outRows(id))[0]).toMatchObject({ status: 'sent' });
    expect(fake.sent.map((s) => s.idempotencyKey)).toEqual([first!.id]);
  });

  it('82.4a · el panel lista la cuenta de WhatsApp, crea una plantilla que queda en revisión y muestra el motivo si Meta no la acepta; A↔B', async () => {
    const { a, id } = await mine('whatsapp', WA);
    const mia = await json<{ items: Array<{ id: string; via: string; connected: boolean; name: string }> }>(await call('GET', '/whatsapp-templates/channels', T.alice));
    expect(mia.items).toMatchObject([{ id: a.channelId, via: 'zernio', connected: true }]);
    expect((await json<{ items: unknown[] }>(await call('GET', '/whatsapp-templates/channels', T.bob))).items).toEqual([]);

    const creada = await json<Tpl>(await call('POST', `/channels/${a.channelId}/templates`, T.alice, nuevaPlantilla), 201);
    expect(creada).toMatchObject({ name: 'aviso_promo', status: 'pending', sendable: false });
    expect(fake.calls.find((c) => c.op === 'createTemplate')).toMatchObject({ apiKey: API_KEY, detail: { accountId: a.accountId } });
    const sync = await json<{ total: number }>(await call('POST', `/channels/${a.channelId}/templates/sync`, T.alice));
    expect(sync.total).toBeGreaterThan(5);
    expect((await json<Tpls>(await call('GET', `/channels/${a.channelId}/templates`, T.alice))).items.filter((t) => t.name === 'aviso_promo')).toHaveLength(1);
    // En revisión no se puede enviar todavía
    expect((await errorMessage(await call('POST', `/conversations/${id}/template`, T.alice, { template_id: creada.id, params: { 'body:1': 'Marta' } }), 409)).code).toBe('TEMPLATE_NOT_AVAILABLE');

    const rechazada = await errorMessage(await call('POST', `/channels/${a.channelId}/templates`, T.alice, { ...nuevaPlantilla, name: 'otra', body: { text: 'Esto [rechazar] Meta lo niega.', examples: [] } }), 409);
    expect(rechazada.code).toBe('TEMPLATE_REJECTED');
    expect(rechazada.message).toContain('no cumple las políticas');

    for (const r of [await call('GET', `/channels/${a.channelId}/templates`, T.bob), await call('POST', `/channels/${a.channelId}/templates`, T.bob, nuevaPlantilla), await call('POST', `/channels/${a.channelId}/templates/sync`, T.bob), await call('GET', `/conversations/${id}/templates`, T.bob)]) expect(r.status).toBe(404);
    expect(await count('message_templates', ORG_B)).toBe(0);
    const audit = await rows<{ new_value: unknown }>(`SELECT new_value FROM audit_logs WHERE organization_id = $1 AND entity_type = 'message_template'`, [ORG_A]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('promoción');
  });

  it('82.4a · una cuenta desconectada muestra lo que había y no deja sincronizar ni crear; Messenger e Instagram no tienen plantillas', async () => {
    const { a, id } = await mine('whatsapp', WA);
    expect((await offered(id)).items.length).toBeGreaterThan(5);
    await json(await call('DELETE', `/social/accounts/${a.socialId}`, T.alice));
    const after = await json<Tpls>(await call('GET', `/channels/${a.channelId}/templates`, T.alice));
    expect(after.items.length).toBeGreaterThan(5);
    expect((await errorMessage(await call('POST', `/channels/${a.channelId}/templates/sync`, T.alice), 409)).code).toBe('CHANNEL_DISCONNECTED');
    expect((await errorMessage(await call('POST', `/channels/${a.channelId}/templates`, T.alice, nuevaPlantilla), 409)).code).toBe('CHANNEL_DISCONNECTED');

    const page = await link(T.alice, 'facebook');
    expect((await call('GET', `/channels/${page.channelId}/templates`, T.alice)).status).toBe(404);
    expect((await call('POST', `/channels/${page.channelId}/templates`, T.alice, nuevaPlantilla)).status).toBe(404);
    expect((await json<{ items: Array<{ id: string }> }>(await call('GET', '/whatsapp-templates/channels', T.alice))).items.map((c) => c.id)).toEqual([a.channelId]);
  });

  it('82.4a · la tarea periódica sincroniza las cuentas de WhatsApp conectadas con Zernio', async () => {
    const { a } = await mine('whatsapp', WA);
    expect(await app.get(TemplatesSyncJob, { strict: false }).run()).toBe(1);
    expect(await count('message_templates', ORG_A)).toBeGreaterThan(5);
    expect((await json<Tpls>(await call('GET', `/channels/${a.channelId}/templates`, T.alice))).synced_at).not.toBeNull();
  });

  it('lo programado nunca usa «agente humano»: «Enviar ahora» pasadas las 24 h no sale', async () => {
    const { id } = await mine();
    const s = await json<{ id: string }>(await call('POST', `/conversations/${id}/scheduled`, T.alice, { text: 'Recordatorio', send_at: new Date(Date.now() + 3_600_000).toISOString() }), 201);
    await inboundAgo(id, 30);
    expect((await errorMessage(await call('POST', `/conversations/${id}/scheduled/${s.id}/send`, T.alice), 409)).code).toBe('WINDOW_CLOSED');
    expect(fake.sent).toEqual([]);
    expect(await outRows(id)).toEqual([]);
  });

  it('lo que esperó en cola y se quedó fuera de plazo no sale', async () => {
    const { id } = await mine();
    fake.failNext = 'unavailable';
    await json(await reply(id, 'Hola'), 201);
    expect((await outRows(id))[0]).toMatchObject({ status: 'queued', attempts: 1 });
    await inboundAgo(id, 8 * 24);
    await runQueue(10);
    const [m] = await outRows(id);
    expect(m).toMatchObject({ status: 'failed', meta: { error_code: 'window_closed' } });
    expect(m!.error).toContain('7 días');
    expect(fake.sent).toEqual([]);
  });

  it('un fallo pasajero se reintenta con la misma llave; si el proveedor pide esperar, no gasta intentos', async () => {
    const { id } = await mine();
    fake.failNext = 'rate_limited';
    await json(await reply(id, 'Hola'), 201);
    const [waiting] = await outRows(id);
    expect(waiting).toMatchObject({ status: 'queued', attempts: 0 });
    expect(waiting!.wait).toBeGreaterThan(20);
    expect(waiting!.wait).toBeLessThanOrEqual(31);
    await runQueue(1);
    expect((await outRows(id))[0]).toMatchObject({ status: 'sent', attempts: 1 });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.idempotencyKey).toBe(waiting!.id);
  });

  it('los rechazos quedan a la vista con su explicación', async () => {
    const { id } = await mine();
    for (const [failure, code, text] of [['thread_not_owned', 'social_thread', '«Social Media Connector» (así aparece Zernio)'],['unauthorized', 'social_credentials', 'administrador de la plataforma'], ['rejected', 'social_rejected', 'rechazó']] as const) {
      fake.failNext = failure;
      await json(await reply(id, failure), 201);
      const m = (await outRows(id)).find((x) => x.body === failure)!;
      expect(m).toMatchObject({ status: 'failed', meta: { error_code: code } });
      expect(m.error).toContain(text);
    }
    expect(fake.sent).toEqual([]);
  });

  it('con la cuenta desconectada no se puede escribir', async () => {
    const { id } = await mine();
    await admin.query(`UPDATE channel_accounts SET status = 'disabled' WHERE organization_id = $1`, [ORG_A]);
    expect((await errorMessage(await reply(id, 'Hola'), 409)).code).toBe('CHANNEL_DISABLED');
    expect(fake.sent).toEqual([]);
  });

  async function sendPhoto(id: string, caption: string): Promise<void> {
    const up = await fetch(`${base}/conversations/${id}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${T.alice}`, 'content-type': 'image/png', 'x-filename': 'corte.png' }, body: new Uint8Array(PNG) });
    const att = await json<{ id: string }>(up, 201);
    await json(await call('POST', `/conversations/${id}/media`, T.alice, { attachment_id: att.id, caption }), 201);
  }

  it('un archivo con texto sale con un enlace temporal; el eco de su segunda parte no se duplica', async () => {
    const { a, id } = await mine();
    await sendPhoto(id, 'Así quedó');
    const sent = fake.sent[0]!;
    expect(sent).toMatchObject({ text: 'Así quedó', attachment: { type: 'image', name: null } });
    expect(sent.attachment!.url).toMatch(/^https?:\/\//);
    const [m] = await outRows(id);
    expect(m).toMatchObject({ status: 'sent', external_id: sent.messageIds[0], meta: { echo_ids: [sent.messageIds[1]] } });

    // Los dos ecos que manda la red: el del archivo y el del texto
    for (const externalId of sent.messageIds) {
      const echo = notice(a, { event: 'message.sent', text: 'Así quedó' });
      await received({ ...echo, message: { ...(echo['message'] as Record<string, unknown>), platformMessageId: externalId } });
    }
    expect(await outRows(id)).toHaveLength(1);
  });

  it('si el archivo salió pero el texto no, queda una nota para el equipo', async () => {
    const { id } = await mine();
    fake.textFailsNext = true;
    await sendPhoto(id, 'Así quedó');
    expect((await outRows(id))[0]).toMatchObject({ status: 'sent', meta: { text_failed: true } });
    const notes = await rows<{ body: string }>(`SELECT body FROM messages WHERE conversation_id = $1 AND sender_type = 'system'`, [id]);
    expect(notes.map((n) => n.body).join(' ')).toContain('no aceptó el texto');
  });

  it('los avisos de entregado, leído y no entregado cambian el estado, sin copiar el texto del proveedor', async () => {
    const { a, id } = await mine();
    await json(await reply(id, 'uno'), 201);
    await json(await reply(id, 'dos'), 201);
    const [one, two] = fake.sent.map((s) => s.messageIds[0]);
    await received(statusNotice(a, 'message.delivered', one!));
    expect((await outRows(id))[0]).toMatchObject({ status: 'delivered' });
    await received(statusNotice(a, 'message.read', one!));
    expect((await outRows(id))[0]).toMatchObject({ status: 'read' });
    await received(statusNotice(a, 'message.delivered', one!)); // un estado atrasado no retrocede
    expect((await outRows(id))[0]).toMatchObject({ status: 'read' });
    await received(statusNotice(a, 'message.failed', two!, { error: { code: '131047', message: 'texto del proveedor con datos' } }));
    const failed = (await outRows(id))[1]!;
    expect(failed.status).toBe('failed');
    expect(failed.error).not.toContain('texto del proveedor');
    expect(await count('messages', ORG_A)).toBe(3);
  });

  it('«Reintentar» lo que Meta rechazó DESPUÉS de aceptarlo lo envía de verdad: llave nueva, identificador nuevo y su estado vuelve a contar', async () => {
    const { a, id } = await mine('whatsapp', WA);
    await json(await reply(id, 'Nota importante'), 201);
    const [first] = await outRows(id);
    const old = first!.external_id!;
    await received(statusNotice(a, 'message.failed', old, { error: { code: 131053 } }));
    expect((await outRows(id))[0]).toMatchObject({ status: 'failed' });

    await json(await call('POST', `/messages/${first!.id}/retry`, T.alice), 200);
    // El proveedor repite su respuesta si recibe la misma llave: con otra llave sale un mensaje nuevo
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]!.idempotencyKey).not.toBe(fake.sent[0]!.idempotencyKey);
    const again = fake.sent[1]!.messageIds[0]!;
    expect((await outRows(id))[0]).toMatchObject({ status: 'sent', external_id: again, error: null });

    // El estado del intento anterior ya no le afecta; el del nuevo sí
    await received(statusNotice(a, 'message.failed', old, { error: { code: 131053 } }));
    expect((await outRows(id))[0]).toMatchObject({ status: 'sent' });
    const echo = notice(a, { ...WA, event: 'message.sent', text: 'Nota importante' });
    await received({ ...echo, message: { ...(echo['message'] as Record<string, unknown>), platformMessageId: old } });
    expect(await outRows(id)).toHaveLength(1);
    await received(statusNotice(a, 'message.delivered', again));
    expect((await outRows(id))[0]).toMatchObject({ status: 'delivered' });

    // Un segundo rechazo vuelve a poder reintentarse, otra vez con una llave distinta
    await admin.query(`UPDATE messages SET status = 'failed' WHERE id = $1`, [first!.id]);
    await json(await call('POST', `/messages/${first!.id}/retry`, T.alice), 200);
    expect(new Set(fake.sent.map((s) => s.idempotencyKey)).size).toBe(3);
  });

  /** Graba y envía una nota de voz como lo hace el navegador (WebM, que el servidor convierte a OGG/Opus). */
  async function sendVoice(id: string, mime = 'audio/webm', bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])): Promise<void> {
    const up = await fetch(`${base}/conversations/${id}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${T.alice}`, 'content-type': mime, 'x-filename': 'nota' }, body: new Uint8Array(bytes) });
    const att = await json<{ id: string }>(up, 201);
    await json(await call('POST', `/conversations/${id}/media`, T.alice, { attachment_id: att.id }), 201);
  }

  it('por WhatsApp un audio OGG sale como nota de voz y su enlace declara el códec Opus', async () => {
    const { id } = await mine('whatsapp', WA);
    await sendVoice(id);
    expect(fake.sent[0]!.attachment).toMatchObject({ type: 'audio', voiceNote: true });
    expect(new URL(fake.sent[0]!.attachment!.url).searchParams.get('type')).toBe('audio/ogg; codecs=opus');
  });

  it('un MP3 no se marca como nota de voz, y en Messenger tampoco', async () => {
    const wa = await mine('whatsapp', WA);
    await sendVoice(wa.id, 'audio/mpeg', Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]));
    expect(fake.sent[0]!.attachment!.voiceNote).toBeUndefined();
    expect(new URL(fake.sent[0]!.attachment!.url).searchParams.get('type')).toBe('audio/mpeg');
  });

  it('en Messenger una grabación sale como audio normal', async () => {
    const { id } = await mine();
    await sendVoice(id);
    expect(fake.sent[0]!.attachment!.type).toBe('audio');
    expect(fake.sent[0]!.attachment!.voiceNote).toBeUndefined();
  });

  it('A↔B: nadie responde la conversación de otra empresa y cada envío sale por su propia cuenta', async () => {
    const a = await mine();
    const b = await mine('instagram', { participant: '900000001', name: 'Lucía' }, T.bob);
    expect((await reply(a.id, 'intruso', T.bob)).status).toBe(404);
    expect(fake.sent).toEqual([]);
    await json(await reply(b.id, 'Hola Lucía', T.bob), 201);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ accountId: b.a.accountId, conversationId: 'conv-900000001' });
    expect(await runQueue(10)).toBe(0);
    expect((await call('POST', `/conversations/${b.id}/messages`, T.alice, { text: 'intruso' })).status).toBe(404);
  });

  it('una cita no admite recordatorios que saldrían fuera de las 24 h: todavía no hay plantillas', async () => {
    const { id } = await mine();
    const book = (reminders: number[], key: string) => call('POST', '/appointments', T.alice, { conversation_id: id, starts_at: new Date(Date.now() + 3 * 86_400_000).toISOString(), duration_minutes: 30, kind: 'Valoración', reminders }, { 'idempotency-key': key });
    const refused = await json<{ error: { details: Array<{ code: string }> } }>(await book([1440], 'cita-zernio-0001'), 400);
    expect(refused.error.details.map((d) => d.code)).toContain('no_templates');
    await json(await book([], 'cita-zernio-0002'), 201);
  });
});

describe('ADR-85 · iniciar una conversación por WhatsApp vía Zernio', () => {
  const PHONE = '593987009999';
  const CONTACT: Opts = { participant: PHONE, sender: { id: PHONE, phoneNumber: `+${PHONE}`, name: 'Marta' } };
  interface Out { id: string; status: string; external_id: string | null; error: string | null; meta: Record<string, unknown>; kind: string }
  const outRows = (id: string): Promise<Out[]> => rows<Out>(`SELECT id, status, external_id, error, meta, kind FROM messages WHERE conversation_id = $1 AND direction = 'out' AND status <> 'internal' ORDER BY sent_at, id`, [id]);
  const peerOf = async (id: string): Promise<string> => (await rows<{ peer_id: string }>(`SELECT peer_id FROM conversations WHERE id = $1`, [id]))[0]!.peer_id;
  const runQueue = (inMinutes: number): Promise<number> => TenantContext.run({ organizationId: ORG_A }, () => app.get(OutboundDispatcher, { strict: false }).runDue(new Date(Date.now() + inMinutes * 60_000)));

  async function setup(): Promise<{ a: Linked; contact: string; template: string }> {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    const contact = (await rows<{ id: string }>(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Marta') RETURNING id`, [ORG_A]))[0]!.id;
    await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [ORG_A, contact, `+${PHONE}`]);
    await json(await call('POST', `/channels/${a.channelId}/templates/sync`, T.alice));
    const template = (await rows<{ id: string }>(`SELECT id FROM message_templates WHERE channel_account_id = $1 AND name = 'bienvenida' AND language = 'es'`, [a.channelId]))[0]!.id;
    return { a, contact, template };
  }
  const start = (contact: string, body: unknown) => call('POST', `/contacts/${contact}/conversation/start`, T.alice, body, { 'idempotency-key': `k-${randomUUID()}` });

  it('abre la conversación con la plantilla, guarda la conversación del proveedor y lo siguiente sale a ella; el eco no duplica aunque traiga otro identificador', async () => {
    const { a, contact, template } = await setup();
    const opts = await json<{ connections: Array<{ id: string; kind: string; mode: string; blocked: string | null }> }>(await call('GET', `/contacts/${contact}/conversation/start-options`, T.alice));
    expect(opts.connections).toEqual([expect.objectContaining({ id: a.channelId, kind: 'whatsapp_social', mode: 'template', blocked: null })]);
    expect((await json<{ error: { code: string } }>(await start(contact, { channel_id: a.channelId, text: 'Hola' }), 409)).error.code).toBe('WINDOW_CLOSED');

    const out = await json<{ conversation_id: string; message: { status: string; kind: string } }>(await start(contact, { channel_id: a.channelId, template_id: template, params: {} }), 201);
    expect(out.message).toMatchObject({ kind: 'template', status: 'sent' });
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ accountId: a.accountId, participantId: PHONE, template: { name: 'bienvenida', language: 'es' } });
    expect(fake.sent).toEqual([]);
    const conversation = fake.started[0]!.conversationId;
    expect(await peerOf(out.conversation_id)).toBe(conversation);
    const [m] = await outRows(out.conversation_id);
    expect(m).toMatchObject({ status: 'sent', external_id: fake.started[0]!.messageId });

    // El eco de Zernio: su identificador interno es el que devolvió al abrir, y el de WhatsApp es otro
    const echo = notice(a, { ...CONTACT, event: 'message.sent', conversationId: conversation });
    await received({ ...echo, message: { ...(echo['message'] as Record<string, unknown>), id: fake.started[0]!.messageId, platformMessageId: 'wamid.del-eco' } });
    expect(await outRows(out.conversation_id)).toEqual([expect.objectContaining({ id: m!.id, external_id: 'wamid.del-eco' })]);

    // El cliente contesta: entra en la MISMA conversación y ya se le responde con texto, a la conversación del proveedor
    await received(notice(a, { ...CONTACT, conversationId: conversation }));
    expect(await count('conversations', ORG_A)).toBe(1);
    await json(await call('POST', `/conversations/${out.conversation_id}/messages`, T.alice, { text: 'Gracias' }), 201);
    expect(fake.sent[0]).toMatchObject({ conversationId: conversation, text: 'Gracias' });
  });

  it('si no se sabe si la plantilla salió, no se reintenta solo; reintentar es decisión de la persona', async () => {
    const { a, contact, template } = await setup();
    fake.failNext = 'unavailable';
    const out = await json<{ conversation_id: string; message: { status: string } }>(await start(contact, { channel_id: a.channelId, template_id: template, params: {} }), 201);
    const [m] = await outRows(out.conversation_id);
    expect(m).toMatchObject({ status: 'failed', meta: { error_code: 'social_unsure' } });
    expect(m!.error).toContain('antes de reintentar');
    expect(await peerOf(out.conversation_id)).toBe(`new:${PHONE}`);
    await runQueue(30);
    expect(fake.calls.filter((c) => c.op === 'startConversation')).toHaveLength(1);

    await json(await call('POST', `/messages/${m!.id}/retry`, T.alice), 200);
    expect(fake.started).toHaveLength(1);
    expect(await peerOf(out.conversation_id)).toBe(fake.started[0]!.conversationId);
  });
});

describe('Zernio · WhatsApp con la forma real de los avisos (V30)', () => {
  it('conversation.started y account.connected se aceptan sin guardar nada ni contarse como no compatibles', async () => {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    await received(real.accountConnected(a));
    await received(real.conversationStarted(a));
    for (const table of ['webhook_events', 'webhook_ignored', 'conversations', 'contacts']) expect(await count(table, ORG_A), table).toBe(0);
  });

  it('entra el mensaje, lo escrito en Zernio no se duplica y los estados avanzan sin retroceder', async () => {
    await configurePlatform();
    const a = await link(T.alice, 'whatsapp');
    await received(real.conversationStarted(a));
    await received(real.received(a, 1, 'hola'));
    const [conv] = await listConvs(T.alice);
    expect(conv).toMatchObject({ unread_count: 1, contact: { name: 'Cliente Prueba', phone: `+${real.CUSTOMER_DIGITS}` }, channel: { id: a.channelId, kind: 'social', network: 'whatsapp' } });
    expect(await rows(`SELECT value FROM contact_identities WHERE organization_id = $1 AND kind = 'wa_bsuid'`, [ORG_A])).toEqual([{ value: real.CUSTOMER_BSUID }]);

    // Lo escrito desde la bandeja de Zernio entra una vez, como respuesta de una persona
    const written = real.sent(a, 2, 'respuesta desde Zernio');
    await received(written);
    await received(written);
    expect(await count('messages', ORG_A)).toBe(2);
    expect((await thread(T.alice, conv!.id)).find((m) => m.direction === 'out')).toMatchObject({ sender_type: 'human', text: 'respuesta desde Zernio', extra: { origin: 'external' } });

    // Lo nuestro: su eco no crea otro mensaje
    await json(await call('POST', `/conversations/${conv!.id}/take`, T.alice));
    await json(await call('POST', `/conversations/${conv!.id}/messages`, T.alice, { text: 'desde Sales Smart' }), 201);
    const ours = fake.sent[0]!.messageIds[0]!;
    expect(fake.sent[0]).toMatchObject({ accountId: a.accountId, conversationId: real.CONVERSATION_ID });
    await received(real.sent(a, 3, 'desde Sales Smart', ours));
    expect(await count('messages', ORG_A)).toBe(3);

    const state = async () => (await rows<{ status: string }>(`SELECT status FROM messages WHERE organization_id = $1 AND external_id = $2`, [ORG_A, ours]))[0]!.status;
    await received(real.status(a, 4, 'message.delivered', ours));
    await received(real.status(a, 5, 'message.delivered', ours)); // llegan dos
    expect(await state()).toBe('delivered');
    await received(real.status(a, 6, 'message.read', ours));
    await received(real.status(a, 7, 'message.delivered', ours));
    expect(await state()).toBe('read');
    expect(await count('messages', ORG_A)).toBe(3);
    expect(await count('contacts', ORG_A)).toBe(1);
  });
});

describe('Automatizaciones · plantillas por WhatsApp vía Zernio', () => {
  const PHONE = '593987008888';
  const runQueue = (): Promise<number> => TenantContext.run({ organizationId: ORG_A }, () => app.get(OutboundDispatcher, { strict: false }).runDue(new Date(Date.now() + 60_000)));
  const runRules = (): Promise<number> => app.get(AutomationsJob, { strict: false }).run(new Date());

  async function setup(platform: SocialPlatform = 'whatsapp'): Promise<{ a: Linked; template: string }> {
    await configurePlatform();
    const a = await link(T.alice, platform);
    if (platform !== 'whatsapp') return { a, template: randomUUID() };
    await json(await call('POST', `/channels/${a.channelId}/templates/sync`, T.alice));
    const template = (await rows<{ id: string }>(`SELECT id FROM message_templates WHERE channel_account_id = $1 AND name = 'bienvenida' AND language = 'es'`, [a.channelId]))[0]!.id;
    return { a, template };
  }
  const rule = (channel: string, template: string) => ({ name: 'Bienvenida', trigger: { type: 'contact_created', filter: {} }, conditions: [], actions: [{ type: 'send_template', channel_id: channel, template_id: template, params: {} }] });
  const newContact = async (): Promise<void> => {
    await json(await call('POST', '/contacts', T.alice, { name: 'Marta', phones: [`+${PHONE}`] }), 201);
  };

  it('la regla abre la conversación en Zernio con la plantilla; la segunda vez escribe a la conversación ya abierta, aunque se haya finalizado', async () => {
    const { a, template } = await setup();
    const r = await json<{ id: string }>(await call('POST', '/automations', T.alice, rule(a.channelId, template)), 201);
    await json(await call('POST', `/automations/${r.id}/activate`, T.alice));
    await newContact();
    await runRules();
    await runQueue();
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ accountId: a.accountId, participantId: PHONE, template: { name: 'bienvenida', language: 'es' } });
    const conversation = fake.started[0]!.conversationId;
    const [conv] = await rows<{ id: string; peer_id: string; contact_id: string }>(`SELECT id, peer_id, contact_id FROM conversations`);
    expect(conv!.peer_id).toBe(conversation);
    expect(await rows(`SELECT sender_type, kind, status FROM messages WHERE conversation_id = $1 AND direction = 'out' AND status <> 'internal'`, [conv!.id])).toEqual([{ sender_type: 'automation', kind: 'template', status: 'sent' }]);

    await admin.query(`UPDATE conversations SET status = 'closed' WHERE id = $1`, [conv!.id]);
    await TenantContext.run({ organizationId: ORG_A }, async () => {
      const [{ AutomationEnqueueService }, { Database }] = await Promise.all([import('../../src/modules/automations/automation-enqueue.service'), import('../../src/db')]);
      const { automations } = await import('../../src/db');
      const { eq } = await import('drizzle-orm');
      await app.get(Database, { strict: false }).withTenant(async (tx) => {
        const [row] = await tx.select().from(automations).where(eq(automations.id, r.id));
        await app.get(AutomationEnqueueService, { strict: false }).callRule(tx, row!, conv!.contact_id, null, 'prueba-segunda-vez');
      });
    });
    await runRules();
    await runQueue();
    expect(fake.started).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ conversationId: conversation, template: { name: 'bienvenida' } });
  });

  it('una conexión sin plantillas (Messenger) o de otra empresa no se puede elegir en la regla', async () => {
    const { a } = await setup('facebook');
    const r = await call('POST', '/automations', T.alice, rule(a.channelId, randomUUID()));
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('no admite plantillas');
    const theirs = await setup();
    expect((await call('POST', '/automations', T.bob, rule(theirs.a.channelId, theirs.template))).status).toBe(400);
  });
});
