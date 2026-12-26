// E2E de editar y «eliminar para todos» lo ya enviado por WhatsApp por QR (menú de mensajes, Fase 4; ADR-84) en un navegador real contra la API y la web COMPILADAS, con el QR de mentira:
// el menú los ofrece solo mientras dura el plazo, «Editar» corrige y marca «Editado», «Eliminar» pide confirmación y deja el mensaje marcado. Escritorio y teléfono, claro y oscuro.
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomBytes, randomInt } from 'node:crypto';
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

/** Una empresa con un WhatsApp por QR conectado y una conversación con dos mensajes nuestros: uno recién enviado y otro de ayer. */
async function fixture(request: APIRequestContext): Promise<{ email: string; convId: string }> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/evolution/credentials`, { headers: root, data: { values: { base_url: 'https://evolution.ejemplo.com', api_key: 'fake-qr-key' } } })).status()).toBe(200);
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/active`, { headers: root, data: { provider: 'evolution' } })).status()).toBe(200);
  const email = await createAccount(request, uniqueEmail('cambiar'));
  const adm = json(await apiLogin(request, email));
  const made = await request.post(`${apiBase}/v1/qr-channels`, { headers: adm, data: { name: 'Chip E2E' } });
  expect(made.status(), await made.text()).toBe(201);
  const channel = (await made.json()) as { id: string };
  const convId = await withDb(async (db) => {
    const me = (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string };
    await db.query(`UPDATE qr_accounts SET instance_name = $1, state = 'open' WHERE channel_account_id = $2`, [`fake-open-${randomBytes(8).toString('hex')}`, channel.id]);
    const phone = `5939${randomInt(10_000_000, 99_999_999)}`;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, 'Cliente Cambios', $2) RETURNING id`, [me.org, me.uid])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [me.org, contact, `+${phone}`]);
    const conv = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now() - interval '1 day', 0, $5) RETURNING id`, [me.org, contact, channel.id, me.uid, phone])).rows[0].id as string;
    for (const [text, age] of [['Mensaje de ayer', '1 day'], ['El corte cuesta $8', '1 minute']] as const) {
      await db.query(
        `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, created_by, kind, body, meta, status, sent_at, dispatched_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'out', 'human', $5, 'text', $6, $7::jsonb, 'sent', now() - $8::interval, now() - $8::interval)`,
        [me.org, conv, channel.id, `E2E${randomBytes(10).toString('hex')}`, me.uid, text, JSON.stringify({ remote_jid: `${phone}@s.whatsapp.net` }), age],
      );
    }
    return conv;
  });
  return { email, convId };
}

const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const lowContrast = async (page: Page, pattern: RegExp) => (await page.evaluate(auditContrast)).low.filter((x) => pattern.test(x.text));

async function flow(page: Page, email: string, convId: string, mobile: boolean): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto(`/inbox/${convId}`);
  const log = page.getByRole('log', { name: 'Mensajes' });
  const row = (text: string): Locator => log.locator('li').filter({ hasText: text });
  const menu = page.getByRole('menu', { name: 'Opciones del mensaje' });
  const openMenu = async (text: string): Promise<void> => {
    // Con el dedo la flechita queda solo para el lector de pantalla: se abre con ella igual
    const chevron = row(text).getByRole('button', { name: 'Opciones del mensaje' });
    if (mobile) await chevron.dispatchEvent('click');
    else await chevron.click();
    await expect(menu).toBeVisible();
  };
  const fits = async (item: string): Promise<void> => {
    const box = (await menu.getByRole('menuitem', { name: item }).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    // El alto del diseño, no el de la caja a media animación de entrada (empieza al 96 %)
    if (mobile) expect(await menu.getByRole('menuitem', { name: item }).evaluate((el) => (el as HTMLElement).offsetHeight)).toBeGreaterThanOrEqual(44);
  };

  // Lo de ayer: ya no se edita, pero todavía se puede eliminar (2 días)
  await openMenu('Mensaje de ayer');
  await expect(menu.getByRole('menuitem', { name: 'Editar' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Eliminar' })).toBeVisible();
  await page.keyboard.press('Escape');

  await openMenu('El corte cuesta $8');
  await fits('Editar');
  await fits('Eliminar');
  expect(await lowContrast(page, /Editar|Eliminar/)).toEqual([]);
  await menu.getByRole('menuitem', { name: 'Editar' }).click();
  const editing = page.getByRole('dialog', { name: 'Editar mensaje' });
  const field = editing.getByRole('textbox', { name: 'Texto del mensaje' });
  await expect(field).toHaveValue('El corte cuesta $8');
  expect(await noOverflow(page)).toBe(true);
  await field.fill('El corte cuesta $10');
  await editing.getByRole('button', { name: 'Guardar cambio' }).click();
  await expect(editing).toHaveCount(0);
  await expect(row('El corte cuesta $10')).toContainText('Editado');

  await openMenu('El corte cuesta $10');
  await menu.getByRole('menuitem', { name: 'Eliminar' }).click();
  const confirm = page.getByRole('dialog', { name: 'Eliminar para todos' });
  await expect(confirm).toContainText('WhatsApp no confirma que el cliente no lo haya visto');
  expect(await noOverflow(page)).toBe(true);
  await confirm.getByRole('button', { name: 'Sí, eliminar para todos' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row('El corte cuesta $10')).toContainText('Eliminado para todos');
  expect(await noOverflow(page)).toBe(true);
  expect(await lowContrast(page, /Eliminado para todos|El corte cuesta/)).toEqual([]);
  await openMenu('El corte cuesta $10');
  await expect(menu.getByRole('menuitem', { name: 'Eliminar' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Reenviar' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // La fila no se borra
  const kept = await withDb(async (db) => (await db.query(`SELECT body, meta->'deleted' IS NOT NULL AS deleted, meta->'edited'->>'previous' AS previous FROM messages WHERE conversation_id = $1 AND body = 'El corte cuesta $10'`, [convId])).rows);
  expect(kept).toEqual([{ body: 'El corte cuesta $10', deleted: true, previous: 'El corte cuesta $8' }]);
}

for (const [width, height, scheme] of [[1280, 800, 'light'], [1440, 900, 'dark']] as const) {
  test.describe(`escritorio ${width} × ${height}, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
    test.use({ viewport: { width, height }, colorScheme: scheme });
    test('editar y eliminar para todos un mensaje ya enviado', async ({ page, request }) => {
      const { email, convId } = await fixture(request);
      await flow(page, email, convId, false);
    });
  });
}

for (const [width, scheme] of [[360, 'dark'], [390, 'light'], [412, 'light']] as const) {
  test.describe(`móvil ${width} px, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true, colorScheme: scheme });
    test('el mismo recorrido en el teléfono, sin desborde y con opciones de 44 px', async ({ page, request }) => {
      const { email, convId } = await fixture(request);
      await flow(page, email, convId, true);
    });
  });
}

/**
 * Abre o tumba la sesión del QR de la conversación. No basta con cambiar `state`: la tarea `qr-heartbeat` le pregunta cada minuto al proveedor y corrige lo guardado, así que una instancia
 * `fake-open-…` volvía a quedar abierta en mitad de la prueba. Caída, la instancia lleva un nombre que el QR de mentira no conoce y el latido también la da por caída.
 */
const sessionState = (convId: string, value: 'open' | 'closed') =>
  withDb((db) =>
    db.query(`UPDATE qr_accounts SET state = $2, instance_name = $3 WHERE channel_account_id = (SELECT channel_account_id FROM conversations WHERE id = $1)`, [convId, value, `${value === 'open' ? 'fake-open' : 'e2e-caida'}-${randomBytes(8).toString('hex')}`]),
  );

for (const [width, height, scheme, mobile] of [[1440, 900, 'dark', false], [360, 800, 'light', true]] as const) {
  test.describe(`con la sesión de WhatsApp caída, ${width} px, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
    test.use({ viewport: { width, height }, colorScheme: scheme, hasTouch: mobile, isMobile: mobile });
    test('el cambio queda pendiente, se puede cancelar y, si se deja, la tarea lo aplica sola', async ({ page, request }) => {
      test.setTimeout(150_000);
      const { email, convId } = await fixture(request);
      await login(page, email);
      await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
      await page.goto(`/inbox/${convId}`);
      const log = page.getByRole('log', { name: 'Mensajes' });
      const row = log.locator('li').filter({ hasText: 'El corte cuesta' });
      const requestEdit = async (text: string): Promise<void> => {
        const chevron = row.getByRole('button', { name: 'Opciones del mensaje' });
        if (mobile) await chevron.dispatchEvent('click');
        else await chevron.click();
        await page.getByRole('menu', { name: 'Opciones del mensaje' }).getByRole('menuitem', { name: 'Editar' }).click();
        const dialog = page.getByRole('dialog', { name: 'Editar mensaje' });
        await dialog.getByRole('textbox', { name: 'Texto del mensaje' }).fill(text);
        await dialog.getByRole('button', { name: 'Guardar cambio' }).click();
        await expect(dialog).toHaveCount(0);
      };

      await expect(row).toBeVisible();
      await sessionState(convId, 'closed');
      await requestEdit('El corte cuesta $9');
      await expect(row).toContainText('Edición pendiente: «El corte cuesta $9»');
      expect(await noOverflow(page)).toBe(true);
      expect(await lowContrast(page, /Edición pendiente|Cancelar cambio/)).toEqual([]);
      const cancel = row.getByRole('button', { name: 'Cancelar cambio' });
      const box = (await cancel.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      if (mobile) expect(Math.round(box.height)).toBeGreaterThanOrEqual(44);
      await cancel.click();
      await expect(row).not.toContainText('Edición pendiente');

      await sessionState(convId, 'closed');
      await requestEdit('El corte cuesta $12');
      await expect(row).toContainText('Edición pendiente');
      await sessionState(convId, 'open');
      // La tarea vuelve a mirar a los 30 s
      await expect(row).toContainText('Editado', { timeout: 90_000 });
      await expect(row).not.toContainText('Edición pendiente');
      await expect(log).toContainText('El corte cuesta $12');
    });
  });
}

