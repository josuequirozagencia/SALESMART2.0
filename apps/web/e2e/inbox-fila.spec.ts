// E2E de la fila del Inbox (ADR-88) con layout real, contra la API y la web COMPILADAS: las etiquetas ocupan el espacio libre de la fila (no solo «+N»), junto a la marca de la IA.
import { expect, test } from '@playwright/test';
import { auditContrast } from './contrast';
import { addConversation, fixture, uiLogin, withDb } from './fu-support';

const TAGS: Array<[string, string]> = [['BELLEZA', '#4f46e5'], ['CALL', '#dc2626'], ['NORTE', '#059669'], ['VIP', '#facc15'], ['MICRO', '#03002e'], ['Seguimiento', '#7c3aed']];

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, width, height] of [['teléfono', 390, 800], ['teléfono angosto', 360, 740], ['escritorio', 1440, 900]] as const) {
    test(`fila con etiquetas (${scheme}, ${name})`, async ({ page, request }, info) => {
      test.setTimeout(150_000);
      const f = await fixture(request, `fila${scheme}${width}`);
      const id = await addConversation(f, 'Andrea Carrera', '593984218801', { status: 'active', total: 2, last: 1 });
      await withDb(async (db) => {
        const c = (await db.query(`SELECT organization_id AS org, contact_id AS contact FROM conversations WHERE id = $1`, [id])).rows[0] as { org: string; contact: string };
        for (const [tag, color] of TAGS) {
          await db.query(`WITH t AS (INSERT INTO tags(id, organization_id, name, color, is_system) VALUES (gen_random_uuid(), $1, $2, $3, false) RETURNING id) INSERT INTO contact_tags(organization_id, contact_id, tag_id, set_by) SELECT $1, $4, id, 'user' FROM t`, [c.org, tag, color, c.contact]);
        }
      });
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await uiLogin(page, f.email);
      await page.goto('/inbox');

      const row = page.getByRole('link', { name: /Andrea Carrera/ });
      await expect(row.locator('[data-follow-up]')).toHaveText('2/2');
      // con el espacio libre de la fila caben al menos dos etiquetas (el fallo anterior dejaba solo «+N»)
      const shown = async (): Promise<number> => {
        let n = 0;
        for (const [tag] of TAGS) n += await row.getByText(tag, { exact: true }).count();
        return n;
      };
      await expect.poll(shown).toBeGreaterThanOrEqual(2);
      const box = await row.boundingBox();
      for (const el of await row.locator('[role="img"], [data-follow-up]').all()) {
        const b = await el.boundingBox();
        if (b) expect(b.x + b.width).toBeLessThanOrEqual(box!.x + box!.width + 0.5);
      }
      expect((await page.evaluate(auditContrast)).low, `${scheme} ${name}`).toEqual([]);
      await info.attach('fila', { body: await page.screenshot(), contentType: 'image/png' });
      if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/fila-${scheme}-${width}.png` });
    });
  }
}
