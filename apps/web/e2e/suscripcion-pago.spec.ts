// E2E de «Suscripción y pago» en un navegador real contra la API y la web COMPILADAS: suscripción, método de pago (sin pedir ningún dato de tarjeta), recargas y pagos. En claro y oscuro,
// a 1440 y 390 px: sin desborde y con contraste AA.
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { createAccount, uiLogin, uniqueEmail } from './support';

for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
    test(`suscripción y pago (${scheme}, ${size.width} px)`, async ({ page, request }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const email = await createAccount(request, uniqueEmail('pago'));
      await uiLogin(page, email);
      await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
      await page.goto('/settings/billing');
      await page.getByRole('link', { name: 'Suscripción, método de pago y tus pagos' }).click();

      await expect(page.getByRole('heading', { name: 'Suscripción y método de pago' })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Suscripción al plan' })).toContainText('prueba gratuita');
      await expect(page.getByRole('region', { name: 'Método de pago' })).toContainText('Sales Smart no guarda tu tarjeta');
      await expect(page.getByRole('region', { name: 'Consumo pagado (créditos IA)' })).toContainText('Gasto del mes');
      await expect(page.getByRole('region', { name: 'Pagos', exact: true })).toContainText('Sin pagos todavía.');
      await expect(page.locator('main input')).toHaveCount(0); // aquí no se escribe ningún dato
      await expect(page.locator('main')).not.toContainText(/costo|margen|kunfu/i);

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const outside = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && !e.closest('.sr-only, [class*="overflow-x-auto"]') && b.right > window.innerWidth + 0.5; }).length);
      expect(outside).toBe(0);
      expect((await page.evaluate(auditContrast)).low).toEqual([]);
      if (process.env['SHOTS']) {
        await page.setViewportSize({ width: size.width, height: size.width > 800 ? 1100 : 2000 });
        await page.screenshot({ path: `${process.env['SHOTS']}/pago-${scheme}-${size.width}.png` });
      }
    });
  }
}
