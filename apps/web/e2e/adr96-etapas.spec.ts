// E2E de ADR-96 («el agente conoce y avanza la etapa») contra la API y la web COMPILADAS (IA de mentira): se configura en Agentes IA › Comportamiento en escritorio y en teléfono, sin desborde,
// con contraste AA, y lo guardado sigue ahí al recargar.
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function openBehaviour(page: Page): Promise<void> {
  await page.goto('/agents');
  await page.getByText('Vendedora').first().click();
  await page.getByRole('tab', { name: 'Comportamiento' }).click();
}

for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 360, height: 800 }]) {
  test(`etapas de venta del agente a ${size.width} px`, async ({ page, request }) => {
    await page.setViewportSize(size);
    const { apiBase } = state();
    const email = await createAccount(request, uniqueEmail(`adr96-${size.width}`));
    const token = await apiLogin(request, email);
    // El pipeline «Ventas» nace al primer uso; el agente, apagado
    expect((await request.get(`${apiBase}/v1/pipelines`, { headers: json(token) })).status()).toBe(200);
    expect((await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Vendedora' } })).status()).toBe(201);

    await login(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await openBehaviour(page);
    const zone = page.getByRole('region', { name: 'Etapas de venta' });
    const on = zone.getByRole('switch', { name: 'Conoce la etapa del cliente y puede avanzarlo' });
    await expect(on).not.toBeChecked();
    await on.check();
    await zone.getByRole('checkbox', { name: 'Puede avanzar a «Calificado»' }).check();
    await zone.getByRole('textbox', { name: 'Cuándo avanzar a «Calificado»' }).fill('Ya dijo su presupuesto y para cuándo lo necesita');
    await zone.getByRole('checkbox', { name: /Crear la oportunidad/ }).check();
    await zone.scrollIntoViewIfNeeded();

    // Nada se sale de la pantalla (se mide cada control: el diálogo recorta lo que sobra)
    for (const el of await zone.locator('input, p, legend').all()) {
      const box = await el.boundingBox();
      if (box) expect(box.x + box.width).toBeLessThanOrEqual(size.width + 1);
    }
    const { low } = await page.evaluate(auditContrast);
    expect(low).toEqual([]);
    await page.screenshot({ path: `test-results/adr96-${size.width}.png` });

    await page.getByRole('button', { name: 'Guardar', exact: true }).click();
    await expect(page.getByText('Cambios guardados.')).toBeVisible();
    await page.reload();
    // Que la página recargada termine de abrir la sesión antes de navegar otra vez: el token de refresco es de un solo uso y una navegación a medias lo puede perder
    await expect(page.getByText('Vendedora').first()).toBeVisible();
    await openBehaviour(page);
    await expect(on).toBeChecked();
    await expect(zone.getByRole('textbox', { name: 'Cuándo avanzar a «Calificado»' })).toHaveValue('Ya dijo su presupuesto y para cuándo lo necesita');
    await expect(zone.getByRole('checkbox', { name: /Crear la oportunidad/ })).toBeChecked();
  });
}
