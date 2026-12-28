// E2E de ADR-102 (prospecto calificado) contra la API y la web COMPILADAS (IA y WhatsApp de mentira): el cliente escribe, el agente lo califica, el panel del contacto lo muestra, una persona lo
// quita y lo vuelve a marcar a mano; en escritorio y en teléfono, claro y oscuro, sin desborde y con contraste AA. La marca «[calificar:…]» hace que el fake de IA pida la herramienta.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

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

async function enableProviders(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  const set = async (service: string, provider: string, values: Record<string, string>): Promise<void> => {
    const c = await request.put(`${apiBase}/v1/platform/providers/${service}/${provider}/credentials`, { headers: root, data: { values } });
    expect(c.status(), await c.text()).toBe(200);
    expect((await request.put(`${apiBase}/v1/platform/providers/${service}/active`, { headers: root, data: { provider } })).status()).toBe(200);
  };
  await set('text_ai', 'openai', { api_key: 'sk-e2e-de-mentira-0123456789' });
  await set('whatsapp_official', 'meta_cloud', { app_id: '1234567890', app_secret: 'app-secret-e2e-adr102-0123456789abcdef', verify_token: 'verify-e2e-adr102-0123456789' });
}

/** Una empresa con una conexión, un agente que califica y una conversación pendiente donde el cliente acaba de escribir. */
async function fixture(request: APIRequestContext, tag: string): Promise<{ email: string; token: string; agent: string; conv: string; contact: string }> {
  const { apiBase } = state();
  await enableProviders(request);
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const ok = async <X,>(r: Awaited<ReturnType<APIRequestContext['get']>>, status = 200): Promise<X> => {
    expect(r.status(), await r.text()).toBe(status);
    return (await r.json()) as X;
  };
  const channel = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/channels`, { headers: json(token), data: { name: 'Línea ventas', waba_id: '1234567890123', phone_number_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`, access_token: 'fake-valid-token' } }), 201)).id;
  const agent = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Calificadora' } }), 201)).id;
  await ok(await request.patch(`${apiBase}/v1/agents/${agent}`, { headers: json(token), data: { personality: 'Atiende con amabilidad.', objective: 'Informar de los cursos', active: true, qualify_enabled: true } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/channels`, { headers: json(token), data: { channel_ids: [channel] } }));
  const ids = await withDb(async (db) => {
    const who = (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string };
    const phone = `59398${String(Date.now()).slice(-7)}`;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, 'Cliente Interesado', $2) RETURNING id`, [who.org, who.uid])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [who.org, contact, `+${phone}`]);
    const conv = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'pending', $4, now() - interval '1 minute', now(), now(), 0, $5) RETURNING id`, [who.org, contact, channel, who.uid, phone])).rows[0].id as string;
    const at = new Date();
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', 'Quiero saber horarios y precios [calificar:Curso de barbería]', 'received', $5)`, [who.org, conv, channel, `wamid.ADR102-${Date.now()}`, at]);
    return { conv, contact };
  });
  return { email, token, agent, ...ids };
}

/** En el teléfono el panel se abre tocando el nombre; en escritorio ancho ya está a la vista. */
async function panel(page: Page, width: number) {
  if (width < 768) await page.getByRole('button', { name: /Cliente Interesado/ }).first().click();
  const block = page.getByRole('region', { name: 'Calificación' });
  await expect(block).toBeVisible();
  return block;
}

for (const size of [{ width: 1440, height: 900, scheme: 'light' as const }, { width: 1440, height: 900, scheme: 'dark' as const }, { width: 390, height: 844, scheme: 'light' as const }, { width: 360, height: 800, scheme: 'dark' as const }]) {
  test(`el agente califica y el equipo corrige, a ${size.width} px (${size.scheme})`, async ({ page, request }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: size.scheme });
    const f = await fixture(request, `adr102-${size.width}-${size.scheme}`);
    await expect.poll(async () => withDb(async (db) => (await db.query(`SELECT source FROM contact_qualifications WHERE contact_id = $1 AND removed_at IS NULL`, [f.contact])).rows), { timeout: 90_000, intervals: [1000] }).toEqual([{ source: 'ai' }]);
    await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });

    await login(page, f.email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto(`/inbox/${f.conv}`);
    const block = await panel(page, size.width);
    await expect(block.getByText('★ Prospecto calificado')).toBeVisible();
    await expect(block.getByText('Curso de barbería')).toBeVisible();
    await expect(block.getByText(/Lo marcó Calificadora \(IA\)/)).toBeVisible();

    await block.getByRole('button', { name: 'Quitar' }).click();
    await block.getByRole('button', { name: 'Marcar como calificado' }).click();
    await block.getByLabel('Área o producto que le interesa').fill('Curso de colorimetría');
    await block.getByRole('checkbox', { name: 'Horarios' }).check();
    await block.scrollIntoViewIfNeeded();
    // El formulario abierto no se sale de la pantalla (se mide cada control: un contenedor puede recortar lo que sobra)
    for (const el of await block.locator('input, button, label').all()) {
      const box = await el.boundingBox();
      if (box) expect(box.x + box.width).toBeLessThanOrEqual(size.width + 1);
    }
    expect((await page.evaluate(auditContrast)).low).toEqual([]);
    await block.getByRole('button', { name: 'Guardar calificación' }).click();
    await expect(block.getByText('Curso de colorimetría')).toBeVisible();
    expect((await page.evaluate(auditContrast)).low).toEqual([]);
    await block.screenshot({ path: `test-results/adr102-${size.width}-${size.scheme}.png` });
  });
}

for (const size of [{ width: 1440, height: 900, scheme: 'light' as const }, { width: 390, height: 844, scheme: 'dark' as const }]) {
  test(`la marca se ve en el Inbox, el aviso, Contactos y el tablero, a ${size.width} px (${size.scheme})`, async ({ page, request }) => {
    test.setTimeout(240_000);
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: size.scheme });
    const f = await fixture(request, `adr102b-${size.width}`);
    const { apiBase } = state();
    await expect.poll(async () => withDb(async (db) => (await db.query(`SELECT 1 FROM notifications n JOIN conversations c ON c.id = n.conversation_id WHERE c.id = $1 AND n.type = 'contact_qualified'`, [f.conv])).rowCount), { timeout: 90_000, intervals: [1000] }).toBe(1);
    await request.patch(`${apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
    expect((await request.post(`${apiBase}/v1/opportunities`, { headers: json(f.token), data: { contact_id: f.contact } })).status()).toBe(201);
    expect((await request.post(`${apiBase}/v1/contact-lists`, { headers: json(f.token), data: { name: 'Para llamar', kind: 'fixed', columns: ['name', 'qualification'], contact_ids: [f.contact] } })).status()).toBe(201);
    const fits = async (): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      expect((await page.evaluate(auditContrast)).low).toEqual([]);
    };

    await login(page, f.email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    // En el teléfono la campana vive en «Menú» (y en la cabecera del Inbox), no en el Inicio.
    if (size.width < 768) await page.goto('/menu');
    await page.getByRole('button', { name: /Avisos \(1 sin leer\)/ }).first().click();
    await expect(page.getByRole('link', { name: /Prospecto calificado: Cliente Interesado · Curso de barbería/ })).toHaveAttribute('href', `/inbox/${f.conv}`);
    await fits();

    await page.goto('/inbox');
    await page.getByRole('tab', { name: /Esperando/ }).click();
    const row = page.getByRole('link', { name: /Cliente Interesado.*prospecto calificado/ });
    await expect(row.locator('[data-qualified]')).toBeVisible();
    await fits();
    await row.screenshot({ path: `test-results/adr102-fila-${size.width}.png` });

    await page.goto('/contacts?qualified=yes');
    await expect(page.getByRole('list', { name: 'Filtros activos' })).toContainText('Prospectos calificados');
    await expect(page.getByText('Cliente Interesado').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Para llamar' }).click();
    await expect(page.locator('[data-qualified]').first()).toBeVisible();
    await expect(page.getByText('Curso de barbería').first()).toBeVisible();
    await fits();

    await page.goto('/opportunities');
    const card = page.getByRole('article', { name: 'Oportunidad de Cliente Interesado' });
    await expect(card.locator('[data-qualified]')).toBeVisible();
    await expect(card.getByText('Curso de barbería')).toBeVisible();
    await fits();
    await card.screenshot({ path: `test-results/adr102-tarjeta-${size.width}.png` });
  });
}
