// E2E de ADR-80 en un navegador real contra la API y la web COMPILADAS: la empresa configura su propia app de Meta, copia la dirección y el token, y «Meta» (simulado aquí con la misma firma) verifica y envía un mensaje.
import { createHmac } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const SECRET = 'fake-app-secret-ok-e2e-adr80';
const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

test('la empresa configura su app de Meta, y los avisos firmados por esa app llegan a su Inbox; otra empresa no ve nada', async ({ page, request }) => {
  const { apiBase } = state();
  const email = await createAccount(request, uniqueEmail('adr80'));
  const other = await createAccount(request, uniqueEmail('adr80-b'));
  const adm = auth(await apiLogin(request, email));
  const phoneId = `1090${Date.now().toString().slice(-9)}`;
  const connected = await request.post(`${apiBase}/v1/channels`, { headers: adm, data: { name: 'Línea propia', waba_id: '1234567890123', phone_number_id: phoneId, access_token: 'fake-valid-token' } });
  expect(connected.status(), await connected.text()).toBe(201);

  await uiLogin(page, email);
  await page.goto('/settings/connections');
  await page.getByRole('button', { name: 'App de Meta', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'App de Meta de tu empresa' });
  await dlg.getByLabel(/^App ID/).fill('1860900395067844');
  await dlg.getByLabel(/^App Secret/).fill(SECRET);
  await dlg.getByRole('button', { name: 'Guardar app' }).click();
  await expect(dlg.getByText('App guardada. Meta aceptó el App ID y el App Secret.')).toBeVisible();
  await expect(dlg.getByText('Meta aún no la verifica')).toBeVisible();
  await expect(dlg.getByLabel('Ruta para la cuenta 1234567890123', { exact: true })).toHaveValue('1234567890123/subscribed_apps');
  expect(await page.content()).not.toContain(SECRET);

  const url = await dlg.getByLabel('URL de devolución de llamada', { exact: true }).inputValue();
  const token = await dlg.getByLabel('Token de verificación', { exact: true }).inputValue();
  expect(url).toMatch(new RegExp(`^${apiBase}/v1/channels/meta/webhook/[0-9a-f-]{36}$`));

  // «Meta» verifica la dirección y manda un mensaje firmado con el secreto de ESA app
  const verify = await request.get(`${url}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=424242`);
  expect(verify.status()).toBe(200);
  expect(await verify.text()).toBe('424242');
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1234567890123', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550006789', phone_number_id: phoneId }, contacts: [{ profile: { name: 'Cliente ADR80' }, wa_id: '593984217731' }], messages: [{ from: '593984217731', id: `wamid.${phoneId}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Hola desde mi propia app' } }] } }] }] });
  const sent = await request.post(url, { headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` }, data: body });
  expect(sent.status(), await sent.text()).toBe(200);

  // El mensaje llega a su Inbox (la tarea de avisos corre cada pocos segundos)
  await expect
    .poll(async () => ((await (await request.get(`${apiBase}/v1/conversations?tab=pending`, { headers: adm })).json()) as { items: Array<{ contact: { name: string } }> }).items.map((c) => c.contact.name), { timeout: 30_000 })
    .toContain('Cliente ADR80');

  await page.reload();
  await expect(page.getByText('Con la app de Meta de tu empresa.')).toBeVisible();
  await page.getByRole('button', { name: 'App de Meta', exact: true }).click();
  await expect(dlg.getByText(/Verificada por Meta el/)).toBeVisible();

  // En un teléfono angosto nada se sale de la pantalla
  await page.setViewportSize({ width: 360, height: 740 });
  for (const control of [dlg.getByLabel('URL de devolución de llamada', { exact: true }), dlg.getByRole('button', { name: 'Copiar Token de verificación' }), dlg.getByRole('button', { name: 'Guardar cambios' }), dlg.getByRole('button', { name: 'Cerrar' })]) {
    const box = await control.evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; });
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(360);
  }

  const theirs = await request.get(`${apiBase}/v1/channels/meta/app`, { headers: auth(await apiLogin(request, other)) });
  expect(((await theirs.json()) as { app: unknown }).app).toBeNull();
});
