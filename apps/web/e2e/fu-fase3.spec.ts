// (ADR-88) La fila también lleva etiquetas: con layout real ocupan el espacio libre (no solo «+N»). Se comprueba aquí para no crear más cuentas: la suite está al límite de registros por hora.
// E2E de ADR-87 · Fase 3, contra la API y la web COMPILADAS: la marca del seguimiento con IA en la fila de la lista del Inbox y sus filtros.
//  · Escritorio (1440) y teléfono (390 y 360), claro y oscuro: cada fila muestra su chip con ícono y texto, los filtros traen solo lo que dicen, sin desborde y con contraste AA.
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { addConversation, fixture, json, uiLogin, withDb } from './fu-support';
import { state } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

const TAGS: Array<[string, string]> = [['BELLEZA', '#4f46e5'], ['CALL', '#dc2626'], ['NORTE', '#059669'], ['VIP', '#facc15'], ['MICRO', '#03002e']];

async function noOverflow(page: Page, label: string): Promise<void> {
  // la pantalla del chat entra deslizándose (180 ms): se mide cuando las animaciones terminaron, o en la CI se ve un desborde que no existe
  await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished.catch(() => undefined))));
  const outside = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll('main *, [role="region"] *, [role="complementary"] *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && getComputedStyle(e).position !== 'fixed' && b.right > w + 0.5; }).length;
  });
  expect(outside, label).toBe(0);
}

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, width, height] of [['escritorio', 1440, 900], ['teléfono', 390, 800], ['teléfono angosto', 360, 740]] as const) {
    test(`lista con seguimiento (${scheme}, ${name}): chips y filtros`, async ({ page, request }) => {
      test.setTimeout(150_000);
      const f = await fixture(request, `fu3${scheme}${width}`);
      const active = await addConversation(f, 'Cliente Activo', '593984218701', { status: 'active', total: 3, last: 1 });
      const paused = await addConversation(f, 'Cliente Pausa', '593984218702', { status: 'paused', total: 3, last: 1, silence: 'never_replied' });
      const replied = await addConversation(f, 'Cliente Respondio', '593984218703', { status: 'replied', total: 3, last: 2, repliedStep: 2 });
      const ended = await addConversation(f, 'Cliente Termino', '593984218704', { status: 'finished_no_reply', total: 3, last: 3 });
      await addConversation(f, 'Cliente Simple', '593984218705');
      await withDb(async (db) => {
        const c = (await db.query(`SELECT organization_id AS org, contact_id AS contact FROM conversations WHERE id = $1`, [active])).rows[0] as { org: string; contact: string };
        for (const [tag, color] of TAGS) {
          await db.query(`WITH t AS (INSERT INTO tags(id, organization_id, name, color, is_system) VALUES (gen_random_uuid(), $1, $2, $3, false) RETURNING id) INSERT INTO contact_tags(organization_id, contact_id, tag_id, set_by) SELECT $1, $4, id, 'user' FROM t`, [c.org, tag, color, c.contact]);
        }
      });
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await uiLogin(page, f.email);
      await page.goto('/inbox');

      const row = (n: string) => page.getByRole('link', { name: new RegExp(n) });
      await expect(row('Cliente Activo')).toBeVisible();
      const mark = (n: string) => row(n).locator('[data-follow-up]');
      await expect(mark('Cliente Activo')).toHaveText('2/3');
      await expect(mark('Cliente Pausa')).toHaveText('2/3');
      await expect(mark('Cliente Pausa')).toHaveAttribute('data-follow-up', 'warn');
      await expect(mark('Cliente Respondio')).toHaveText('2');
      await expect(mark('Cliente Termino')).toHaveAttribute('data-follow-up', 'muted');
      await expect(mark('Cliente Simple')).toHaveCount(0);
      // caben al menos dos etiquetas (el fallo anterior dejaba solo «+N»)
      const shownTags = async (): Promise<number> => {
        let n = 0;
        for (const [tag] of TAGS) n += await row('Cliente Activo').getByText(tag, { exact: true }).count();
        return n;
      };
      await expect.poll(shownTags).toBeGreaterThanOrEqual(2);
      if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/fila-${scheme}-${width}.png` });
      // lo que dice el enlace para un lector de pantalla
      await expect(row('Cliente Activo')).toHaveAccessibleName(/Seguimiento con IA en curso: paso 2 de 3/);
      await noOverflow(page, `${name} · lista`);
      const audit = await page.evaluate(auditContrast);
      expect(audit.low, `${scheme} ${name} · lista`).toEqual([]);

      // filtros: «Con seguimiento» deja las dos que siguen vivas
      await page.getByRole('button', { name: /^Filtros/ }).click();
      await page.getByRole('button', { name: 'Con seguimiento' }).click();
      await expect(row('Cliente Activo')).toBeVisible();
      await expect(row('Cliente Pausa')).toBeVisible();
      await expect(row('Cliente Respondio')).toHaveCount(0);
      await expect(row('Cliente Termino')).toHaveCount(0);
      await expect(row('Cliente Simple')).toHaveCount(0);
      await noOverflow(page, `${name} · filtros`);
      const audit2 = await page.evaluate(auditContrast);
      expect(audit2.low, `${scheme} ${name} · filtros`).toEqual([]);

      // el silencio y el paso se combinan; un estado concreto cambia el resultado
      await page.getByRole('combobox', { name: 'Silencio del cliente' }).selectOption('never_replied');
      await expect(row('Cliente Pausa')).toBeVisible();
      await expect(row('Cliente Activo')).toHaveCount(0);
      await page.getByRole('combobox', { name: 'Silencio del cliente' }).selectOption('');
      await page.getByRole('combobox', { name: 'Seguimiento con IA' }).selectOption('replied');
      await expect(row('Cliente Respondio')).toBeVisible();
      await expect(row('Cliente Activo')).toHaveCount(0);
      await page.getByRole('combobox', { name: 'Seguimiento con IA' }).selectOption('finished_no_reply');
      await expect(row('Cliente Termino')).toBeVisible();
      await expect(row('Cliente Respondio')).toHaveCount(0);

      // el servidor y la base dicen lo mismo
      const r = await request.get(`${state().apiBase}/v1/conversations?tab=working&follow_up=any&follow_up_step=2`, { headers: json(f.token) });
      expect(r.status()).toBe(200);
      const ids = ((await r.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort();
      expect(ids).toEqual([active, paused].sort());
      expect(replied).not.toBe(ended);
      await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
    });
  }
}
