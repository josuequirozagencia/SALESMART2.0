// E2E de V26 · 26.3 en un navegador real: en Agentes IA › Comportamiento se activa el envío de fotos de productos y el precio, y se guarda. A 320 y 390 px, en claro y oscuro: sin desborde y con contraste AA.
import { expect, test, type APIRequestContext } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 6)]);
const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

/** Una empresa con un producto que tiene una foto autorizada para la IA y un agente. */
async function fixture(request: APIRequestContext, tag: string): Promise<string> {
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const up = await request.post(`${apiBase}/v1/library/assets`, { headers: { authorization: `Bearer ${token}`, 'content-type': 'image/jpeg', 'x-filename': 'corte.jpg' }, data: JPEG });
  expect(up.status(), await up.text()).toBe(201);
  const asset = ((await up.json()) as { id: string }).id;
  expect((await request.patch(`${apiBase}/v1/library/assets/${asset}`, { headers: json(token), data: { usable_by_ai: true } })).status()).toBe(200);
  const q = await request.post(`${apiBase}/v1/queues`, { headers: json(token), data: { name: 'Tienda' } });
  expect(q.status(), await q.text()).toBe(201);
  const queue = ((await q.json()) as { id: string }).id;
  const p = await request.post(`${apiBase}/v1/queues/${queue}/products`, { headers: json(token), data: { name: 'Corte de cabello', price: '12.50' } });
  expect(p.status(), await p.text()).toBe(201);
  const product = ((await p.json()) as { id: string }).id;
  expect((await request.put(`${apiBase}/v1/queues/${queue}/products/${product}/photos`, { headers: json(token), data: { asset_ids: [asset] } })).status()).toBe(200);
  const a = await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Vendedora' } });
  expect(a.status(), await a.text()).toBe(201);
  return email;
}

for (const scheme of ['light', 'dark'] as const) {
  test(`agente que envía fotos (${scheme}): la opción se activa, se guarda y no desborda en móvil`, async ({ page, request }) => {
    const email = await fixture(request, `v263${scheme}`);
    await page.emulateMedia({ colorScheme: scheme });
    await uiLogin(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto('/agents');
    await page.getByRole('button', { name: /Vendedora/ }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Comportamiento' }).click();
    const section = dialog.getByRole('region', { name: 'Fotos de productos' });
    await expect(section.getByText('1 producto tiene fotos disponibles para la IA.')).toBeVisible();
    const send = section.getByRole('switch', { name: 'Puede enviar fotos de los productos del departamento' });
    const price = section.getByRole('switch', { name: 'Incluir el precio en el pie de la foto' });
    await expect(price).toBeDisabled();
    await send.check();
    await price.check();
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await expect(dialog.getByText('Cambios guardados.')).toBeVisible();

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await section.scrollIntoViewIfNeeded();
      const outside = await section.evaluate((el) => [el, ...el.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > window.innerWidth + 0.5 || b.left < -0.5); }).length);
      expect(outside, `${width}px`).toBe(0);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${width}px`).toEqual([]);
    }
  });
}
