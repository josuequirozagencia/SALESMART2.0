// E2E de ADR-107 contra la API y la web COMPILADAS: una persona llega por dos anuncios, llena el formulario que marca «Registro completado» y su recorrido se ve en la ficha, en escritorio y teléfono,
// claro y oscuro, sin desborde y con contraste AA.
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

for (const { width, height, dark } of [{ width: 1440, height: 900, dark: false }, { width: 360, height: 800, dark: true }]) {
  test(`primer y último clic, registro completado y recorrido (${width} px, ${dark ? 'oscuro' : 'claro'})`, async ({ page, request, context }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    const email = await createAccount(request, uniqueEmail(`adr107-${width}`));
    const headers = { authorization: `Bearer ${await apiLogin(request, email)}`, 'content-type': 'application/json' };
    const api = `${state().apiBase}/v1`;
    const form = (await (await request.post(`${api}/forms`, { headers, data: { name: 'Diagnóstico gratis' } })).json()) as { id: string; public_token: string };
    expect((await request.post(`${api}/forms/${form.id}/publish`, { headers })).status()).toBe(200);
    const check = async (label: string): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth), label).toBeLessThanOrEqual(width);
      expect((await page.evaluate(auditContrast)).low, label).toEqual([]);
      await page.screenshot({ path: `test-results/adr107-${label}-${width}.png`, fullPage: true });
    };

    await uiLogin(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto(`/forms/${form.id}`);
    await page.getByRole('tab', { name: 'Destino' }).click();
    const box = page.getByRole('checkbox', { name: 'Marcar «Registro completado» al enviar' });
    await expect(box).not.toBeChecked();
    await box.check();
    await check('destino');
    await page.getByRole('button', { name: /^Guardar/ }).first().click();
    await expect.poll(async () => ((await (await request.get(`${api}/forms/${form.id}`, { headers })).json()) as { mark_registration: boolean }).mark_registration).toBe(true);

    const visitor = await context.newPage();
    const landing = `/v1/public/forms/${form.public_token}/page`;
    await visitor.goto(`${landing}?utm_campaign=Prospeccion&utm_term=Video%201&utm_ad_id=120000000000001`);
    await expect(visitor.getByRole('button', { name: 'Enviar' })).toBeVisible();
    await visitor.goto(`${landing}?utm_campaign=Remarketing&utm_term=Imagen%203&utm_ad_id=120000000000002&fbclid=abc`);
    await visitor.getByLabel(/Nombre/).fill('Lucía Paredes');
    await visitor.getByRole('textbox', { name: /WhatsApp/ }).fill('0984217733');
    await visitor.locator('input[name=consent]').check();
    const told = visitor.evaluate(() => new Promise<string>((ok) => window.addEventListener('salesmart:registration', (e) => ok((e as CustomEvent<{ event_id: string }>).detail.event_id))));
    await visitor.getByRole('button', { name: 'Enviar' }).click();
    expect(await told).toMatch(/^reg:/);
    await visitor.close();

    await page.goto('/contacts');
    await page.getByRole('button', { name: 'Abrir el contacto Lucía Paredes' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Contacto' });
    await expect(dialog.getByRole('list', { name: 'Etiquetas' }).getByText('Registro completado')).toBeVisible();
    await dialog.getByRole('tab', { name: 'Actividad' }).click();
    const steps = dialog.getByRole('region', { name: 'Recorrido del cliente' }).getByRole('listitem');
    await expect(steps).toHaveCount(4);
    await expect(steps.nth(0)).toContainText(/Clic en el anuncio.*Primer clic.*Video 1.*Campaña: Prospeccion/s);
    await expect(steps.nth(1)).toContainText(/Último clic.*Imagen 3.*Campaña: Remarketing/s);
    await expect(steps.nth(2)).toContainText('Llenó el formulario');
    await expect(steps.nth(3)).toContainText('Registro completado');
    await check('recorrido');
  });
}
