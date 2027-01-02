// E2E de Configuración › Conexiones como tarjetas, en un navegador real contra la API y la web COMPILADAS: monogramas, estados, datos reales y acciones al pie. En claro y oscuro, a 1440 y
// 390 px: sin desborde, con contraste AA, y en el teléfono los botones de las tarjetas miden al menos 44 px.
import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
    test(`tarjetas de Conexiones (${scheme}, ${size.width} px)`, async ({ page, request }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const email = await createAccount(request, uniqueEmail('tarjetas'));
      const auth = { authorization: `Bearer ${await apiLogin(request, email)}`, 'content-type': 'application/json' };
      const digits = String(randomInt(100_000_000, 999_999_999));
      const created = await request.post(`${state().apiBase}/v1/channels`, { headers: auth, data: { name: 'Ventas tarjetas', waba_id: `12${digits}`, phone_number_id: `10${digits}`, access_token: 'fake-valid-token' } });
      expect(created.status(), await created.text()).toBe(201);

      await uiLogin(page, email);
      await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
      await page.goto('/settings/connections');

      const number = page.getByRole('listitem', { name: 'Ventas tarjetas' });
      await expect(number).toContainText('Conectado');
      await expect(number.locator('[data-logo="whatsapp"]')).toBeVisible();
      await expect(number).not.toContainText('WABA ID');
      await expect(page.getByRole('listitem', { name: 'GoHighLevel' })).toContainText('Sin configurar');
      await expect(page.getByRole('listitem', { name: 'Telefonía (llamadas)' })).toContainText('Próximamente');
      await expect(page.getByRole('listitem', { name: 'Telefonía (llamadas)' }).getByRole('button')).toHaveCount(0);
      await expect(page.getByRole('listitem', { name: 'WhatsApp por QR' })).toContainText('No es la API oficial de WhatsApp');
      await expect(page.locator('body')).not.toContainText('fake-valid-token');

      const check = async (label: string): Promise<void> => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label).toBe(true);
        const outside = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && !e.closest('.sr-only, [class*="overflow-x-auto"]') && b.right > window.innerWidth + 0.5; }).length);
        expect(outside, label).toBe(0);
        expect((await page.evaluate(auditContrast)).low, label).toEqual([]);
      };
      await check('cerradas');

      // «Gestionar» despliega los datos técnicos y las acciones del número
      await number.getByRole('button', { name: 'Gestionar Ventas tarjetas' }).click();
      await expect(number).toContainText('WABA ID');
      await expect(number.getByRole('button', { name: 'Comprobar Ventas tarjetas' })).toBeVisible();
      await check('abierta');

      if (size.width < 768) {
        const small = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Conexiones"] button, [aria-label="Conexiones"] a, [aria-label="Lista de integraciones"] a')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height < 44; }).map((e) => e.textContent));
        expect(small).toEqual([]);
      }
    });
  }
}
