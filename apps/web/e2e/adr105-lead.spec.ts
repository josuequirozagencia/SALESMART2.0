// E2E de ADR-105 (la etiqueta «Lead» con el criterio de la empresa) contra la API y la web COMPILADAS: un formulario que no marca Lead, una regla que califica por sus respuestas y el lead que
// solo queda marcado cuando cumple; las pantallas en escritorio y teléfono, claro y oscuro, sin desborde y con contraste AA.
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

for (const { width, height, dark } of [{ width: 1440, height: 900, dark: false }, { width: 360, height: 800, dark: true }]) {
  test(`un formulario deja de marcar a todos y una regla marca «Lead» solo a quien cumple (${width} px, ${dark ? 'oscuro' : 'claro'})`, async ({ page, request, context }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    const email = await createAccount(request, uniqueEmail(`adr105-${width}`));
    const headers = json(await apiLogin(request, email));
    const api = `${state().apiBase}/v1`;
    const made = await request.post(`${api}/custom-fields`, { headers, data: { name: 'Presupuesto', type: 'text' } });
    expect(made.status()).toBe(201);
    const form = (await (await request.post(`${api}/forms`, { headers, data: { name: 'Curso de uñas' } })).json()) as { id: string; public_token: string; fields: Array<Record<string, unknown>> };
    const fields = [...form.fields.map(({ id: _id, position: _p, ...f }) => f), { label: 'Presupuesto', kind: 'text', maps_to: 'custom:presupuesto', required: false }];
    const saved = await request.put(`${api}/forms/${form.id}/fields`, { headers, data: { fields } });
    expect(saved.status(), await saved.text()).toBe(200);
    expect((await request.post(`${api}/forms/${form.id}/publish`, { headers })).status()).toBe(200);

    const check = async (label: string): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth), label).toBeLessThanOrEqual(width);
      expect((await page.evaluate(auditContrast)).low, label).toEqual([]);
      await page.screenshot({ path: `test-results/adr105-${label}-${width}.png`, fullPage: true });
    };

    await uiLogin(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto(`/forms/${form.id}`);
    await page.getByRole('tab', { name: 'Destino' }).click();
    const box = page.getByRole('checkbox', { name: 'Marcar como Lead al enviar' });
    await expect(box).not.toBeChecked(); // los nuevos nacen apagados
    await box.scrollIntoViewIfNeeded();
    await check('destino');

    await page.goto('/automations/new');
    await page.getByLabel(/^Nombre/).fill('Calificar');
    await page.getByRole('combobox', { name: 'Cuando ocurre' }).selectOption({ label: 'Se envía un formulario' });
    await page.getByLabel('Formulario (opcional)').selectOption({ label: 'Curso de uñas' });
    await page.getByRole('button', { name: 'Agregar condición' }).click();
    await page.getByLabel('Condición 1: campo').selectOption({ label: 'Campo: Presupuesto' });
    await page.getByLabel('Condición 1: comparación').selectOption({ label: 'no está vacío' });
    await page.getByRole('button', { name: 'Agregar acción' }).click();
    await page.getByLabel('Acción 1: qué hacer').selectOption({ label: 'Poner una etiqueta' });
    await page.getByLabel('Acción 1: etiqueta').selectOption({ label: 'Lead (envía el evento a Meta)' });
    await check('regla');
    await page.getByRole('button', { name: 'Guardar como borrador' }).click();
    await page.getByRole('button', { name: 'Activar', exact: true }).click();
    await expect(page.getByText('Activa', { exact: true }).first()).toBeVisible();

    for (const [name, phone, budget] of [['Ana Cumple', '0984217731', '500'], ['Beto Curioso', '0984217732', '']] as const) {
      const visitor = await context.newPage();
      await visitor.goto(`/v1/public/forms/${form.public_token}/page`);
      await visitor.getByLabel(/Nombre/).fill(name);
      await visitor.getByRole('textbox', { name: /WhatsApp/ }).fill(phone);
      if (budget) await visitor.getByLabel('Presupuesto').fill(budget);
      await visitor.locator('input[name=consent]').check();
      await visitor.getByRole('button', { name: 'Enviar' }).click();
      await expect(visitor.getByText(/Gracias/)).toBeVisible();
      await visitor.close();
    }
    const tags = async (): Promise<Record<string, string[]>> => {
      const { items } = (await (await request.get(`${api}/contacts`, { headers })).json()) as { items: Array<{ name: string; tags: Array<{ name: string }> }> };
      return Object.fromEntries(items.map((c) => [c.name, c.tags.map((t) => t.name)]));
    };
    await expect.poll(tags, { timeout: 30_000 }).toEqual({ 'Ana Cumple': ['Lead'], 'Beto Curioso': [] });
  });
}
