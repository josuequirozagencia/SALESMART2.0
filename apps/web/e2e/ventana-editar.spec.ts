// E2E de la ventana para editar antes de enviar (ADR-83) en un navegador real contra la API y la web COMPILADAS: se enciende en «Mi perfil»; el mensaje espera con su cuenta; se edita; se deshace
// y vuelve al redactor; y al vencer sale la versión final. En escritorio y teléfono, claro y oscuro: legible, sin desborde y con botones de 44 px en móvil.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomInt } from 'node:crypto';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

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

/** Una empresa con WhatsApp oficial (de mentira) y una conversación en curso con un mensaje del cliente. */
async function fixture(request: APIRequestContext): Promise<{ email: string; convId: string }> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_official/meta_cloud/credentials`, { headers: root, data: { values: { app_id: '1234567890', app_secret: 'app-secret-e2e-espera-0123456789abcd', verify_token: 'verify-e2e-espera-0123456789' } } })).status()).toBe(200);
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_official/active`, { headers: root, data: { provider: 'meta_cloud' } })).status()).toBe(200);
  const email = await createAccount(request, uniqueEmail('espera'));
  const adm = json(await apiLogin(request, email));
  const ch = await request.post(`${apiBase}/v1/channels`, { headers: adm, data: { name: 'Línea espera', waba_id: '1234567890123', phone_number_id: `10${randomInt(1_000_000_000, 9_999_999_999)}`, access_token: 'fake-valid-token' } });
  expect(ch.status(), await ch.text()).toBe(201);
  const channel = (await ch.json()) as { id: string };
  const convId = await withDb(async (db) => {
    const me = (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string };
    const phone = `5939${randomInt(10_000_000, 99_999_999)}`;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, 'Cliente Espera', $2) RETURNING id`, [me.org, me.uid])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [me.org, contact, `+${phone}`]);
    const conv = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now() - interval '2 minutes', 0, $5) RETURNING id`, [me.org, contact, channel.id, me.uid, phone])).rows[0].id as string;
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, meta, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'in', 'contact', 'text', '¿Cuánto cuesta?', $5::jsonb, 'received', now() - interval '5 minutes')`, [me.org, conv, channel.id, `wamid.ESPERA.${randomInt(1_000_000, 9_999_999)}`, JSON.stringify({ wa_id: phone })]);
    return conv;
  });
  return { email, convId };
}

const sentTexts = (convId: string) => withDb(async (db) => (await db.query(`SELECT body FROM messages WHERE conversation_id = $1 AND direction = 'out' AND kind <> 'note' ORDER BY sent_at`, [convId])).rows.map((r) => r.body as string));
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** Elegir la ventana en «Mi perfil», como lo haría la persona. */
async function chooseDelay(page: Page): Promise<void> {
  await page.goto('/profile');
  const card = page.getByRole('region', { name: 'Tiempo para editar antes de enviar' });
  await expect(card.getByText('Tus mensajes tardarán ese tiempo en salir', { exact: false })).toBeVisible();
  await card.getByText('10 segundos').click();
  await expect(card.getByText('Guardado')).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
}

/** El flujo completo: enviar con ventana, deshacer, volver a enviar, editar y dejar que salga. */
async function flow(page: Page, convId: string, mobile: boolean): Promise<void> {
  await page.goto(`/inbox/${convId}`);
  const chat = page.getByRole('region', { name: 'Conversación con Cliente Espera' });
  const input = chat.getByRole('textbox', { name: 'Mensaje' });
  const send = async (): Promise<void> => {
    if (mobile) await chat.getByRole('button', { name: 'Enviar', exact: true }).click();
    else await input.press('Enter');
  };
  const waiting = chat.getByRole('group', { name: 'Mensaje en espera de salir' });

  // Deshacer: no sale nada y el texto vuelve al cuadro
  await input.fill('Esto no era');
  await send();
  await expect(waiting).toContainText('Esto no era');
  await expect(waiting.getByText(/^Sale en 0:\d\d$/)).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
  const audit = await page.evaluate(auditContrast);
  expect(audit.low.filter((x) => /Sale en|Esto no era|Editar|Deshacer/.test(x.text))).toEqual([]);
  if (mobile) for (const button of await waiting.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await waiting.getByRole('button', { name: 'Deshacer envío' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(input).toHaveValue('Esto no era');
  expect(await sentTexts(convId)).toEqual([]);

  // Editar: la cuenta se detiene; al guardar sale la versión final
  await input.fill('Cuesta $2');
  await send();
  await waiting.getByRole('button', { name: 'Editar' }).click();
  const editing = chat.getByRole('group', { name: 'Mensaje en edición, todavía no sale' });
  const field = editing.getByRole('textbox', { name: 'Editar el mensaje antes de que salga' });
  await expect(field).toHaveValue('Cuesta $2');
  expect(await noOverflow(page)).toBe(true);
  await field.fill('Cuesta $20');
  await editing.getByRole('button', { name: 'Guardar' }).click();
  await expect(waiting).toContainText('Cuesta $20');

  // Sobrevive a un cambio de pantalla y sale al vencer, sin opciones. En un equipo lento la ventana puede vencer mientras la pantalla carga: entonces ya está en el hilo.
  const sent = chat.getByRole('log', { name: 'Mensajes' }).getByText('Cuesta $20');
  // Una sola recarga, y se entra al chat desde la lista: otra recarga encima puede cortar la renovación de la sesión (llave de un solo uso). Si la ventana vence justo al cargar,
  // el hilo puede tardar hasta la consulta de respaldo (10 s) en mostrarlo.
  await page.goto('/inbox');
  await page.getByRole('link', { name: /Cliente Espera/ }).first().click();
  await expect(waiting.or(sent).first()).toContainText('Cuesta $20', { timeout: 25_000 });
  await expect(waiting).toHaveCount(0, { timeout: 25_000 });
  await expect(sent).toBeVisible();
  expect(await sentTexts(convId)).toEqual(['Cuesta $20']);
}

for (const [width, height, scheme] of [[1280, 800, 'light'], [1440, 900, 'dark']] as const) {
  test.describe(`escritorio ${width} × ${height}, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
    test.use({ viewport: { width, height }, colorScheme: scheme });

    test('encender la ventana, deshacer, editar y dejar salir', async ({ page, request }) => {
      const { email, convId } = await fixture(request);
      await uiLogin(page, email);
      await chooseDelay(page);
      await flow(page, convId, false);
    });
  });
}

for (const [width, scheme] of [[360, 'dark'], [390, 'light'], [412, 'light']] as const) {
  test.describe(`móvil ${width} px, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true, colorScheme: scheme });

    test('el mismo recorrido en el teléfono, sin desborde y con botones de 44 px', async ({ page, request }) => {
      const { email, convId } = await fixture(request);
      await uiLogin(page, email);
      await chooseDelay(page);
      await flow(page, convId, true);
    });
  });
}
