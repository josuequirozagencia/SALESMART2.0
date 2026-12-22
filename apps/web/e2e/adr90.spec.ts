// E2E de ADR-90 contra la API y la web COMPILADAS: las sucursales de la API de Conversiones y la mensajería por número.
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { json, uiLogin, withDb } from './fu-support';
import { apiLogin, createAccount, state, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const TOKEN = 'EAAGm0PX4ZCpsBAe2e0123456789abcdef';

async function noOverflow(page: Page, label: string): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished.catch(() => undefined))));
  const outside = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll('main *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && getComputedStyle(e).position !== 'fixed' && b.right > w + 0.5; }).length;
  });
  expect(outside, label).toBe(0);
}

test('dos sucursales: tarjetas, detalle, pixel por departamento y mensajería por número, en escritorio y teléfono', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail('adr90'));
  const token = await apiLogin(request, email);
  const send = async <X,>(method: 'post' | 'put' | 'patch' | 'get', path: string, data?: unknown): Promise<X> => {
    const r = await request[method](`${apiBase}/v1${path}`, { headers: json(token), ...(data ? { data } : {}) });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()) as X;
  };

  await send('put', '/meta/settings', { dataset_id: '1843602649897601', access_token: TOKEN, grace_minutes: 30, test_event_code: null, enabled: true, waba_id: '846949441288299', messaging_dataset_id: '1679063053673775' });
  const first = await send<{ branches: Array<{ id: string }> }>('get', '/meta/branches');
  await send('patch', `/meta/branches/${first.branches[0]!.id}`, { name: 'Jakilu Academy' });
  const created = await send<{ branches: Array<{ id: string; is_default: boolean }> }>('post', '/meta/branches', { name: 'Sucursal Mall Plaza', dataset_id: '1679063053', access_token: TOKEN });
  const mall = created.branches.find((b) => !b.is_default)!.id;
  await send('post', '/queues', { name: 'AC/ Jakilu Oficio' });
  await send('post', '/queues', { name: 'AC/ Jakilu Belleza' });
  await withDb(async (db) => {
    const org = (await db.query(`SELECT m.organization_id AS org FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [email])).rows[0].org as string;
    for (const name of ['Cate', 'Belleza QR']) await db.query(`INSERT INTO channel_accounts(id, organization_id, provider, name, is_official) VALUES (gen_random_uuid(), $1, 'waha', $2, false)`, [org, name]);
    await db.query(`UPDATE meta_branches SET last_error = 'Meta rechazó las credenciales: el token venció' WHERE id = $1`, [mall]);
  });

  await uiLogin(page, email);
  await page.goto('/settings/meta');
  const list = page.getByRole('region', { name: 'Sucursales conectadas' });
  const main = list.getByRole('listitem', { name: 'Jakilu Academy' });
  await expect(main).toContainText('Por omisión');
  await expect(main).toContainText('3 departamentos'); // los dos de la prueba y «General», que trae toda empresa nueva
  await expect(main).toContainText('Pixel 1843602649897601 · dataset de mensajes 1679063053673775');
  await expect(list.getByRole('listitem', { name: 'Sucursal Mall Plaza' })).toContainText('Requiere reconectar');
  await noOverflow(page, 'escritorio · tarjetas');
  expect((await page.evaluate(auditContrast)).low, 'escritorio · tarjetas').toEqual([]);
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/sucursales-1440.png`, fullPage: true });

  await main.getByRole('button', { name: /Ver pixel y mensajería/ }).click();
  await expect(main.getByRole('region', { name: 'Conexión con Meta' })).toBeVisible();
  await page.getByLabel('Pixel de AC/ Jakilu Belleza').selectOption(mall);
  await expect(list.getByRole('listitem', { name: 'Sucursal Mall Plaza' })).toContainText('1 departamento');
  await noOverflow(page, 'escritorio · detalle');

  // La mensajería de cada número se cambia en Conexiones
  await page.goto('/settings/connections#mensajeria');
  const section = page.getByRole('region', { name: 'Mensajería de Meta por número' });
  const cate = section.getByRole('listitem', { name: 'Cate' });
  await cate.getByLabel('Cuenta de WhatsApp Business (ID)').fill('200200200200200');
  await cate.getByRole('button', { name: 'Guardar la mensajería de Cate' }).click();
  await expect(cate).toContainText('Cuenta propia');
  await expect(cate).toContainText('Dataset de mensajes: 1030123066792188');
  await noOverflow(page, 'escritorio · conexiones');
  if (process.env['SHOTS']) await section.screenshot({ path: `${process.env['SHOTS']}/numeros-1440.png` });

  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await noOverflow(page, `${width} · conexiones`);
    await page.goto('/settings/meta');
    await expect(list.getByRole('listitem', { name: 'Jakilu Academy' })).toBeVisible();
    await noOverflow(page, `${width} · tarjetas`);
    expect((await page.evaluate(auditContrast)).low, `${width} · tarjetas`).toEqual([]);
    if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/sucursales-${width}.png`, fullPage: true });
    await list.getByRole('listitem', { name: 'Jakilu Academy' }).getByRole('button', { name: /Ver pixel y mensajería/ }).click();
    await noOverflow(page, `${width} · detalle`);
    await page.goto('/settings/connections#mensajeria');
    await expect(section).toBeVisible();
  }
});
