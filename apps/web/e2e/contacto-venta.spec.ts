// E2E de ADR-85 en un navegador real contra la API y la web COMPILADAS:
//  1) un contacto creado a mano → «Registrar venta» desde su fila (sin conversación) → la venta aparece en Ventas;
//  2) la fila, la ficha y la ventana de venta en escritorio y teléfono, claro y oscuro y los cuatro temas: sin desborde, botones de 44 px y contraste AA.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

async function company(request: APIRequestContext, tag: string): Promise<string> {
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail(tag));
  const headers = { authorization: `Bearer ${await apiLogin(request, email)}`, 'content-type': 'application/json' };
  const queue = (await (await request.post(`${apiBase}/v1/queues`, { headers, data: { name: 'Mostrador' } })).json()) as { id: string };
  expect((await request.post(`${apiBase}/v1/queues/${queue.id}/products`, { headers, data: { name: 'Corte en persona', price: '12.50' } })).status()).toBe(201);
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

test('contacto creado a mano: se le registra una venta sin conversación y aparece en Ventas', async ({ page, request }) => {
  const email = await company(request, 'adr85');
  await signIn(page, email);
  await createContact(page, 'Clienta de Mostrador');

  await page.getByRole('button', { name: 'Registrar venta a Clienta de Mostrador' }).click();
  const sale = page.getByRole('dialog', { name: 'Registrar venta' });
  await expect(sale.getByRole('combobox', { name: 'Departamento' })).not.toHaveValue(''); // hay uno solo con catálogo
  await sale.getByRole('combobox', { name: 'Producto o servicio' }).selectOption({ index: 1 });
  await expect(sale.getByRole('textbox', { name: 'Total de la venta (USD)' })).toHaveValue('12.50');
  await sale.getByRole('textbox', { name: 'Abono inicial (opcional)' }).fill('5');
  await sale.getByRole('button', { name: 'Registrar venta' }).click();
  const done = page.getByRole('dialog', { name: 'Venta registrada' });
  await expect(done).toBeVisible();
  await done.getByRole('button', { name: 'Listo' }).click();

  await page.goto('/sales');
  await expect(page.getByText('Clienta de Mostrador').first()).toBeVisible();

  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    const row = (await db.query(`SELECT s.conversation_id, c.channel FROM sales s JOIN contacts c ON c.id = s.contact_id AND c.organization_id = s.organization_id JOIN organization_members m ON m.organization_id = s.organization_id JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [email])).rows;
    expect(row).toEqual([{ conversation_id: null, channel: 'manual' }]);
  } finally {
    await db.end();
  }
});

test('la fila, la ficha y la ventana de venta caben y se leen en escritorio y teléfono, claro y oscuro', async ({ page, request }) => {
  test.setTimeout(180_000);
  const email = await company(request, 'adr85ui');
  await signIn(page, email);
  await createContact(page, 'Cliente con un nombre bastante largo para el teléfono');
  const name = 'Cliente con un nombre bastante largo para el teléfono';

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 412, height: 915 }, { width: 390, height: 800 }, { width: 360, height: 740 }]) {
      const at = `${scheme} ${size.width}px`;
      const mobile = size.width < 768;
      await page.setViewportSize(size);
      await page.goto('/contacts');
      await expect(page.getByRole('table', { name: 'Contactos' })).toBeVisible();
      if (mobile) {
        const more = page.getByRole('button', { name: `Acciones de ${name}` });
        expect((await more.boundingBox())!.height, at).toBeGreaterThanOrEqual(44);
        await more.click();
        const sheet = page.getByRole('dialog', { name: `Acciones de ${name}` });
        await expect(sheet).toBeVisible();
        expect(await outsideOf(page, `Acciones de ${name}`), at).toBe(0);
        expect((await sheet.getByRole('button', { name: `Registrar venta a ${name}` }).boundingBox())!.height, at).toBeGreaterThanOrEqual(44);
        await sheet.getByRole('button', { name: `Registrar venta a ${name}` }).click();
      } else {
        await page.getByRole('button', { name: `Abrir el contacto ${name}` }).click();
        const actions = page.getByRole('dialog', { name: 'Contacto' }).getByRole('region', { name: 'Acciones' });
        await actions.getByRole('button', { name: 'Registrar venta' }).click();
      }
      const sale = page.getByRole('dialog', { name: 'Registrar venta' });
      await expect(sale.getByRole('combobox', { name: 'Producto o servicio' })).toBeVisible();
      expect(await outsideOf(page, 'Registrar venta'), at).toBe(0);
      for (const brand of ['indigo', 'green', 'red', 'whatsapp']) {
        await page.evaluate((b) => (b === 'indigo' ? document.documentElement.removeAttribute('data-brand') : document.documentElement.setAttribute('data-brand', b)), brand);
        const { low } = await page.evaluate(auditContrast);
        expect(low, `${at} ${brand}`).toEqual([]);
      }
    }
  }
});
