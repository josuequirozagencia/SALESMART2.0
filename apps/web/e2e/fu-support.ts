// Apoyo de los E2E del seguimiento con IA (ADR-87): una empresa con WhatsApp oficial de mentira, un agente activo con dos pasos y una conversación suya sin respuesta.
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import pg from 'pg';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

export const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

export async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function enableProviders(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  const set = async (service: string, provider: string, values: Record<string, string>): Promise<void> => {
    const c = await request.put(`${apiBase}/v1/platform/providers/${service}/${provider}/credentials`, { headers: root, data: { values } });
    expect(c.status(), await c.text()).toBe(200);
    expect((await request.put(`${apiBase}/v1/platform/providers/${service}/active`, { headers: root, data: { provider } })).status()).toBe(200);
  };
  await set('text_ai', 'openai', { api_key: 'sk-e2e-de-mentira-0123456789' });
  await set('whatsapp_official', 'meta_cloud', { app_id: '1234567890', app_secret: 'app-secret-e2e-fu2-0123456789abcdef', verify_token: 'verify-e2e-fu2-0123456789' });
}

export interface Fixture { email: string; token: string; agent: string; channel: string; conversation: string }

/** Una empresa con una conexión de WhatsApp oficial, un agente activo con dos pasos de seguimiento y una conversación suya con el último mensaje nuestro (sin respuesta desde hace 3 h). */
export async function fixture(request: APIRequestContext, tag: string): Promise<Fixture> {
  const { apiBase } = state();
  await enableProviders(request);
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const ok = async <X,>(r: Awaited<ReturnType<APIRequestContext['get']>>, status = 200): Promise<X> => {
    expect(r.status(), await r.text()).toBe(status);
    return (await r.json()) as X;
  };
  const channel = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/channels`, { headers: json(token), data: { name: 'Línea seguimiento', waba_id: '1234567890123', phone_number_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`, access_token: 'fake-valid-token' } }), 201)).id;
  const agent = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Vendedora' } }), 201)).id;
  await ok(await request.patch(`${apiBase}/v1/agents/${agent}`, { headers: json(token), data: { personality: 'Atiende con amabilidad.', active: true } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/channels`, { headers: json(token), data: { channel_ids: [channel] } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/follow-ups`, { headers: json(token), data: { enabled: true, auto_start: false, steps: [{ delay_minutes: 60, mode: 'ai' }, { delay_minutes: 1440, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, ¿sigues interesado?' }] } }));
  const conversation = await withDb(async (db) => {
    const org = (await db.query(`SELECT organization_id AS org FROM channel_accounts WHERE id = $1`, [channel])).rows[0].org as string;
    const user = (await db.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0].id as string;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente Seguimiento') RETURNING id`, [org])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, '+593984218700', true)`, [org, contact]);
    const id = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now() - interval '5 hours', now() - interval '3 hours', now() - interval '5 hours', 0, '593984218700') RETURNING id`, [org, contact, channel, user])).rows[0].id as string;
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.FU2IN', 'in', 'contact', 'text', 'Hola, me interesa', 'received', now() - interval '5 hours')`, [org, id, channel]);
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.FU2OUT', 'out', 'human', 'text', '¿Te agendo una cita?', 'sent', now() - interval '3 hours')`, [org, id, channel]);
    return id;
  });
  return { email, token, agent, channel, conversation };
}

export async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

export interface ExtraChain { status: 'active' | 'paused' | 'replied' | 'finished_no_reply' | 'cancelled'; total?: number; last?: number; repliedStep?: number; silence?: 'never_replied' | 'stopped_replying' }

/** Otra conversación de la misma empresa (suya, en curso, con el último mensaje nuestro), con la cadena de seguimiento que se pida (o ninguna). Devuelve su id. */
export async function addConversation(f: Fixture, name: string, phone: string, chain?: ExtraChain): Promise<string> {
  return withDb(async (db) => {
    const org = (await db.query(`SELECT organization_id AS org FROM channel_accounts WHERE id = $1`, [f.channel])).rows[0].org as string;
    const user = (await db.query(`SELECT id FROM users WHERE email = $1`, [f.email])).rows[0].id as string;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id`, [org, name])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [org, contact, `+${phone}`]);
    const id = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now() - interval '5 hours', now() - interval '2 hours', now() - interval '5 hours', 0, $5) RETURNING id`, [org, contact, f.channel, user, phone])).rows[0].id as string;
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', 'Hola', 'received', now() - interval '5 hours')`, [org, id, f.channel, `wamid.IN${phone}`]);
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'out', 'human', 'text', '¿Te agendo una cita?', 'sent', now() - interval '2 hours')`, [org, id, f.channel, `wamid.OUT${phone}`]);
    if (chain) {
      const live = chain.status === 'active' || chain.status === 'paused';
      await db.query(
        `INSERT INTO agent_follow_up_chains(id, organization_id, conversation_id, contact_id, agent_id, origin, status, total_steps, last_step_sent, next_send_at, silence_kind, chain_inbound_at, ended_reason, started_at, ended_at, replied_at, replied_step, is_current, paused_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'auto', $5, $6, $7, $8, $9, now() - interval '3 hours', $10, now() - interval '2 hours', $11, $12, $13, true, $14)`,
        [org, id, contact, f.agent, chain.status, chain.total ?? 3, chain.last ?? 0, chain.status === 'active' ? new Date(Date.now() + 3_600_000) : null, chain.silence ?? 'stopped_replying',
          chain.status === 'cancelled' ? 'human_intervened' : chain.status === 'finished_no_reply' ? 'sequence_finished' : null, live ? null : new Date(),
          chain.status === 'replied' ? new Date() : null, chain.status === 'replied' ? (chain.repliedStep ?? 1) : null, chain.status === 'paused' ? new Date() : null],
      );
    }
    return id;
  });
}
