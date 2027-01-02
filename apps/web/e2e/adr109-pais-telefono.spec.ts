// E2E de ADR-109 contra la API y la web COMPILADAS: el formulario público empieza en el país del visitante (por su zona horaria), se cambia a mano y el número llega completo; en teléfono y computadora.
import { expect, test } from '@playwright/test';
import { createAccount, uiLogin as login, uniqueEmail } from './support';

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

test('el país sale solo, se puede cambiar y el lead llega con su código', async ({ page, request, browser }) => {
  await login(page, await createAccount(request, uniqueEmail('adr109')));
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto('/forms');
  await page.getByRole('button', { name: 'Nuevo formulario' }).click();
  await page.getByRole('dialog').getByLabel(/Nombre/).fill('Registro');
  await page.getByRole('button', { name: 'Crear formulario' }).click();
  await expect(page.frameLocator('iframe[title="Vista previa del formulario"]').getByRole('button', { name: /País del teléfono/ })).toBeVisible();
  await page.getByRole('button', { name: 'Publicar', exact: true }).click();
  const url = await page.getByRole('textbox', { name: 'Enlace público del formulario' }).inputValue();

  for (const v of [
    { zone: 'America/Bogota', from: /Colombia \+57/, width: 390, height: 844, touch: true },
    { zone: 'America/Mexico_City', from: /México \+52/, width: 1280, height: 900, touch: false },
  ]) {
    const ctx = await browser.newContext({ timezoneId: v.zone, viewport: { width: v.width, height: v.height }, hasTouch: v.touch, isMobile: v.touch, deviceScaleFactor: 2, locale: 'es-EC', ...(v.touch ? {} : { userAgent: WINDOWS }) });
    const visitor = await ctx.newPage();
    const flags = visitor.waitForResponse((r) => r.url().endsWith('/v1/embed/flags.woff2'), { timeout: 10_000 }).catch(() => null);
    await visitor.goto(url);
    const country = visitor.getByRole('button', { name: /País del teléfono/ });
    await expect(country).toHaveAccessibleName(v.from);
    // Windows no trae banderas: ahí, y solo ahí, se carga la fuente propia
    if (!v.touch) expect((await flags)?.status()).toBe(200);
    await country.click();
    if (v.touch) await expect(visitor.getByRole('listbox', { name: 'Países' })).toBeFocused();
    else await expect(visitor.getByRole('combobox', { name: 'Buscar país o código' })).toBeFocused();
    await expect(visitor.getByRole('option', { selected: true })).toBeInViewport();
    await visitor.screenshot({ path: test.info().outputPath(`lista-${v.width}.png`), scale: 'device' });
    expect(await visitor.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(v.width);
    await visitor.getByRole('combobox', { name: 'Buscar país o código' }).fill('ecuador');
    await visitor.getByRole('option', { name: /Ecuador/ }).click();
    await expect(country).toHaveAccessibleName(/Ecuador \+593/);
    await visitor.getByLabel(/Nombre/).fill('Lucía Paredes');
    await visitor.getByRole('textbox', { name: /WhatsApp/ }).fill('098 421 7730');
    await visitor.screenshot({ path: test.info().outputPath(`lleno-${v.width}.png`), scale: 'device' });
    await visitor.locator('input[name=consent]').check();
    const sent = visitor.waitForRequest((r) => r.url().endsWith('/submit'));
    await visitor.getByRole('button', { name: 'Enviar' }).click();
    expect((await sent).postDataJSON().values.whatsapp).toBe('+593984217730');
    await expect(visitor.locator('.ok')).toBeVisible();
    await ctx.close();
  }
  await page.goto('/contacts');
  await expect(page.getByText(/\+593 98 421 7730/).first()).toBeVisible();
});
