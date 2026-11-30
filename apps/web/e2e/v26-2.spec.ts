// E2E de V26 · 26.2 en un navegador real: a un producto se le pone descripción y una foto de la biblioteca, se autoriza para la IA con confirmación y la biblioteca dice dónde se usa. A 320 y 390 px,
// en claro y oscuro: sin desborde y con contraste AA.
import { expect, test, type APIRequestContext } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function fixture(request: APIRequestContext, tag: string): Promise<string> {
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const up = await request.post(`${apiBase}/v1/library/assets`, { headers: { authorization: `Bearer ${token}`, 'content-type': 'image/jpeg', 'x-filename': 'foto-producto-con-un-nombre-bastante-largo.jpg' }, data: JPEG });
  expect(up.status(), await up.text()).toBe(201);
  const q = await request.post(`${apiBase}/v1/queues`, { headers: json(token), data: { name: 'Tienda' } });
  expect(q.status(), await q.text()).toBe(201);
  const { id } = (await q.json()) as { id: string };
  const p = await request.post(`${apiBase}/v1/queues/${id}/products`, { headers: json(token), data: { name: 'Corte de cabello', kind: 'service', price: '12.50' } });
  expect(p.status(), await p.text()).toBe(201);
  return email;
}

for (const scheme of ['light', 'dark'] as const) {
  test(`productos con fotos (${scheme}): descripción, foto, permiso para la IA y uso en la biblioteca, sin desborde en móvil`, async ({ page, request }) => {
    const email = await fixture(request, `v262${scheme}`);
    await page.emulateMedia({ colorScheme: scheme });
    await uiLogin(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto('/departments');
    await page.getByRole('button', { name: 'Configurar Tienda' }).click();
    const department = page.getByRole('dialog', { name: 'Configurar Tienda' });
    await department.getByRole('button', { name: 'Descripción y fotos de Corte de cabello' }).click();
    const detail = department.getByRole('group', { name: 'Detalle de Corte de cabello' });
    await detail.getByLabel('Descripción (opcional)').fill('Incluye lavado y peinado');
    await detail.getByRole('button', { name: 'Guardar descripción' }).click();
    await expect(detail.getByRole('button', { name: 'Guardar descripción' })).toHaveCount(0);

    await detail.getByRole('button', { name: 'Agregar foto' }).click();
    const picker = page.getByRole('dialog', { name: 'Elegir una foto para Corte de cabello' });
    // El selector se abre a la vista aunque el departamento esté desplazado
    await expect(picker).toBeInViewport();
    await picker.getByRole('button', { name: /^Elegir foto-producto/ }).click();
    await picker.getByRole('button', { name: 'Usar este archivo' }).click();
    await expect(detail.getByRole('listitem')).toHaveCount(1);

    await detail.getByRole('button', { name: /^Permitir a la IA/ }).click();
    const confirm = page.getByRole('dialog', { name: 'Permitir a la IA' });
    await expect(confirm).toBeInViewport();
    await page.keyboard.press('Escape'); // cierra solo la confirmación
    await expect(confirm).toHaveCount(0);
    await expect(department).toBeVisible();
    await detail.getByRole('button', { name: /^Permitir a la IA/ }).click();
    await confirm.getByRole('button', { name: 'Sí, permitir' }).click();
    await expect(detail.getByText('Disponible para la IA')).toBeVisible();

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await detail.scrollIntoViewIfNeeded();
      // Todo el catálogo, no solo el panel: el diálogo recorta lo que sobra y el ancho de desplazamiento no lo delataría
      const outside = await department.getByRole('region', { name: 'Catálogo de productos y servicios' }).evaluate((el) => [el, ...el.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > el.getBoundingClientRect().right + 0.5 || b.left < el.getBoundingClientRect().left - 0.5); }).length);
      expect(outside, `${width}px`).toBe(0);
      const fits = await department.evaluate((el) => { const box = el.getBoundingClientRect(); const inner = el.querySelector('section[aria-label="Catálogo de productos y servicios"]')!.getBoundingClientRect(); return inner.right <= box.right + 0.5; });
      expect(fits, `${width}px catálogo dentro del diálogo`).toBe(true);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${width}px`).toEqual([]);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/library');
    await expect(page.getByText('Usado en 1 producto')).toBeVisible();
    await expect(page.getByText('Para la IA')).toBeVisible();
  });
}
