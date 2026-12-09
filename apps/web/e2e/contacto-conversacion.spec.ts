// E2E de «Iniciar conversación» desde un contacto (ADR-85, fase 2) en un navegador real contra la API y la web COMPILADAS, con el QR de mentira:
//  1) contacto creado a mano → «Iniciar conversación» → el primer mensaje queda en la bandeja → «Registrar venta» → la venta aparece en Ventas;
//  2) la ventana cabe y se lee en escritorio y teléfono, claro y oscuro y los cuatro temas.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomBytes, randomInt } from 'node:crypto';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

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

/** Una empresa con un departamento con catálogo y un WhatsApp por QR conectado. */
async function company(request: APIRequestContext, tag: string): Promise<string> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/evolution/credentials`, { headers: root, data: { values: { base_url: 'https://evolution.ejemplo.com', api_key: 'fake-qr-key' } } })).status()).toBe(200);
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/active`, { headers: root, data: { provider: 'evolution' } })).status()).toBe(200);
  const email = await createAccount(request, uniqueEmail(tag));
  const adm = json(await apiLogin(request, email));
  const queue = (await (await request.post(`${apiBase}/v1/queues`, { headers: adm, data: { name: 'Mostrador' } })).json()) as { id: string };
  expect((await request.post(`${apiBase}/v1/queues/${queue.id}/products`, { headers: adm, data: { name: 'Corte en persona', price: '12.50' } })).status()).toBe(201);
  const made = await request.post(`${apiBase}/v1/qr-channels`, { headers: adm, data: { name: 'Chip E2E' } });
  expect(made.status(), await made.text()).toBe(201);
  const channel = (await made.json()) as { id: string };
  await withDb(async (db) => {
    await db.query(`UPDATE qr_accounts SET instance_name = $1, state = 'open' WHERE channel_account_id = $2`, [`fake-open-${randomBytes(8).toString('hex')}`, channel.id]);
    await db.query(`UPDATE channel_accounts SET queue_id = $1 WHERE id = $2`, [queue.id, channel.id]);
  });
  return email;
}

async function signIn(page: Page, email: string): Promise<void> {
  await uiLogin(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

async function createContact(page: Page, name: string): Promise<void> {
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Nuevo contacto' }).click();
  const d = page.getByRole('dialog', { name: 'Nuevo contacto' });
  await d.getByRole('textbox', { name: 'Nombre' }).fill(name);
  await d.getByRole('textbox', { name: 'Teléfono 1 (principal)' }).fill(`+5939${randomInt(10_000_000, 99_999_999)}`);
  await d.getByRole('button', { name: 'Crear contacto' }).click();
  await expect(d).toBeHidden();
}

/** Nada de la ventana se sale de ella (con `overflow` oculto, el ancho de la página no lo delata). */
const outsideOf = (page: Page, name: string): Promise<number> =>
  page.getByRole('dialog', { name }).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll('*')].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && (b.right > box.right + 0.5 || b.left < box.left - 0.5 || b.right > window.innerWidth + 0.5);
    }).length;
  });

test('contacto creado a mano: se le escribe primero, la conversación queda en la bandeja y su venta aparece en Ventas', async ({ page, request }) => {
  test.setTimeout(90_000);
  const email = await company(request, 'adr85b');
  await signIn(page, email);
  await createContact(page, 'Clienta Nueva');

  await page.getByRole('button', { name: 'Iniciar conversación con Clienta Nueva' }).click();
  const start = page.getByRole('dialog', { name: 'Iniciar conversación' });
  await expect(start.getByRole('radio', { name: /Chip E2E/ })).toBeChecked();
  await expect(start.getByRole('combobox', { name: 'Departamento' })).not.toHaveValue('');
  await start.getByRole('textbox', { name: 'Mensaje' }).fill('Hola, te escribimos desde la tienda.');
  await start.getByRole('button', { name: 'Enviar mensaje' }).click();

  await expect(page).toHaveURL(/\/inbox\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('log', { name: 'Mensajes' }).getByText('Hola, te escribimos desde la tienda.')).toBeVisible();

  // La conversación ya existe: no se abre otra, se ofrece abrirla
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Iniciar conversación con Clienta Nueva' }).click();
  await expect(page.getByRole('dialog', { name: 'Iniciar conversación' }).getByRole('link', { name: 'Abrir conversación' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Registrar venta a Clienta Nueva' }).click();
  const sale = page.getByRole('dialog', { name: 'Registrar venta' });
  await sale.getByRole('combobox', { name: 'Producto o servicio' }).selectOption({ index: 1 });
  await sale.getByRole('button', { name: 'Registrar venta' }).click();
  await page.getByRole('dialog', { name: 'Venta registrada' }).getByRole('button', { name: 'Listo' }).click();
  await page.goto('/sales');
  await expect(page.getByText('Clienta Nueva').first()).toBeVisible();

  await withDb(async (db) => {
    const org = (await db.query(`SELECT m.organization_id AS org FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [email])).rows[0].org as string;
    const conv = (await db.query(`SELECT status, assignment_source, owner_id IS NOT NULL AS owned FROM conversations WHERE organization_id = $1`, [org])).rows;
    expect(conv).toEqual([{ status: 'waiting', assignment_source: 'manual', owned: true }]);
    // Escribir primero no convierte a nadie en Lead ni manda nada a Meta (la venta sí etiqueta y genera su Purchase)
    const lead = await db.query(`SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id AND t.organization_id = ct.organization_id WHERE ct.organization_id = $1 AND t.system_key = 'lead'`, [org]);
    expect(lead.rowCount).toBe(0);
    const events = (await db.query(`SELECT type FROM meta_events WHERE organization_id = $1`, [org])).rows.map((r: { type: string }) => r.type);
    expect(events.filter((e) => e !== 'Purchase')).toEqual([]);
  });
});

test('la ventana para escribir primero cabe y se lee en escritorio y teléfono, claro y oscuro', async ({ page, request }) => {
  test.setTimeout(180_000);
  const email = await company(request, 'adr85bui');
  await signIn(page, email);
  const name = 'Cliente con un nombre bastante largo para el teléfono';
  await createContact(page, name);

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 412, height: 915 }, { width: 390, height: 800 }, { width: 360, height: 740 }]) {
      const at = `${scheme} ${size.width}px`;
      const mobile = size.width < 768;
      await page.setViewportSize(size);
      await page.goto('/contacts');
      await expect(page.getByRole('table', { name: 'Contactos' })).toBeVisible();
      if (mobile) {
        await page.getByRole('button', { name: `Acciones de ${name}` }).click();
        const sheet = page.getByRole('dialog', { name: `Acciones de ${name}` });
        const item = sheet.getByRole('button', { name: `Iniciar conversación con ${name}` });
        expect((await item.boundingBox())!.height, at).toBeGreaterThanOrEqual(44);
        expect(await outsideOf(page, `Acciones de ${name}`), at).toBe(0);
        await item.click();
      } else {
        await page.getByRole('button', { name: `Iniciar conversación con ${name}` }).click();
      }
      const start = page.getByRole('dialog', { name: 'Iniciar conversación' });
      await expect(start.getByRole('textbox', { name: 'Mensaje' })).toBeVisible();
      expect(await outsideOf(page, 'Iniciar conversación'), at).toBe(0);
      if (mobile) {
        for (const button of ['Enviar mensaje', 'Cancelar']) expect((await start.getByRole('button', { name: button }).boundingBox())!.height, `${at} ${button}`).toBeGreaterThanOrEqual(44);
      }
      for (const brand of ['indigo', 'green', 'red', 'whatsapp']) {
        await page.evaluate((b) => (b === 'indigo' ? document.documentElement.removeAttribute('data-brand') : document.documentElement.setAttribute('data-brand', b)), brand);
        const { low } = await page.evaluate(auditContrast);
        expect(low, `${at} ${brand}`).toEqual([]);
      }
    }
  }
});
