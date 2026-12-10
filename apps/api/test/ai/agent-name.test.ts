// Tres mejoras · Parte 1 — la IA actualiza el nombre del contacto (herramienta update_contact_name). Servidor, base real (RLS) y A↔B.
import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CoreModule } from '../../src/core.module';
import { DbModule } from '../../src/db';
import { configureApp, HttpModule } from '../../src/http';
import { AgentRuntimeService, AI_PROVIDER, AiModule, FakeAiProvider, KnowledgeProcessorService } from '../../src/modules/ai';
import { AuthModule, LocalAccessResolver } from '../../src/modules/auth';
import { OrgDirectoryService, OrganizationsModule } from '../../src/modules/organizations';
import { AiModelPricesService, AiPricingService } from '../../src/modules/platform';
import { Argon2idHasher } from '../../src/security';
import { TenantContext } from '../../src/tenant';
import { ORG_A, ORG_B, TEST_AUTH_KEY } from '../support/constants';
import { requireDb } from '../support/harness';

@Module({ imports: [CoreModule, DbModule, AuthModule, OrganizationsModule, AiModule, HttpModule.forRoot({ accessResolver: LocalAccessResolver, imports: [AuthModule] })] })
class TestAppModule {}

const info = requireDb();
const PW = 'Correct-Horse-9!';
const IDS = {
  platformOrg: '00000000-0000-4000-8000-0000000000f0',
  alice: 'a0000000-0000-4000-8000-00000000000a', // administradora de A
  carol: 'c0000000-0000-4000-8000-0000000000c3', // asesora de A
  bob: 'b0000000-0000-4000-8000-00000000000b', // administrador de B
};
const HORARIOS = 'Nuestro horario de atención es de lunes a viernes de 9 a 18 horas. Los sábados atendemos hasta el mediodía.';

let admin: Client;
let app: INestApplication;
let base = '';
let hash = '';
let ai: FakeAiProvider;
let T: Record<'alice' | 'carol' | 'bob', string>;
let channelA = '';
let channelB = '';
const saved = { ...process.env };

async function seed(): Promise<void> {
  await admin.query('TRUNCATE ai_tool_calls, tasks, custom_field_values, custom_field_definitions, ai_conversation_state, agent_test_runs, agent_channels, agent_documents, agents, document_chunks, knowledge_documents, messages, conversations, contact_phones, contacts, channel_accounts, ai_holds, ai_ledger, ai_wallets, ai_org_pricing, audit_logs, access_sessions, sessions, auth_throttle, organization_members, organizations, users CASCADE');
  await admin.query(`UPDATE ai_pricing SET usd_per_credit = 0.01, global_margin_pct = 100`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.02, usd_per_1m_output = 0 WHERE model = 'text-embedding-3-small'`);
  await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`);
  await admin.query(`UPDATE trial_config SET welcome_credits = 1000`);
  for (const [id, kind, name] of [[IDS.platformOrg, 'platform', 'Plataforma'], [ORG_A, 'client', 'Barbería Norte'], [ORG_B, 'client', 'Estudio Luna']] as const) {
    await admin.query(`INSERT INTO organizations(id,kind,name,timezone) VALUES ($1,$2,$3,'UTC')`, [id, kind, name]);
  }
  for (const [id, email, name] of [[IDS.alice, 'alice@a.test', 'Alicia Torres'], [IDS.carol, 'carol@a.test', 'Carolina Vera'], [IDS.bob, 'bob@b.test', 'Beto Luna']] as const) {
    await admin.query(`INSERT INTO users(id,email,password_hash,status,email_verified_at,full_name) VALUES ($1,$2,$3,'active',now(),$4)`, [id, email, hash, name]);
  }
  for (const [u, o, r] of [[IDS.alice, ORG_A, 'client_admin'], [IDS.carol, ORG_A, 'advisor'], [IDS.bob, ORG_B, 'client_admin']] as const) {
    await admin.query(`INSERT INTO organization_members(id,user_id,organization_id,role) VALUES (gen_random_uuid(),$1,$2,$3)`, [u, o, r]);
  }
  channelA = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas') RETURNING id`, [ORG_A])).rows[0].id as string;
  channelB = (await admin.query(`INSERT INTO channel_accounts(id, organization_id, provider, name) VALUES (gen_random_uuid(), $1, 'meta_cloud', 'Ventas B') RETURNING id`, [ORG_B])).rows[0].id as string;
}

type Row = Record<string, unknown>;
const json = async <X,>(r: Response): Promise<X> => (await r.json()) as X;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(email: string): Promise<string> {
  const r = await call('POST', '/auth/login', undefined, { email, password: PW, token_transport: 'body' });
  expect(r.status, `login ${email}`).toBe(200);
  return ((await r.json()) as { access_token: string }).access_token;
}
const inOrg = <R,>(org: string, fn: () => Promise<R>): Promise<R> => TenantContext.run({ organizationId: org, userId: org === ORG_A ? IDS.alice : IDS.bob }, fn);
const runtime = () => app.get(AgentRuntimeService);
/** Una pasada de la tarea para la empresa. */
const tick = (at: Date = new Date(), org = ORG_A) => inOrg(org, () => runtime().runDue(at));

/** Un agente activo atendiendo la conexión de la empresa A (con la biblioteca de horarios si se pide). */
async function liveAgent(opts: { docs?: boolean; patch?: Record<string, unknown>; token?: string; channel?: string } = {}): Promise<string> {
  const token = opts.token ?? T.alice;
  const id = ((await (await call('POST', '/agents', token, { name: 'Sofía' })).json()) as { id: string }).id;
  expect((await call('PATCH', `/agents/${id}`, token, { personality: 'Cálida y cercana.', objective: 'Ayudar con horarios', active: true, ...opts.patch })).status).toBe(200);
  if (opts.docs) {
    const r = await fetch(`${base}/knowledge/documents`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('horarios.txt'), authorization: `Bearer ${token}` }, body: Buffer.from(HORARIOS) });
    expect(r.status).toBe(201);
    const docId = ((await r.json()) as { id: string }).id;
    await inOrg(token === T.bob ? ORG_B : ORG_A, () => app.get(KnowledgeProcessorService).runDue(new Date(Date.now() + 1000)));
    expect((await call('PUT', `/agents/${id}/documents`, token, { document_ids: [docId] })).status).toBe(200);
  }
  expect((await call('PUT', `/agents/${id}/channels`, token, { channel_ids: [opts.channel ?? channelA] })).status).toBe(200);
  return id;
}

let seq = 0;
interface Mk { org?: string; status?: string; owner?: string | null }
async function mkConv(o: Mk = {}): Promise<{ id: string; contact: string }> {
  seq += 1;
  const org = o.org ?? ORG_A;
  const channel = org === ORG_B ? channelB : channelA;
  const status = o.status ?? 'unassigned';
  const owner = status === 'unassigned' ? null : (o.owner ?? IDS.carol);
  const contact = (await admin.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, `Cliente ${seq}`, owner])).rows[0].id as string;
  await admin.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, `+59398700${String(seq).padStart(4, '0')}`]);
  const id = (
    await admin.query(
      `INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id, closed_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now(), now(), 0, $7, $8) RETURNING id`,
      [org, contact, channel, status, owner, owner ? new Date() : null, `5939870${String(seq).padStart(4, '0')}`, status === 'closed' ? new Date() : null],
    )
  ).rows[0].id as string;
  return { id, contact };
}
let extSeq = 0;
/** Un mensaje del cliente (por omisión, de texto y de ahora). */
async function inbound(conv: string, text: string | null, over: { kind?: string; at?: Date; org?: string } = {}): Promise<void> {
  extSeq += 1;
  const org = over.org ?? ORG_A;
  await admin.query(
    `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', $5, $6, 'received', $7)`,
    [org, conv, org === ORG_B ? channelB : channelA, `wamid.RT${extSeq}`, over.kind ?? 'text', text, over.at ?? new Date()],
  );
}
const messagesOf = async (conv: string) => (await admin.query(`SELECT * FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows as Row[];
const aiMessages = async (conv: string) => (await messagesOf(conv)).filter((m) => m['sender_type'] === 'ai');
const notes = async (conv: string) => (await messagesOf(conv)).filter((m) => m['kind'] === 'note').map((m) => String(m['body']));

beforeAll(async () => {
  admin = new Client({ connectionString: info.adminDbUrl });
  await admin.connect();
  hash = await new Argon2idHasher().hash(PW);
  for (const k of ['FRONTEND_BASE_URL', 'MAIL_PROVIDER', 'CAPTCHA_PROVIDER', 'STORAGE_PROVIDER', 'VIRUS_SCANNER', 'AUDIO_TRANSCODER', 'AI_PROVIDER']) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL_APP: info.rwUrl, DATABASE_URL_PLATFORM: info.platformUrl, DATABASE_URL_IDENTITY: info.identityUrl, AUTH_THROTTLE_KEY: TEST_AUTH_KEY, FRONTEND_BASE_URL: 'http://localhost:5173', MAIL_PROVIDER: 'console', CAPTCHA_PROVIDER: 'fake', STORAGE_PROVIDER: 'fake', VIRUS_SCANNER: 'fake', AI_PROVIDER: 'fake' });
  delete process.env['DATABASE_URL_OWNER'];
  app = await NestFactory.create(TestAppModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/v1`;
  ai = app.get<FakeAiProvider>(AI_PROVIDER);
});
afterAll(async () => { await admin.query(`UPDATE ai_model_prices SET usd_per_1m_input = 0.15, usd_per_1m_output = 0.60 WHERE model = 'gpt-4o-mini'`); await app.close(); await admin.end(); process.env = saved; });
beforeEach(async () => {
  await seed();
  app.get(OrgDirectoryService).invalidate();
  app.get(AiPricingService).invalidate();
  app.get(AiModelPricesService).invalidate();
  ai.calls.length = 0;
  ai.keysSeen.length = 0;
  ai.clearFailures();
  ai.chatResult = null;
  ai.requiresCredentials = false;
  ai.tokensPerInput = null;
  ai.chatReply = () => 'Con gusto te ayudo';
  T = { alice: await login('alice@a.test'), carol: await login('carol@a.test'), bob: await login('bob@b.test') };
});


// ── ayudas de esta prueba ────────────────────────────────────────────────────
let n = 0;
const tc = (name: string, args: unknown, raw?: string) => ({ id: `call_${++n}`, name, arguments: raw ?? JSON.stringify(args) });
/** El modelo pide estas herramientas en su primera respuesta y, al recibir los resultados, contesta `final`. */
const modelCalls = (calls: Array<ReturnType<typeof tc>>, final = 'Anotado, ¡gracias!'): void => {
  ai.chatResult = (req) => (req.messages.some((m) => m.role === 'tool') ? { text: final } : { toolCalls: calls });
};
const chatCalls = () => ai.calls.filter((c) => c.kind === 'chat') as unknown as Array<{ kind: 'chat'; request: { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string }> } }>;
const toolRows = async (conv: string) => (await admin.query(`SELECT * FROM ai_tool_calls WHERE conversation_id = $1 ORDER BY created_at, id`, [conv])).rows as Row[];
/** Estas pruebas no cargan documentos: sin respaldo dos veces seguidas el agente pasa a una persona (otra regla); aquí se reinicia la racha para seguir probando herramientas. */
const keepGoing = (conv: string) => admin.query(`UPDATE ai_conversation_state SET unsupported_streak = 0 WHERE conversation_id = $1`, [conv]);

const setSource = (contact: string, source: string, name?: string) => admin.query(`UPDATE contacts SET name_source = $2${name ? ', name = $3' : ''} WHERE id = $1`, name ? [contact, source, name] : [contact, source]);
const contactRow = async (id: string) => (await admin.query(`SELECT name, name_source, updated_at FROM contacts WHERE id = $1`, [id])).rows[0] as Row;
const nameAudit = async () => (await admin.query(`SELECT * FROM audit_logs WHERE entity_type = 'contact' AND field = 'name' AND source = 'ai' ORDER BY at, id`)).rows as Row[];
const nameCalls = async (conv: string) => (await toolRows(conv)).filter((r) => r['tool'] === 'update_contact_name');

describe('opción del agente', () => {
  it('update_name_enabled: apagada por omisión, se guarda, se audita y viene en la vista', async () => {
    const id = await liveAgent();
    expect(await json<{ update_name_enabled: boolean }>(await call('GET', `/agents/${id}`, T.alice))).toMatchObject({ update_name_enabled: false });
    const r = await call('PATCH', `/agents/${id}`, T.alice, { update_name_enabled: true });
    expect(r.status).toBe(200);
    expect(await json<{ update_name_enabled: boolean }>(r)).toMatchObject({ update_name_enabled: true });
    expect((await admin.query(`SELECT 1 FROM audit_logs WHERE entity_id = $1 AND field = 'update_name_enabled'`, [id])).rowCount).toBe(1);
    // una asesora no administra agentes
    expect((await call('PATCH', `/agents/${id}`, T.carol, { update_name_enabled: false })).status).toBe(403);
  });
});

describe('actualizar el nombre del contacto (en vivo)', () => {
  it('con la opción apagada no se ofrece la herramienta', async () => {
    await liveAgent();
    const c = await mkConv({ status: 'pending' });
    await inbound(c.id, 'Hola, soy Juan Pérez');
    await tick();
    expect(chatCalls()[0]!.request.tools?.map((t) => t.name) ?? []).not.toContain('update_contact_name');
  });

  it('cambia el nombre de un perfil: queda name_source=ai, auditoría de origen IA, registro de la llamada y una nota', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan 🔥');
    const before = (await contactRow(c.contact))['updated_at'] as Date;
    await inbound(c.id, 'Hola, me llamo Juan Pérez');
    modelCalls([tc('update_contact_name', { name: 'juan pérez' })]);
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan Pérez', name_source: 'ai' });
    expect(((await contactRow(c.contact))['updated_at'] as Date).getTime()).toBeGreaterThan(before.getTime());
    expect(chatCalls()[0]!.request.tools?.map((t) => t.name)).toContain('update_contact_name');
    const audit = await nameAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ old_value: 'Juan 🔥', new_value: 'Juan Pérez', source: 'ai' });
    expect((await nameCalls(c.id))[0]).toMatchObject({ outcome: 'done', args: { name: 'Juan Pérez' } });
    expect((await notes(c.id)).join('|')).toMatch(/actualizó el nombre del contacto de «Juan 🔥» a «Juan Pérez»/);
    expect((await aiMessages(c.id)).map((m) => m['body'])).toEqual(['Anotado, ¡gracias!']);
  });

  it('un nombre automático (el teléfono) se reemplaza aunque lo haya creado una persona', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'manual', '+593987654321');
    await inbound(c.id, 'Soy Ana');
    modelCalls([tc('update_contact_name', { name: 'Ana' })]);
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Ana', name_source: 'ai' });
  });

  it('nunca pisa lo que escribió una persona, una importación o un formulario: ni siquiera se le ofrece la herramienta', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    let at = Date.now();
    for (const source of ['manual', 'import', 'form']) {
      const c = await mkConv({ status: 'pending' });
      await setSource(c.contact, source, 'Pedro Gómez');
      await inbound(c.id, 'Me llamo Juan');
      ai.calls.length = 0;
      modelCalls([tc('update_contact_name', { name: 'Juan' })]);
      at += 10_000;
      await tick(new Date(at));
      expect(await contactRow(c.contact), source).toMatchObject({ name: 'Pedro Gómez', name_source: source });
      expect(chatCalls()[0]!.request.tools?.map((t) => t.name) ?? [], source).not.toContain('update_contact_name');
      // aunque el modelo la pida igual, el servidor lo rechaza
      expect((await nameCalls(c.id))[0], source).toMatchObject({ outcome: 'rejected' });
    }
    expect(await nameAudit()).toHaveLength(0);
  });

  it('un contacto que pidió no recibir mensajes no se toca', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan 🔥');
    await admin.query(`UPDATE contacts SET consent = 'revoked' WHERE id = $1`, [c.contact]);
    await inbound(c.id, 'Soy Juan Pérez');
    modelCalls([tc('update_contact_name', { name: 'Juan Pérez' })]);
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan 🔥', name_source: 'profile' });
    expect((await nameCalls(c.id))[0]).toMatchObject({ outcome: 'rejected' });
    expect(await nameAudit()).toHaveLength(0);
  });

  it('valida el nombre: números, enlaces, símbolos o demasiadas palabras se rechazan con su motivo y no escriben nada', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan 🔥');
    await inbound(c.id, 'Mi nombre es lo que ves');
    modelCalls([tc('update_contact_name', { name: 'https://estafa.com/Juan' })]);
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan 🔥', name_source: 'profile' });
    expect((await nameCalls(c.id))[0]).toMatchObject({ outcome: 'rejected' });
    expect(chatCalls()[1]!.request.messages.find((m) => m.role === 'tool')!.content).toMatch(/solo puede tener letras/);
    // argumentos mal formados
    const d = await mkConv({ status: 'pending' });
    await setSource(d.contact, 'profile', 'Luis 🔥');
    await inbound(d.id, 'Hola');
    ai.calls.length = 0;
    modelCalls([tc('update_contact_name', null, '{no json')]);
    await tick(new Date(Date.now() + 10_000));
    expect(await contactRow(d.contact)).toMatchObject({ name: 'Luis 🔥' });
  });

  it('a lo sumo dos cambios por conversación (el primero y una corrección); el tercero se rechaza', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan 🔥');
    let at = Date.now();
    const say = async (text: string, name: string) => {
      await inbound(c.id, text, { at: new Date(at) });
      modelCalls([tc('update_contact_name', { name })]);
      at += 10_000;
      await keepGoing(c.id);
      await tick(new Date(at));
    };
    await say('Soy Juan', 'Juan');
    await say('Perdón, Juan Carlos', 'Juan Carlos');
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan Carlos', name_source: 'ai' });
    await say('No, Carlos', 'Carlos');
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan Carlos' });
    expect((await nameCalls(c.id)).map((r) => r['outcome'])).toEqual(['done', 'done', 'rejected']);
    expect(await nameAudit()).toHaveLength(2);
  });

  it('si ya se llama así no cambia nada ni audita', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan Pérez');
    await inbound(c.id, 'Soy Juan Pérez');
    modelCalls([tc('update_contact_name', { name: 'Juan Pérez' })]);
    await tick();
    expect((await nameCalls(c.id))[0]).toMatchObject({ outcome: 'unchanged' });
    expect(await contactRow(c.contact)).toMatchObject({ name_source: 'profile' });
    expect(await nameAudit()).toHaveLength(0);
  });

  it('una persona que edita el nombre en la ficha lo vuelve «manual» y la IA ya no lo cambia', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'ai', 'Juan');
    expect((await call('PATCH', `/contacts/${c.contact}`, T.alice, { name: 'Juan Pérez' })).status).toBe(200);
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan Pérez', name_source: 'manual' });
    await inbound(c.id, 'Soy Pedro');
    modelCalls([tc('update_contact_name', { name: 'Pedro' })]);
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan Pérez', name_source: 'manual' });
  });
});

describe('simulador «Probar»', () => {
  it('solo dice qué haría: no escribe el nombre, ni registra la llamada, ni audita', async () => {
    const id = await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Juan 🔥');
    modelCalls([tc('update_contact_name', { name: 'Juan Pérez' })], 'Mucho gusto');
    const r = await call('POST', `/agents/${id}/test`, T.alice, { message: 'Soy Juan Pérez', contact_id: c.contact });
    expect(r.status).toBe(200);
    const body = await json<{ trace: { tool_calls: Array<{ tool: string; outcome: string; detail: string }> } }>(r);
    expect(body.trace.tool_calls.map((t) => `${t.tool}:${t.outcome}`)).toEqual(['update_contact_name:simulated']);
    expect(body.trace.tool_calls[0]!.detail).toMatch(/cambiaría el nombre del contacto a «Juan Pérez»/);
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Juan 🔥', name_source: 'profile' });
    expect(await nameCalls(c.id)).toHaveLength(0);
    expect(await nameAudit()).toHaveLength(0);
  });

  it('con un contacto elegido que una persona nombró, dice que no se cambiaría', async () => {
    const id = await liveAgent({ patch: { update_name_enabled: true } });
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'manual', 'Pedro Gómez');
    modelCalls([tc('update_contact_name', { name: 'Juan' })], 'Listo');
    const body = await json<{ trace: { tool_calls: Array<{ tool: string; outcome: string; detail: string }> } }>(await call('POST', `/agents/${id}/test`, T.alice, { message: 'Soy Juan', contact_id: c.contact }));
    // no se le ofreció la herramienta (el contacto no es renombrable): el modelo no puede usarla
    expect(body.trace.tool_calls.map((t) => t.outcome)).not.toContain('simulated');
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Pedro Gómez' });
  });
});

describe('marca del fake para pruebas en navegador', () => {
  it('«[nombre:Ana Ruiz]» hace que el fake pida guardar ese nombre', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    ai.chatResult = null;
    const c = await mkConv({ status: 'pending' });
    await setSource(c.contact, 'profile', 'Ana 🔥');
    await inbound(c.id, 'Hola [nombre:Ana Ruiz]');
    await tick();
    expect(await contactRow(c.contact)).toMatchObject({ name: 'Ana Ruiz', name_source: 'ai' });
  });
});

describe('aislamiento A↔B y alta de contactos', () => {
  it('el nombre de un contacto de B no se toca desde A, y lo registrado queda en la empresa de cada uno', async () => {
    await liveAgent({ patch: { update_name_enabled: true } });
    const a = await mkConv({ status: 'pending' });
    const b = await mkConv({ org: ORG_B });
    await setSource(a.contact, 'profile', 'Ana 🔥');
    await setSource(b.contact, 'profile', 'Beto 🔥');
    await inbound(a.id, 'Soy Ana');
    modelCalls([tc('update_contact_name', { name: 'Ana' })]);
    await tick();
    expect(await contactRow(a.contact)).toMatchObject({ name: 'Ana', name_source: 'ai' });
    expect(await contactRow(b.contact)).toMatchObject({ name: 'Beto 🔥', name_source: 'profile' });
    expect((await admin.query(`SELECT DISTINCT organization_id FROM audit_logs WHERE field = 'name' AND source = 'ai'`)).rows.map((r) => r.organization_id)).toEqual([ORG_A]);
  });

  it('el contacto creado a mano nace «manual»; el creado por el canal, «profile»', async () => {
    const r = await call('POST', '/contacts', T.alice, { name: 'Luis Mora', phones: ['+593987000111'] });
    expect(r.status).toBe(201);
    expect(await contactRow((await json<{ id: string }>(r)).id)).toMatchObject({ name_source: 'manual' });
  });
});
