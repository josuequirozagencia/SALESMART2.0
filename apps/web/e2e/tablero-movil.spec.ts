// E2E del tablero de oportunidades en el teléfono: los seis botones de la tarjeta (44 px cada uno) no caben en una columna de 260 px y la columna
// siguiente tapaba lo que sobraba. El tablero se desplaza a lo ancho, así que `scrollWidth` de la página no lo delata: se mide cada control contra su tarjeta
// y cada tarjeta contra su columna.
import { expect, test, type Page } from '@playwright/test';
import { apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

/** Qué se sale de su caja en el tablero: controles de una tarjeta, o tarjetas de su columna. Vacío si todo cabe. */
const overflows = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const inside = (child: Element, parent: Element): boolean => {
      const c = child.getBoundingClientRect();
      const p = parent.getBoundingClientRect();
      return c.left >= p.left - 1 && c.right <= p.right + 1;
    };
    for (const card of document.querySelectorAll('article[aria-label^="Oportunidad de"]')) {
      const column = card.closest('section');
      if (column && !inside(card, column)) {
        const [c, p] = [card.getBoundingClientRect(), column.getBoundingClientRect()];
        out.push(`tarjeta ${Math.round(c.left)}–${Math.round(c.right)} fuera de su columna ${Math.round(p.left)}–${Math.round(p.right)}`);
      }
      for (const el of card.querySelectorAll('button, select')) if (!inside(el, card)) out.push(el.getAttribute('aria-label') ?? el.tagName);
    }
    return out;
  });

test('las tarjetas del tablero caben en su columna, en teléfono y escritorio', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail('tablero-movil'));
  const token = await apiLogin(request, email);
  const contact = await request.post(`${apiBase}/v1/contacts`, { headers: json(token), data: { name: 'Lilibeth Natasha Toaquisa Guamán', phones: ['+593978675415'] } });
  expect(contact.status(), await contact.text()).toBe(201);
  const { id } = (await contact.json()) as { id: string };
  expect((await request.post(`${apiBase}/v1/opportunities`, { headers: json(token), data: { contact_id: id, amount: '1250.00' } })).status()).toBe(201);

  await page.setViewportSize({ width: 428, height: 926 });
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto('/opportunities');
  const card = page.getByRole('article', { name: /Oportunidad de Lilibeth/ });
  await expect(card).toBeVisible();

  for (const [width, height] of [[428, 926], [390, 844], [360, 800], [320, 700], [768, 1024], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    await card.scrollIntoViewIfNeeded();
    expect(await overflows(page), `a ${width} px`).toEqual([]);
    if (width < 768) {
      // Los botones conservan su área táctil de 44 px
      const box = await card.getByRole('button', { name: /^Citas de / }).boundingBox();
      expect(box!.width, `a ${width} px`).toBeGreaterThanOrEqual(44);
      // Y la columna no se hace más ancha que la pantalla
      const column = await card.locator('xpath=ancestor::section[1]').boundingBox();
      expect(column!.width, `a ${width} px`).toBeLessThanOrEqual(width - 16);
    }
    await card.screenshot({ path: `test-results/tablero-${width}.png` });
  }
});
