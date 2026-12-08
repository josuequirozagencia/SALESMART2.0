// E2E del menú de mensajes en un navegador real contra la API y la web COMPILADAS: abrir con la flechita, el clic derecho y manteniendo pulsado; Info, Responder, Copiar,
// Reaccionar y Reenviar; el panel translúcido legible en claro y oscuro; sin salirse de la pantalla en el teléfono, con «atrás» que lo cierra y el arrastre para responder intacto.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomInt } from 'node:crypto';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Una empresa con WhatsApp oficial (de mentira) y una conversación en curso (un mensaje del cliente y uno nuestro ya entregado), más otra conversación a la que reenviar. */
async function fixture(request: APIRequestContext): Promise<{ email: string; convId: string; destId: string }> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_official/meta_cloud/credentials`, { headers: root, data: { values: { app_id: '1234567890', app_secret: 'app-secret-e2e-menu-0123456789abcdef', verify_token: 'verify-e2e-menu-0123456789' } } })).status()).toBe(200);
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_official/active`, { headers: root, data: { provider: 'meta_cloud' } })).status()).toBe(200);
  const email = await createAccount(request, uniqueEmail('menu'));
  const adm = json(await apiLogin(request, email));
  const ch = await request.post(`${apiBase}/v1/channels`, { headers: adm, data: { name: 'Línea menú', waba_id: '1234567890123', phone_number_id: `10${randomInt(1_000_000_000, 9_999_999_999)}`, access_token: 'fake-valid-token' } });
  expect(ch.status(), await ch.text()).toBe(201);
  const channel = (await ch.json()) as { id: string };
  const { convId, destId } = await withDb(async (db) => {
    const me = (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string };
    const phone = `5939${randomInt(10_000_000, 99_999_999)}`;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, 'Cliente Menú', $2) RETURNING id`, [me.org, me.uid])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [me.org, contact, `+${phone}`]);
    const conv = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now() - interval '2 minutes', 0, $5) RETURNING id`, [me.org, contact, channel.id, me.uid, phone])).rows[0].id as string;
    const add = (dir: 'in' | 'out', body: string, at: string) =>
      db.query(
        `INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, meta, status, sent_at, created_by, dispatched_at, delivered_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'text', $7, $8::jsonb, $9, now() - $10::interval, $11, CASE WHEN $5 = 'out' THEN now() - $10::interval END, CASE WHEN $5 = 'out' THEN now() - $10::interval END)`,
        [me.org, conv, channel.id, `wamid.MENU.${randomInt(1_000_000, 9_999_999)}`, dir, dir === 'in' ? 'contact' : 'human', body, JSON.stringify({ wa_id: phone }), dir === 'in' ? 'received' : 'delivered', at, dir === 'out' ? me.uid : null],
      );
    await add('in', '¿Atienden mañana?', '10 minutes');
    await add('out', 'Sí, de 9 a 18', '6 minutes');
    const dest = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, 'Cliente Destino', $2) RETURNING id`, [me.org, me.uid])).rows[0].id as string;
    const destPhone = `5939${randomInt(10_000_000, 99_999_999)}`;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [me.org, dest, `+${destPhone}`]);
    const other = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now() - interval '1 hour', now() - interval '1 hour', 0, $5) RETURNING id`, [me.org, dest, channel.id, me.uid, destPhone])).rows[0].id as string;
    return { convId: conv, destId: other };
  });
  return { email, convId, destId };
}

const chatOf = (page: Page) => page.getByRole('region', { name: 'Conversación con Cliente Menú' });
const menuOf = (page: Page) => page.getByRole('menu', { name: 'Opciones del mensaje' });
const bubbleOf = (page: Page, text: string) => chatOf(page).getByRole('log', { name: 'Mensajes' }).getByText(text).locator('xpath=ancestor::div[contains(@class,"rounded-lg")][1]');

/** El menú entero cabe en la ventana. */
async function insideViewport(page: Page): Promise<boolean> {
  return page.getByRole('dialog', { name: 'Opciones del mensaje' }).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
  });
}

for (const [width, height] of [[1280, 800], [1440, 900]] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`escritorio ${width} × ${height}, ${scheme === 'light' ? 'claro' : 'oscuro'}`, () => {
      test.use({ viewport: { width, height }, colorScheme: scheme });

      test('la flechita y el clic derecho abren el menú translúcido, legible y dentro de la pantalla; Info, Copiar, Responder, Reaccionar y Reenviar funcionan', async ({ page, request, context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        const { email, convId, destId } = await fixture(request);
        await uiLogin(page, email);
        await page.goto(`/inbox/${convId}`);
        const chat = chatOf(page);
        const incoming = bubbleOf(page, '¿Atienden mañana?');
        await expect(incoming).toBeVisible();

        // La flechita aparece al pasar el cursor y no cambia el tamaño de la burbuja
        const before = (await incoming.boundingBox())!;
        await incoming.hover();
        const chevron = incoming.getByRole('button', { name: 'Opciones del mensaje' });
        await expect(chevron).toHaveCSS('opacity', '1');
        expect((await incoming.boundingBox())!.width).toBe(before.width);
        await chevron.click();
        await expect(menuOf(page).getByRole('menuitem')).toHaveText(['Info. del mensaje', 'Responder', 'Copiar', 'Reaccionar', 'Reenviar']);
        expect(await insideViewport(page)).toBe(true);
        expect(await menuOf(page).evaluate((el) => getComputedStyle(el).backdropFilter)).toContain('blur');
        await page.waitForTimeout(200); // la entrada del panel
        const audit = await page.evaluate(auditContrast);
        expect(audit.low.filter((x) => x.classes.includes('glass') || ['Info. del mensaje', 'Responder', 'Copiar', 'Reaccionar', 'Reenviar'].includes(x.text))).toEqual([]);

        // Copiar
        await menuOf(page).getByRole('menuitem', { name: 'Copiar' }).click();
        await expect(chat.getByText('Mensaje copiado')).toBeVisible();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('¿Atienden mañana?');

        // Info, por clic derecho sobre lo nuestro
        await bubbleOf(page, 'Sí, de 9 a 18').click({ button: 'right' });
        await expect(menuOf(page).getByRole('menuitem')).toHaveText(['Info. del mensaje', 'Responder', 'Copiar', 'Reenviar']);
        expect(await insideViewport(page)).toBe(true);
        await menuOf(page).getByRole('menuitem', { name: 'Info. del mensaje' }).click();
        const info = page.getByRole('dialog', { name: 'Info. del mensaje' });
        await expect(info).toContainText('Entregado');
        await expect(info).toContainText('Salió');
        await info.getByRole('button', { name: 'Cerrar' }).click();

        // Reaccionar (sale por el proveedor de mentira)
        await incoming.click({ button: 'right' });
        await page.getByRole('group', { name: 'Reacciones rápidas' }).getByRole('button', { name: 'Reaccionar con 👍' }).click();
        await expect(chat.getByRole('img', { name: 'Tu reacción: 👍' })).toBeVisible();

        // Responder, con el teclado
        await incoming.hover();
        await incoming.getByRole('button', { name: 'Opciones del mensaje' }).press('Enter');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect(chat.getByRole('group', { name: 'Respondiendo a un mensaje' })).toContainText('¿Atienden mañana?');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        // Reenviar lo nuestro a otra conversación: buscar, confirmar y verlo allá marcado «Reenviado»
        await bubbleOf(page, 'Sí, de 9 a 18').click({ button: 'right' });
        await menuOf(page).getByRole('menuitem', { name: 'Reenviar' }).click();
        const forward = page.getByRole('dialog', { name: 'Reenviar mensaje' });
        await forward.getByRole('searchbox', { name: 'Buscar la conversación de destino' }).fill('Destino');
        await forward.getByRole('button', { name: /Cliente Destino/ }).click();
        await expect(forward).toContainText('Vas a reenviar a Cliente Destino');
        const check = await page.evaluate(auditContrast);
        expect(check.low.filter((x) => x.text.includes('Vas a reenviar') || x.text.includes('El cliente lo recibe'))).toEqual([]);
        await forward.getByRole('button', { name: 'Reenviar', exact: true }).click();
        await expect(chat.getByText('Mensaje reenviado a Cliente Destino')).toBeVisible();
        await expect(forward).toHaveCount(0);
        await page.goto(`/inbox/${destId}`);
        const there = page.getByRole('region', { name: 'Conversación con Cliente Destino' }).getByRole('log', { name: 'Mensajes' });
        await expect(there.getByText('Sí, de 9 a 18')).toBeVisible();
        await expect(there.getByText('Reenviado')).toBeVisible();
      });
    });
  }
}

for (const width of [360, 390, 412]) {
  test.describe(`móvil ${width} px con pantalla táctil`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });

    test('mantener pulsado abre el menú dentro de la pantalla con botones de 44 px; «atrás» lo cierra sin salir del chat; el arrastre para responder sigue', async ({ page, request }) => {
      const { email, convId } = await fixture(request);
      await uiLogin(page, email);
      await page.goto(`/inbox/${convId}`);
      const chat = chatOf(page);
      const text = chat.getByRole('log', { name: 'Mensajes' }).getByText('¿Atienden mañana?');
      await expect(text).toBeVisible();
      await page.waitForTimeout(250); // la entrada de la pantalla del chat
      const b = (await text.boundingBox())!;
      const x = Math.round(b.x + 20);
      const y = Math.round(b.y + b.height / 2);
      const cdp = await page.context().newCDPSession(page);
      const hold = async (): Promise<void> => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.waitForTimeout(750);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };

      await hold();
      await expect(menuOf(page)).toBeVisible();
      await page.waitForTimeout(200);
      expect(await insideViewport(page)).toBe(true);
      const dialog = page.getByRole('dialog', { name: 'Opciones del mensaje' });
      for (const button of await dialog.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
      for (const item of await menuOf(page).getByRole('menuitem').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);

      // «Atrás» del teléfono: cierra el menú y la conversación sigue
      await page.goBack();
      await expect(menuOf(page)).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/inbox/${convId}$`));
      await expect(text).toBeVisible();

      // Tocar fuera también lo cierra y no deja una entrada de más en el historial
      await hold();
      await expect(menuOf(page)).toBeVisible();
      await page.touchscreen.tap(5, 5);
      await expect(menuOf(page)).toHaveCount(0);

      // Reenviar con el dedo: la ventana cabe en el teléfono, se queda abierta (el historial del menú no la cierra) y envía
      await hold();
      await menuOf(page).getByRole('menuitem', { name: 'Reenviar' }).tap();
      const forward = page.getByRole('dialog', { name: 'Reenviar mensaje' });
      const target = forward.getByRole('button', { name: /Cliente Destino/ });
      await expect(target).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/inbox/${convId}$`));
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
      const box = (await forward.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await target.tap();
      await forward.getByRole('button', { name: 'Reenviar', exact: true }).tap();
      await expect(chat.getByText('Mensaje reenviado a Cliente Destino')).toBeVisible();

      // El arrastre para responder sigue funcionando
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let i = 1; i <= 8; i += 1) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (110 * i) / 8, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(chat.getByRole('group', { name: 'Respondiendo a un mensaje' })).toContainText('¿Atienden mañana?');
      await expect(menuOf(page)).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  });
}
