// ADR-82 82.2 — Entrada de los mensajes de Messenger, Instagram y WhatsApp por Zernio. Ruta cubierta (el registro de endpoints exige que este archivo la escriba tal cual):
//   POST /v1/integrations/zernio/webhook  (pública: firma HMAC del cuerpo exacto; la empresa se decide SOLO por la cuenta social)
// Los avisos tienen la forma documentada por Zernio y observada en el spike de Messenger. Instagram y WhatsApp NO están validados contra avisos reales.
import 'reflect-metadata';
import { createHmac, randomBytes } from 'node:crypto';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AiModule } from '../../src/modules/ai';
import { AppointmentsModule } from '../../src/modules/appointments';
import { AttributionModule } from '../../src/modules/attribution';
import { InboundMediaService, StorageGateway } from '../../src/modules/attachments';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { ChannelsModule } from '../../src/modules/channels';
import { ContactsModule } from '../../src/modules/contacts';
import { InboxModule } from '../../src/modules/inbox';
import { OpportunitiesModule } from '../../src/modules/opportunities';
import { OrganizationsModule } from '../../src/modules/organizations';
import { QueuesModule } from '../../src/modules/queues';
import { FakeSocialProvider, SOCIAL_PROVIDER, SocialModule, type SocialOverview, type SocialPlatform } from '../../src/modules/social';
import { TemplatesModule } from '../../src/modules/templates';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, ContactsModule, ChannelsModule, QueuesModule, OpportunitiesModule, AttributionModule.register(), TemplatesModule, InboxModule, AppointmentsModule, AiModule, SocialModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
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
  await admin.query('TRUNCATE social_routes, social_accounts, social_profiles, provider_credentials, provider_selection, platform_audit, message_attachments, messages, conversations, webhook_events, webhook_ignored, agent_channels, agents, queue_distribution_state, queue_members, channel_accounts, queues, contact_touch_events, contact_identities, contact_tags, contact_phones, contacts, tags, audit_logs, access_sessions, sessions, auth_throttle, trials, organization_members, organizations, users CASCADE');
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

describe('Zernio · mensajes que entran', () => {
  it('Messenger crea un contacto sin teléfono y su conversación; por ahora no se puede responder desde aquí', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    await received(notice(a));
    const [conv] = await listConvs(T.alice);
    expect(conv).toMatchObject({ status: 'unassigned', unread_count: 1, contact: { name: 'Pedro Gómez', phone: null }, channel: { id: a.channelId, kind: 'social', network: 'facebook', state: 'active' } });
    expect(await rows(`SELECT source, channel FROM contacts WHERE organization_id = $1`, [ORG_A])).toEqual([{ source: 'messenger', channel: 'facebook' }]);
    expect(await rows(`SELECT kind, value FROM contact_identities WHERE organization_id = $1`, [ORG_A])).toEqual([{ kind: 'fb_sender', value: '7000000000000001' }]);

    await json(await call('POST', `/conversations/${conv!.id}/take`, T.alice));
    const mine = await json<Conv>(await call('GET', `/conversations/${conv!.id}`, T.alice));
    expect(mine.can).toMatchObject({ reply: false, note: true });
    const sent = await call('POST', `/conversations/${conv!.id}/messages`, T.alice, { text: 'Hola' });
    expect(sent.status).toBe(409);
    expect(await errorCode(sent)).toBe('CHANNEL_SEND_PENDING');
    await json(await call('POST', `/conversations/${conv!.id}/notes`, T.alice, { text: 'Nota interna' }), 201);

    const options = await json<{ can_message: boolean; max_reminders: number; templates: unknown[] }>(await call('GET', `/appointments/options?conversation_id=${conv!.id}`, T.alice));
    expect(options).toMatchObject({ can_message: false, max_reminders: 0, templates: [] });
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

  it('un agente de IA todavía no se puede poner en estas conexiones', async () => {
    await configurePlatform();
    const a = await link(T.alice);
    const options = await json<{ channels: Array<{ id: string }> }>(await call('GET', '/agents/options', T.alice));
    expect(options.channels.map((c) => c.id)).not.toContain(a.channelId);
    const agent = await json<{ id: string }>(await call('POST', '/agents', T.alice, { name: 'Sofía' }), 201);
    const r = await call('PUT', `/agents/${agent.id}/channels`, T.alice, { channel_ids: [a.channelId] });
    expect(r.status).toBe(400);
    expect(await errorCode(r)).toBe('VALIDATION_ERROR');
  });
});
