// E2E de los filtros de fecha de Contactos (Creado y Actualizado) en un navegador real contra la API y la web COMPILADAS:
//  1) un atajo y un rango dejan fuera lo que no corresponde, viajan en la dirección de la página y sobreviven a recargarla; un rango al revés se avisa y no se aplica;
//  2) los filtros caben y se leen en escritorio y teléfono, claro y oscuro y los cuatro temas: sin desborde, controles de 44 px y contraste AA.
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function createContact(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Nuevo contacto' }).click();
  const d = page.getByRole('dialog', { name: 'Nuevo contacto' });
  await d.getByRole('textbox', { name: 'Nombre' }).fill(name);
  await d.getByRole('button', { name: 'Crear contacto' }).click();
  await expect(d).toBeHidden();
}

async function setup(page: Page, request: Parameters<typeof createAccount>[0], tag: string): Promise<string> {
  const email = await createAccount(request, uniqueEmail(tag));
  await apiLogin(request, email);
  await uiLogin(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto('/contacts');
  await createContact(page, 'Contacto Reciente');
  await createContact(page, 'Contacto Antiguo');
  // El «Antiguo» se creó y se tocó hace 45 días (la hora la fija el servidor: se corrige en la base)
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    await db.query(
      `UPDATE contacts SET created_at = now() - interval '45 days', updated_at = now() - interval '45 days'
        WHERE name = 'Contacto Antiguo' AND organization_id IN (SELECT m.organization_id FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1)`,
      [email],
    );
  } finally {
    await db.end();
  }
  return email;
}

const names = async (page: Page): Promise<string[]> => (await page.getByRole('table', { name: 'Contactos' }).getByRole('button', { name: /^Abrir el contacto / }).allInnerTexts()).sort();

test('un atajo y un rango filtran por fecha, quedan en la dirección y sobreviven a recargar; un rango al revés se avisa', async ({ page, request }) => {
  test.setTimeout(180_000);
  await setup(page, request, 'fechas');
  await page.goto('/contacts');
  await expect.poll(() => names(page)).toEqual(['Contacto Antiguo', 'Contacto Reciente']);

  await page.getByLabel('Creado: periodo').selectOption('last_30d');
  await expect.poll(() => names(page)).toEqual(['Contacto Reciente']);
  await expect(page).toHaveURL(/created_preset=last_30d/);
  await page.reload();
  await expect(page.getByLabel('Creado: periodo')).toHaveValue('last_30d');
  await expect.poll(() => names(page)).toEqual(['Contacto Reciente']);

  // Rango propio sobre «Actualizado»: solo cae el de hace 45 días
  await page.getByLabel('Creado: periodo').selectOption('');
  await page.getByLabel('Actualizado: periodo').selectOption('custom');
  await page.getByLabel('Actualizado: desde').fill(day(-50));
  await page.getByLabel('Actualizado: hasta').fill(day(-40));
  await expect.poll(() => names(page)).toEqual(['Contacto Antiguo']);
  await expect(page).toHaveURL(new RegExp(`updated_from=${day(-50)}`));

  // Al revés: se avisa y la lista no cambia
  await page.getByLabel('Actualizado: hasta').fill(day(-60));
  await expect(page.getByRole('alert').filter({ hasText: 'no puede ser anterior' })).toBeVisible();
  await expect.poll(() => names(page)).toEqual(['Contacto Antiguo']);

  // «Limpiar filtros» deja todo como al principio
  await page.getByRole('button', { name: 'Limpiar filtros' }).click();
  await expect.poll(() => names(page)).toEqual(['Contacto Antiguo', 'Contacto Reciente']);
  await expect(page).not.toHaveURL(/updated_/);
});

test('«Creado» ordena al pulsar su título y se ve con la hora de la empresa', async ({ page, request }) => {
  await setup(page, request, 'fechasorden');
  await page.goto('/contacts');
  const table = page.getByRole('table', { name: 'Contactos' });
  const th = table.getByRole('columnheader', { name: /^Creado/ });
  await expect(th).toHaveAttribute('aria-sort', 'descending');
  const first = async () => (await table.getByRole('button', { name: /^Abrir el contacto / }).first().innerText());
  await expect.poll(first).toBe('Contacto Reciente');
  await th.getByRole('button').click();
  await expect(table.getByRole('columnheader', { name: /^Creado/ })).toHaveAttribute('aria-sort', 'ascending');
  await expect.poll(first).toBe('Contacto Antiguo');
  await expect(table.getByRole('row').nth(1)).toContainText(/\d{1,2} \w+\.? \d{4}/); // con año
});

test('los filtros de fecha caben y se leen en escritorio y teléfono, claro y oscuro y los cuatro temas', async ({ page, request }) => {
  test.setTimeout(240_000);
  await setup(page, request, 'fechasui');
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 412, height: 915 }, { width: 360, height: 740 }]) {
      const at = `${scheme} ${size.width}px`;
      await page.setViewportSize(size);
      await page.goto(`/contacts?created_preset=last_7d&updated_from=${day(-10)}&updated_to=${day(0)}`);
      await expect(page.getByRole('table', { name: 'Contactos' })).toBeVisible();
      await expect(page.getByLabel('Actualizado: desde')).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${at} desborde horizontal`).toBeLessThanOrEqual(0);
      if (size.width < 768) {
        for (const label of ['Creado: periodo', 'Actualizado: periodo', 'Actualizado: desde', 'Actualizado: hasta']) {
          expect((await page.getByLabel(label).boundingBox())!.height, `${at} ${label}`).toBeGreaterThanOrEqual(44);
        }
        for (const chip of ['Quitar el filtro Creado: Últimos 7 días']) await expect(page.getByRole('button', { name: chip })).toBeVisible();
      }
      for (const brand of ['indigo', 'green', 'red', 'whatsapp']) {
        await page.evaluate((b) => (b === 'indigo' ? document.documentElement.removeAttribute('data-brand') : document.documentElement.setAttribute('data-brand', b)), brand);
        const { low } = await page.evaluate(auditContrast);
        expect(low, `${at} ${brand}`).toEqual([]);
      }
    }
  }
});
