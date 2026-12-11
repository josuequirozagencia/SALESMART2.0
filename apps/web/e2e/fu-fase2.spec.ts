// E2E de ADR-87 · Fase 2, contra la API y la web COMPILADAS: la barra de «Seguimiento con IA» sobre el redactor y su tarjeta en el panel del contacto.
//  · Escritorio y teléfono, claro y oscuro: ofrece activar con el silencio, muestra los pasos y su hora, activa, pausa, reanuda y cancela; sin desborde horizontal y con contraste AA.
//  · A↔B: la persona de otra empresa no ve ni toca el seguimiento (404 uniforme).
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uniqueEmail } from './support';
import { fixture, json, uiLogin, withDb } from './fu-support';

test.use({ viewport: { width: 1440, height: 900 } });

/** Nada de la pantalla del chat se sale por la derecha (`overflow: hidden` esconde el desborde: se mide cada elemento). */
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
    test(`barra de seguimiento (${scheme}, ${name}): ofrece, activa, pausa, reanuda y cancela`, async ({ page, request }) => {
      test.setTimeout(120_000);
      const f = await fixture(request, `fu2${scheme}${width}`);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await uiLogin(page, f.email);
      await page.goto(`/inbox/${f.conversation}`);
      const bar = page.getByRole('region', { name: 'Seguimiento con IA', exact: true });
      await expect(bar).toContainText('Sin respuesta desde hace 3 h');
      await noOverflow(page, `${name} · ofrecer`);

      await bar.getByRole('button', { name: 'Activar seguimiento con IA' }).click();
      const dialog = page.getByRole('dialog', { name: 'Activar seguimiento con IA' });
      await expect(dialog).toContainText('Vendedora');
      await expect(dialog.getByRole('list', { name: 'Pasos del seguimiento' }).getByRole('listitem')).toHaveCount(2);
      await expect(dialog).toContainText('Cae fuera de la ventana de 24 h de WhatsApp: se omitirá.');
      await noOverflow(page, `${name} · confirmación`);
      const audit = await page.evaluate(auditContrast);
      expect(audit.low, `${scheme} ${name} · confirmación`).toEqual([]);
      await dialog.getByRole('button', { name: 'Activar seguimiento' }).click();
      await expect(dialog).toBeHidden();
      await expect(bar).toContainText('Seguimiento con IA · Paso 1 de 2');
      await expect(bar).toContainText('Próximo envío:');
      await noOverflow(page, `${name} · en curso`);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${name} · en curso`).toEqual([]);

      // la base lo guardó como una cadena manual activa
      await withDb(async (db) => {
        const r = (await db.query(`SELECT status, origin, total_steps FROM agent_follow_up_chains WHERE conversation_id = $1 AND is_current`, [f.conversation])).rows;
        expect(r).toEqual([{ status: 'active', origin: 'manual', total_steps: 2 }]);
      });

      await bar.getByRole('button', { name: 'Pausar' }).click();
      await expect(bar).toContainText('en pausa');
      await bar.getByRole('button', { name: 'Reanudar' }).click();
      await expect(bar.getByRole('button', { name: 'Pausar' })).toBeVisible();
      await bar.getByRole('button', { name: 'Cancelar seguimiento' }).click();
      await bar.getByRole('button', { name: 'Sí, cancelar' }).click();
      // al cancelar vuelve a ofrecerse (el último mensaje sigue siendo nuestro)
      await expect(bar.getByRole('button', { name: 'Activar seguimiento con IA' })).toBeVisible();
      await withDb(async (db) => {
        const r = (await db.query(`SELECT status, ended_reason FROM agent_follow_up_chains WHERE conversation_id = $1 ORDER BY started_at DESC LIMIT 1`, [f.conversation])).rows;
        expect(r).toEqual([{ status: 'cancelled', ended_reason: 'cancelled_by_user' }]);
      });
      await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
    });
  }
}

test('el panel del contacto muestra el estado y los pasos; con un seguimiento activo, sus botones', async ({ page, request }) => {
  test.setTimeout(120_000);
  const f = await fixture(request, 'fu2panel');
  await uiLogin(page, f.email);
  await page.goto(`/inbox/${f.conversation}`);
  const aside = page.getByRole('complementary', { name: 'Datos del contacto' });
  // en pantallas anchas el panel ya está abierto: se mira el estado del botón, no si ya se dibujó
  const toggle = page.getByRole('button', { name: 'Datos del contacto', exact: true }).first();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
  await expect(aside).toBeVisible();
  const card = aside.getByRole('region', { name: 'Estado del seguimiento con IA' });
  await card.getByRole('button', { name: 'Activar seguimiento con IA' }).click();
  await page.getByRole('dialog', { name: 'Activar seguimiento con IA' }).getByRole('button', { name: 'Activar seguimiento' }).click();
  await expect(card).toContainText('Activo');
  await expect(card).toContainText('lo activó');
  await card.getByText('Ver pasos').click();
  await expect(card.getByRole('list', { name: 'Pasos del seguimiento' }).getByRole('listitem')).toHaveCount(2);
  await request.patch(`${state().apiBase}/v1/agents/${f.agent}`, { headers: json(f.token), data: { active: false } });
});

test('aislamiento A↔B: otra empresa no ve ni toca el seguimiento de una conversación ajena', async ({ request }) => {
  const a = await fixture(request, 'fu2a');
  const other = await apiLogin(request, await createAccount(request, uniqueEmail('fu2b')));
  const { apiBase } = state();
  const url = `${apiBase}/v1/conversations/${a.conversation}/follow-up`;
  expect((await request.get(url, { headers: json(other) })).status()).toBe(404);
  expect((await request.post(url, { headers: json(other) })).status()).toBe(404);
  for (const act of ['pause', 'resume', 'cancel']) expect((await request.post(`${url}/${act}`, { headers: json(other) })).status(), act).toBe(404);
  await request.patch(`${apiBase}/v1/agents/${a.agent}`, { headers: json(a.token), data: { active: false } });
});
