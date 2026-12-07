// E2E de V28 · PR 8 («La IA agenda, reprograma y cancela») de punta a punta contra la API y la web COMPILADAS (IA, WhatsApp oficial y almacenamiento de mentira). El fake de IA obedece las marcas
// «[agendar:T1]», «[mover:A1]» y «[cancelar:A1]» del último mensaje del cliente, así que lo que se prueba es todo lo demás: la tarea del agente, las herramientas, las reglas del tipo, la reserva,
// los registros y lo que se ve en la Agenda.
//  1) Tres mensajes seguidos del cliente: el agente agenda una cita, la mueve a otra hora y la cancela, cada vez con su respuesta al cliente y sin cambiar nunca al asesor.
//  2) Lo que no se puede: con el permiso del tipo apagado las herramientas ni se ofrecen y la cita (y la de otro contacto) quedan intactas aunque el cliente pida cancelar.
//  3) La Agenda muestra «Creada / Reprogramada / Cancelada por IA» en claro y oscuro, en escritorio y móvil, sin desborde y con contraste AA.
import { expect, test, type APIRequestContext } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Las credenciales de la plataforma que necesita el recorrido (IA y WhatsApp oficial de mentira) y un tope de acciones de agenda que deja hacer las tres cosas en una conversación. */
async function enableProviders(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  const set = async (service: string, provider: string, values: Record<string, string>): Promise<void> => {
    const c = await request.put(`${apiBase}/v1/platform/providers/${service}/${provider}/credentials`, { headers: root, data: { values } });
    expect(c.status(), await c.text()).toBe(200);
    expect((await request.put(`${apiBase}/v1/platform/providers/${service}/active`, { headers: root, data: { provider } })).status()).toBe(200);
  };
  await set('text_ai', 'openai', { api_key: 'sk-e2e-de-mentira-0123456789' });
  await set('whatsapp_official', 'meta_cloud', { app_id: '1234567890', app_secret: 'app-secret-e2e-v28pr8-0123456789abcdef', verify_token: 'verify-e2e-v28pr8-0123456789' });
  const limits = await request.get(`${apiBase}/v1/platform/ai/limits`, { headers: root });
  expect(limits.status(), await limits.text()).toBe(200);
  const cur = (await limits.json()) as Record<string, number | string>;
  delete cur['updated_at'];
  const put = await request.put(`${apiBase}/v1/platform/ai/limits`, { headers: root, data: { ...cur, agenda_actions_per_conversation: 6 } });
  expect(put.status(), await put.text()).toBe(200);
}

interface Fixture { email: string; token: string; org: string; admin: string; agent: string; channel: string; type: string }

/** Una empresa con un tipo de cita (con los permisos de IA que se pidan), una conexión de WhatsApp oficial y un agente activo con la agenda de citas encendida. */
async function fixture(request: APIRequestContext, tag: string, type: Record<string, unknown> = {}): Promise<Fixture> {
  const { apiBase } = state();
  await enableProviders(request);
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const ok = async <X,>(r: Awaited<ReturnType<APIRequestContext['get']>>, status = 200): Promise<X> => {
    expect(r.status(), await r.text()).toBe(status);
    return (await r.json()) as X;
  };
  const typeId = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/appointment-types`, { headers: json(token), data: { name: 'Consulta', duration_minutes: 30, min_notice_minutes: 60, ai_can_book: true, ai_can_reschedule: true, ai_can_cancel: true, ai_min_notice_minutes: 30, ai_cancel_requires_reason: true, ...type } }), 201)).id;
  const channel = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/channels`, { headers: json(token), data: { name: 'Línea PR8', waba_id: '1234567890123', phone_number_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`, access_token: 'fake-valid-token' } }), 201)).id;
  const agent = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Agendadora' } }), 201)).id;
  await ok(await request.patch(`${apiBase}/v1/agents/${agent}`, { headers: json(token), data: { personality: 'Atiende con amabilidad.', objective: 'Agendar citas', active: true, agenda_enabled: true, transfer_enabled: true } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/channels`, { headers: json(token), data: { channel_ids: [channel] } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/appointment-types`, { headers: json(token), data: { type_ids: [typeId] } }));
  const who = await withDb(async (db) => (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string });
  return { email, token, org: who.org, admin: who.uid, agent, channel, type: typeId };
}

/** Apaga el agente al terminar: así no atiende nada en las pruebas que vengan después. */
async function switchOff(request: APIRequestContext, f: Fixture): Promise<void> {
  await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
}

let seq = 0;
/** Una conversación «pendiente» de la administradora, para que el agente la atienda (con el asesor de la cita ya definido). */
async function conversation(f: Fixture, name: string, phone: string): Promise<{ id: string; contact: string }> {
  return withDb(async (db) => {
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [f.org, name, f.admin])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [f.org, contact, `+${phone}`]);
    const id = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'pending', $4, now() - interval '1 minute', now(), now(), 0, $5) RETURNING id`, [f.org, contact, f.channel, f.admin, phone])).rows[0].id as string;
    return { id, contact };
  });
}
const say = (f: Fixture, conv: string, text: string): Promise<void> =>
  withDb(async (db) => {
    seq += 1;
    // La misma hora para el mensaje y para «último mensaje del cliente», como cuando llega de verdad
    const at = new Date();
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', $5, 'received', $6)`, [f.org, conv, f.channel, `wamid.PR8-${Date.now()}-${seq}`, text, at]);
    await db.query(`UPDATE conversations SET last_inbound_at = $2, last_message_at = $2 WHERE id = $1`, [conv, at]);
  });
interface Appt { id: string; status: string; starts_at: Date; owner_id: string | null; created_via: string; reschedule_count: number; cancel_reason: string | null; cancelled_by: string | null }
const apptsOf = (contact: string): Promise<Appt[]> => withDb(async (db) => (await db.query(`SELECT id, status, starts_at, owner_id, created_via, reschedule_count, cancel_reason, cancelled_by FROM appointments WHERE contact_id = $1 ORDER BY created_at`, [contact])).rows as Appt[]);
const repliesOf = (conv: string): Promise<string[]> => withDb(async (db) => (await db.query(`SELECT body FROM messages WHERE conversation_id = $1 AND sender_type = 'ai' AND kind = 'text' ORDER BY sent_at, id`, [conv])).rows.map((r: { body: string }) => r.body));
const notesOf = (conv: string): Promise<string[]> => withDb(async (db) => (await db.query(`SELECT body FROM messages WHERE conversation_id = $1 AND kind = 'note' ORDER BY sent_at, id`, [conv])).rows.map((r: { body: string }) => r.body));

/** Lo que el agente hizo en la conversación (para entender un fallo del recorrido sin adivinar). */
const diagnose = (conv: string): Promise<string> =>
  withDb(async (db) => {
    const calls = (await db.query(`SELECT tool, outcome, left(coalesce(detail, ''), 200) AS detail FROM ai_tool_calls WHERE conversation_id = $1 ORDER BY created_at, id`, [conv])).rows;
    const st = (await db.query(`SELECT status, reason, last_outcome, turns, handled_until, resumed_at FROM ai_conversation_state WHERE conversation_id = $1`, [conv])).rows;
    const msgs = (await db.query(`SELECT direction, sender_type, kind, left(coalesce(body, ''), 80) AS body FROM messages WHERE conversation_id = $1 ORDER BY sent_at, id`, [conv])).rows;
    return JSON.stringify({ calls, state: st, messages: msgs }, null, 1);
  });
/** Espera una condición y, si no llega, falla con lo que el agente hizo. */
async function until(conv: string, fn: () => Promise<unknown>, expected: unknown): Promise<void> {
  try {
    await expect.poll(fn, { timeout: 90_000, intervals: [1000] }).toEqual(expected);
  } catch (e) {
    throw new Error(`${(e as Error).message}
${await diagnose(conv)}`, { cause: e });
  }
}

test('el cliente pide agendar, mover y cancelar: el agente lo hace con el mismo asesor y la Agenda lo marca «por IA»', async ({ page, request }) => {
  test.setTimeout(420_000);
  const f = await fixture(request, 'v28pr8');
  const conv = await conversation(f, 'Cliente Agenda IA', '593984288001');
  const poll = { timeout: 90_000, intervals: [1000] };

  // 1) Agenda
  await say(f, conv.id, 'Hola, quiero una consulta [agendar:T1]');
  await expect.poll(async () => (await apptsOf(conv.contact)).length, poll).toBe(1);
  await expect.poll(() => repliesOf(conv.id), poll).toContain('Listo, tu cita quedó agendada.');
  const booked = (await apptsOf(conv.contact))[0]!;
  expect(booked).toMatchObject({ status: 'scheduled', owner_id: f.admin, created_via: 'ai', reschedule_count: 0 });

  // 2) Mueve (el asesor no cambia)
  await say(f, conv.id, 'Mejor otro horario por favor [mover:A1]');
  await until(conv.id, async () => (await apptsOf(conv.contact))[0]!.reschedule_count, 1);
  await expect.poll(() => repliesOf(conv.id), poll).toContain('Listo, moví tu cita.');
  const moved = (await apptsOf(conv.contact))[0]!;
  expect(moved.starts_at.getTime()).not.toBe(booked.starts_at.getTime());
  expect(moved).toMatchObject({ status: 'scheduled', owner_id: f.admin });

  // 3) Cancela, con su motivo y sin autor
  await say(f, conv.id, 'Ya no la necesito [cancelar:A1]');
  await until(conv.id, async () => (await apptsOf(conv.contact))[0]!.status, 'cancelled');
  await expect.poll(() => repliesOf(conv.id), poll).toContain('Listo, cancelé tu cita.');
  expect((await apptsOf(conv.contact))[0]).toMatchObject({ cancel_reason: 'Ya no la necesito', cancelled_by: null, owner_id: f.admin });
  const notes = (await notesOf(conv.id)).join('\n');
  expect(notes).toContain('reprogramó la cita');
  expect(notes).toContain('canceló la cita');
  await switchOff(request, f);

  // 4) La Agenda lo dice
  await login(page, f.email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 800 }]) {
      await page.setViewportSize(size);
      await page.goto(`/agenda?appointment=${booked.id}`);
      const d = page.getByRole('dialog', { name: 'Cita' });
      await expect(d.getByText('Creada por IA')).toBeVisible();
      await expect(d.getByText('Reprogramada por IA')).toBeVisible();
      await expect(d.getByText('Cancelada por IA')).toBeVisible();
      const outside = await d.evaluate((el) => [...el.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); const box = el.getBoundingClientRect(); return b.width > 0 && (b.right > box.right + 0.5 || b.left < box.left - 0.5); }).length);
      expect(outside, `${scheme} ${size.width}px`).toBe(0);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${size.width}px`).toEqual([]);
    }
  }
});

test('lo que no se puede: sin el permiso del tipo el agente contesta pero no cambia ninguna cita, ni la del cliente ni la de otro contacto', async ({ request }) => {
  test.setTimeout(240_000);
  const f = await fixture(request, 'v28pr8no', { ai_can_reschedule: false, ai_can_cancel: false });
  const poll = { timeout: 90_000, intervals: [1000] };
  const mine = await conversation(f, 'Cliente Sin Permiso', '593984288002');
  const other = await conversation(f, 'Otro Cliente', '593984288003');
  // Una cita de cada uno, hechas por la administradora
  const when = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();
  const book = async (c: { id: string }, days: number): Promise<void> => {
    const r = await request.post(`${state().apiBase}/v1/appointments`, { headers: { ...json(f.token), 'idempotency-key': `e2e-pr8-${c.id}` }, data: { conversation_id: c.id, starts_at: when(days), duration_minutes: 30, kind: 'Consulta', type_id: f.type } });
    expect(r.status(), await r.text()).toBe(201);
  };
  await book(mine, 3);
  await book(other, 3.5);
  const before = (await apptsOf(mine.contact))[0]!;

  await say(f, mine.id, 'Cancélala por favor [cancelar:A1]');
  // El agente atiende (contesta algo) pero, sin permiso, la herramienta ni se le ofrece: nada cambia
  await expect.poll(() => repliesOf(mine.id).then((r) => r.length), poll).toBeGreaterThan(0);
  expect((await apptsOf(mine.contact))[0]).toMatchObject({ status: 'scheduled', reschedule_count: 0 });
  expect((await apptsOf(mine.contact))[0]!.starts_at.getTime()).toBe(before.starts_at.getTime());
  expect((await apptsOf(other.contact))[0]).toMatchObject({ status: 'scheduled', reschedule_count: 0 });
  await switchOff(request, f);
});
