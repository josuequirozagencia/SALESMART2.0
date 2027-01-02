// E2E de «Plan y créditos IA» en un navegador real contra la API y la web COMPILADAS: plan actual y medidores, planes, créditos (disponibles, consumo, historial) y paquetes. En claro y
// oscuro, a 1440 y 390 px: sin desborde, con contraste AA, y el cliente nunca recibe el costo ni el margen.
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { adminToken, createAccount, state, uiLogin, uniqueEmail } from './support';

for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
    test(`plan y créditos IA (${scheme}, ${size.width} px)`, async ({ page, request }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const root = { authorization: `Bearer ${await adminToken(request)}`, 'content-type': 'application/json' };
      const tag = randomBytes(3).toString('hex');
      const plan = await request.post(`${state().apiBase}/v1/platform/plans`, { headers: root, data: { name: `Crecimiento ${tag}`, price_amount: '79', billing_period: 'monthly', max_users: 5, max_connections: 8 } });
      expect(plan.status(), await plan.text()).toBe(201);
      const pack = await request.post(`${state().apiBase}/v1/platform/billing/credit-packs`, { headers: root, data: { name: `2000 créditos ${tag}`, credits: 2000, price_amount: '35' } });
      expect(pack.status(), await pack.text()).toBe(201);

      const email = await createAccount(request, uniqueEmail('plan'));
      await uiLogin(page, email);
      await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
      const summary = page.waitForResponse((r) => r.url().endsWith('/v1/ai/credits/summary'));
      await page.goto('/settings/billing');
      const body = await (await summary).text();
      expect(body).not.toMatch(/cost|margin|usd|pct/i);

      await expect(page.getByRole('heading', { name: 'Plan y créditos IA' })).toBeVisible();
      await expect(page.getByLabel('Lo que usas de tu plan')).toContainText('Usuarios');
      await expect(page.getByRole('list', { name: 'Planes' })).toContainText(`Crecimiento ${tag}`);
      await expect(page.getByRole('heading', { name: 'Créditos IA', exact: true })).toBeVisible();
      await expect(page.getByText('créditos disponibles')).toBeVisible();
      await expect(page.getByRole('list', { name: 'Historial reciente' })).toContainText('Bienvenida');
      await expect(page.getByRole('list', { name: 'Paquetes de créditos' })).toContainText(`2000 créditos ${tag}`);
      await expect(page.locator('main')).not.toContainText(/costo|margen|openai/i);

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const outside = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && !e.closest('.sr-only, [class*="overflow-x-auto"]') && b.right > window.innerWidth + 0.5; }).length);
      expect(outside).toBe(0);
      expect((await page.evaluate(auditContrast)).low).toEqual([]);
      if (process.env['SHOTS']) {
        await page.setViewportSize({ width: size.width, height: size.width > 800 ? 1900 : 3400 });
        await page.screenshot({ path: `${process.env['SHOTS']}/plan-${scheme}-${size.width}.png` });
      }
    });
  }
}
