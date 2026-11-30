// E2E de V26 · 26.4, de punta a punta contra la API y la web COMPILADAS (IA, WhatsApp y almacenamiento de mentira). El fake de IA pide las fotos cuando el mensaje lleva la marca [fotos:P1].
//  1) Simulador «Probar»: elige el departamento de la conexión, muestra las fotos que enviaría y NO crea mensajes; a 320 y 390 px, sin desborde y con contraste AA.
//  2) En vivo: llega un mensaje del cliente, el agente contesta, salen el texto y después las dos fotos, y el Inbox lo muestra con la nota interna.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const JPEG = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, n)]);
const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Las credenciales de la plataforma que necesita el recorrido: la IA y WhatsApp oficial (de mentira). */
async function enableProviders(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  const set = async (service: string, provider: string, values: Record<string, string>): Promise<void> => {
    const c = await request.put(`${apiBase}/v1/platform/providers/${service}/${provider}/credentials`, { headers: root, data: { values } });
    expect(c.status(), await c.text()).toBe(200);
    expect((await request.put(`${apiBase}/v1/platform/providers/${service}/active`, { headers: root, data: { provider } })).status()).toBe(200);
  };
  await set('text_ai', 'openai', { api_key: 'sk-e2e-de-mentira-0123456789' });
  await set('whatsapp_official', 'meta_cloud', { app_id: '1234567890', app_secret: 'app-secret-e2e-v264-0123456789abcdef', verify_token: 'verify-e2e-v264-0123456789' });
}

interface Fixture { email: string; token: string; queue: string; agent: string; channel: string }

/** Una empresa con un producto con dos fotos autorizadas, una conexión en ese departamento y un agente activo que puede enviarlas. */
async function fixture(request: APIRequestContext, tag: string): Promise<Fixture> {
  const { apiBase } = state();
  await enableProviders(request);
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const ok = async <X,>(r: Awaited<ReturnType<APIRequestContext['get']>>, status = 200): Promise<X> => {
    expect(r.status(), await r.text()).toBe(status);
    return (await r.json()) as X;
  };
  const assets: string[] = [];
  for (const n of [1, 2]) {
    const a = await ok<{ id: string }>(await request.post(`${apiBase}/v1/library/assets`, { headers: { authorization: `Bearer ${token}`, 'content-type': 'image/jpeg', 'x-filename': `corte-${n}.jpg` }, data: JPEG(n) }), 201);
    await ok(await request.patch(`${apiBase}/v1/library/assets/${a.id}`, { headers: json(token), data: { usable_by_ai: true } }));
    assets.push(a.id);
  }
  const queue = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/queues`, { headers: json(token), data: { name: 'Tienda' } }), 201)).id;
  const product = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/queues/${queue}/products`, { headers: json(token), data: { name: 'Corte de cabello', price: '12.50', description: 'Incluye lavado' } }), 201)).id;
  await ok(await request.put(`${apiBase}/v1/queues/${queue}/products/${product}/photos`, { headers: json(token), data: { asset_ids: assets } }));
  const channel = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/channels`, { headers: json(token), data: { name: 'Línea 26.4', waba_id: '1234567890123', phone_number_id: `10901234264${String(Math.floor(Math.random() * 90) + 10)}`, access_token: 'fake-valid-token' } }), 201)).id;
  await ok(await request.put(`${apiBase}/v1/queues/${queue}/connections`, { headers: json(token), data: { connections: [{ kind: 'channel', id: channel }], move_removed_to: null } }));
  const agent = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Vendedora' } }), 201)).id;
  await ok(await request.patch(`${apiBase}/v1/agents/${agent}`, { headers: json(token), data: { personality: 'Atiende con amabilidad.', active: true, share_products_enabled: true } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/channels`, { headers: json(token), data: { channel_ids: [channel] } }));
  return { email, token, queue, agent, channel };
}

/** Apaga el agente al terminar: así no atiende nada en las pruebas que vengan después. */
async function switchOff(request: APIRequestContext, f: Fixture): Promise<void> {
  await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`simulador (${scheme}): muestra las fotos que enviaría sin enviar nada y no desborda en móvil`, async ({ page, request }) => {
    const f = await fixture(request, `v264sim${scheme}`);
    await page.emulateMedia({ colorScheme: scheme });
    await uiLogin(page, f.email);
    await page.goto('/agents');
    await page.getByRole('button', { name: /Vendedora/ }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Probar' }).click();
    await expect(dialog.getByLabel('Probar como cliente del departamento')).toHaveValue(f.queue);
    await dialog.getByLabel('Mensaje de prueba').fill('¿Me muestras el corte? [fotos:P1]');
    await dialog.getByRole('button', { name: 'Enviar', exact: true }).click();
    const log = dialog.getByRole('log', { name: 'Conversación de prueba' });
    await expect(log.getByText('Claro, te envío las fotos.')).toBeVisible();
    const list = log.getByRole('list', { name: 'Fotos que enviaría' });
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await log.getByRole('button', { name: 'Ver qué hizo el agente' }).click();
    await expect(log.getByText('Catálogo ofrecido: 1 producto con fotos.')).toBeVisible();
    await expect(log.getByText('Enviar fotos de productos')).toBeVisible();

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await list.scrollIntoViewIfNeeded();
      const outside = await log.evaluate((el) => [...el.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); const box = el.getBoundingClientRect(); return b.width > 0 && (b.right > box.right + 0.5 || b.left < box.left - 0.5); }).length);
      expect(outside, `${width}px`).toBe(0);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${width}px`).toEqual([]);
    }

    // El simulador no envía ni crea nada
    await withDb(async (db) => {
      const n = (await db.query(`SELECT (SELECT count(*) FROM messages WHERE channel_account_id = $1)::int AS m, (SELECT count(*) FROM conversations WHERE channel_account_id = $1)::int AS c`, [f.channel])).rows[0] as { m: number; c: number };
      expect(n).toEqual({ m: 0, c: 0 });
    });
    await switchOff(request, f);
  });
}

test('en vivo: el cliente pregunta, el agente contesta y salen el texto y después las fotos, visibles en el Inbox', async ({ page, request }) => {
  test.setTimeout(120_000);
  const f = await fixture(request, 'v264live');
  const conversation = await withDb(async (db) => {
    const org = (await db.query(`SELECT organization_id AS org FROM channel_accounts WHERE id = $1`, [f.channel])).rows[0].org as string;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente Fotos') RETURNING id`, [org])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, '+593984212640', true)`, [org, contact]);
    const id = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, queue_id, status, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'unassigned', now(), now(), 1, '593984212640') RETURNING id`, [org, contact, f.channel, f.queue])).rows[0].id as string;
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.V264', 'in', 'contact', 'text', '¿Me mandas una foto del corte? [fotos:P1]', 'received', now())`, [org, id, f.channel]);
    return id;
  });
  // La tarea del agente y la de envío pasan cada pocos segundos
  const sent = () => withDb(async (db) => (await db.query(`SELECT kind, status FROM messages WHERE conversation_id = $1 AND sender_type = 'ai' ORDER BY sent_at, id`, [conversation])).rows as Array<{ kind: string; status: string }>);
  await expect.poll(sent, { timeout: 60_000, intervals: [1000] }).toEqual([{ kind: 'text', status: 'sent' }, { kind: 'image', status: 'sent' }, { kind: 'image', status: 'sent' }]);

  await uiLogin(page, f.email);
  await page.goto(`/inbox/${conversation}`);
  const log = page.getByRole('log', { name: 'Mensajes' });
  await expect(log.getByText('Claro, te envío las fotos.')).toBeVisible();
  await expect(log.getByText('Agente de IA', { exact: true })).toHaveCount(3);
  await expect(log.getByText('El agente Vendedora envió 2 fotos de «Corte de cabello».')).toBeVisible();
  await expect(log.getByText('Corte de cabello', { exact: true })).toHaveCount(2); // el pie de cada foto
  await switchOff(request, f);
});
