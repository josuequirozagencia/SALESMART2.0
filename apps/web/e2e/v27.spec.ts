// E2E de V27 en un navegador real contra la API y la web COMPILADAS (push de mentira): en Configuración › Notificaciones el sonido se desbloquea con un clic, el volumen se recuerda, la tarjeta dice el
// estado de este navegador y la prueba explica qué pasó; y la marca fija el volumen base. A 320 y 390 px, en claro y oscuro: sin desborde y con contraste AA.
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { adminToken, createAccount, state, uiLogin as login, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

for (const scheme of ['light', 'dark'] as const) {
  test(`notificaciones (${scheme}): sonido bloqueado y desbloqueado, volumen recordado, estado del navegador y prueba sin navegadores`, async ({ page, request }) => {
    const email = await createAccount(request, uniqueEmail(`v27${scheme}`));
    // El permiso que informa el navegador sin interfaz depende de cuál sea (el de la CI dice «bloqueado» aunque se le conceda): se fija en «sin decidir», que es como llega una persona nueva
    await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' }));
    await page.emulateMedia({ colorScheme: scheme });
    await uiLogin(page, email);
    await page.goto('/settings/notifications');
    // Recién cargada, sin ningún toque, el navegador no deja sonar
    const blocked = page.getByText('El sonido está bloqueado hasta que toques la pantalla.');
    await expect(blocked).toBeVisible();
    await page.getByRole('button', { name: 'Activar sonido' }).click();
    await expect(blocked).toBeHidden();
    await expect(page.getByText('El sonido está listo en este navegador.')).toBeVisible();

    // El primer clic en cualquier control no se pierde por un salto de la pantalla
    await page.reload();
    await expect(blocked).toBeVisible();
    const celebrate = page.getByRole('switch', { name: 'Celebrar las ventas' });
    await celebrate.uncheck();
    await celebrate.check();

    const volume = page.getByRole('slider', { name: /Volumen/ });
    await volume.fill('40');
    await page.reload();
    await expect(page.getByRole('slider', { name: /Volumen/ })).toHaveValue('40');

    const card = page.getByRole('region', { name: 'Notificaciones del navegador' });
    await expect(card.getByRole('status', { name: 'Estado de los avisos' })).toContainText('No activadas en este navegador.');
    await expect(card.getByText(/Las que no tienen responsable avisan a los administradores/)).toBeVisible();
    await card.getByRole('button', { name: 'Enviar notificación de prueba' }).click();
    await expect(card.getByText('No tienes ningún navegador activado.')).toBeVisible();

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const outside = await card.evaluate((el) => [el, ...el.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > window.innerWidth + 0.5 || b.left < -0.5); }).length);
      expect(outside, `${width}px`).toBe(0);
      const { low } = await page.evaluate(auditContrast);
      expect(low, `${scheme} ${width}px`).toEqual([]);
    }
  });
}

test('con el permiso bloqueado la tarjeta lo dice, explica cómo desbloquearlo y no deja activar', async ({ page, request }) => {
  const email = await createAccount(request, uniqueEmail('v27blocked'));
  await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'denied' }));
  await uiLogin(page, email);
  await page.goto('/settings/notifications');
  const card = page.getByRole('region', { name: 'Notificaciones del navegador' });
  await expect(card.getByRole('status', { name: 'Estado de los avisos' })).toContainText('El permiso está bloqueado.');
  await expect(card.getByRole('status', { name: 'Estado de los avisos' })).toContainText(/candado|Notificaciones/);
  await expect(card.getByRole('button', { name: 'Activar notificaciones' })).toBeDisabled();
});

test('el Súper Admin fija el volumen base y llega a la marca pública', async ({ page, request }) => {
  const { rootEmail, rootPassword, apiBase } = state();
  await login(page, rootEmail, rootPassword);
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await page.goto('/platform/branding');
  const section = page.getByRole('region', { name: 'Sonido de notificación' });
  await section.getByRole('slider', { name: /Volumen base/ }).fill('150');
  await section.getByRole('button', { name: 'Guardar volumen' }).click();
  await expect(section.getByText(/Volumen base guardado/)).toBeVisible();
  await expect.poll(async () => ((await (await request.get(`${apiBase}/v1/branding`)).json()) as { sound_gain: number }).sound_gain).toBe(150);
  // Se deja como estaba para las demás pruebas
  const token = await adminToken(request);
  expect((await request.put(`${apiBase}/v1/platform/branding/sound-gain`, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, data: { gain: 100 } })).status()).toBe(200);
});
