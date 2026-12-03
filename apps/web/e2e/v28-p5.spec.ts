// E2E de V28 · PR 5 («Agendar a mano con disponibilidad») en un navegador real contra la API y la web COMPILADAS, a 1280 × 800 y a 360 × 800: el formulario muestra las horas libres sin la ya
// ocupada; agendar encima avisa «ocupada» con las horas más cercanas y, a quien administra, el botón para forzar; tomar una alternativa agenda; y nada se sale de la pantalla.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
/** Mañana en UTC, la zona de la empresa recién registrada de la prueba. */
const tomorrow = (): string => new Date(Date.now() + 24 * 3_600_000).toISOString().slice(0, 10);

async function enableQr(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/evolution/credentials`, { headers: root, data: { values: { base_url: 'https://evolution.ejemplo.com', api_key: 'fake-qr-key' } } })).status()).toBe(200);
  expect((await request.put(`${apiBase}/v1/platform/providers/whatsapp_qr/active`, { headers: root, data: { provider: 'evolution' } })).status()).toBe(200);
}

/** Una empresa con un chip QR y dos conversaciones de su administradora: la primera ya tiene una cita mañana a las 10:00; en la segunda se agenda. */
async function fixture(request: APIRequestContext): Promise<{ email: string; free: string }> {
  const { apiBase, adminDbUrl } = state();
  await enableQr(request);
  const email = await createAccount(request, uniqueEmail('v28p5'));
  const adm = json(await apiLogin(request, email));
  const q = await request.post(`${apiBase}/v1/qr-channels`, { headers: adm, data: { name: 'Chip agenda' } });
  expect(q.status(), await q.text()).toBe(201);
  const qr = (await q.json()) as { id: string };
  const db = new pg.Client({ connectionString: adminDbUrl });
  await db.connect();
  const ids: string[] = [];
  try {
    const me = (await db.query(`SELECT m.organization_id AS org, u.id AS uid FROM organization_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'client_admin'`, [email])).rows[0] as { org: string; uid: string };
    for (const [name, phone] of [['Cliente Con Cita', '593984285001'], ['Cliente Nuevo', '593984285002']] as const) {
      const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [me.org, name, me.uid])).rows[0].id as string;
      await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, $3, true)`, [me.org, contact, `+${phone}`]);
      ids.push((await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), now(), now(), 0, $5) RETURNING id`, [me.org, contact, qr.id, me.uid, phone])).rows[0].id as string);
    }
  } finally {
    await db.end();
  }
  const first = await request.post(`${apiBase}/v1/appointments`, { headers: { ...adm, 'idempotency-key': `e2e-${randomUUID()}` }, data: { conversation_id: ids[0], starts_at: `${tomorrow()}T10:00:00.000Z`, duration_minutes: 30, kind: 'Corte' } });
  expect(first.status(), await first.text()).toBe(201);
  return { email, free: ids[1]! };
}

async function openDialog(page: Page, conversation: string) {
  await page.goto(`/inbox/${conversation}`);
  // En móvil «Agendar» está en el panel del contacto (se abre desde el nombre); en escritorio, en la cabecera del chat
  if (page.viewportSize()!.width < 768) {
    await page.getByRole('button', { name: 'Ver los datos de Cliente Nuevo' }).click();
    await page.getByRole('dialog', { name: 'Datos del contacto' }).getByRole('button', { name: 'Agendar', exact: true }).click();
  } else {
    await page.getByRole('region', { name: 'Conversación con Cliente Nuevo' }).getByRole('button', { name: 'Agendar', exact: true }).first().click();
  }
  const d = page.getByRole('dialog', { name: 'Agendar cita' });
  await expect(d).toBeVisible();
  await d.getByLabel('Día', { exact: true }).fill(tomorrow());
  await d.getByLabel('Hora', { exact: true }).fill('10:00');
  return d;
}

for (const size of [{ width: 1280, height: 800 }, { width: 360, height: 800 }] as const) {
  test.describe(`${size.width} × ${size.height}`, () => {
    test.use({ viewport: size });

    test('horas libres, «ocupada» con alternativas y forzar para quien administra', async ({ page, request }) => {
      const { email, free } = await fixture(request);
      await login(page, email);
      await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
      const d = await openDialog(page, free);
      const hours = d.getByRole('region', { name: 'Horas libres' });
      await expect(hours.getByRole('button', { name: '10:30', exact: true })).toBeVisible();
      await expect(hours.getByRole('button', { name: '10:00', exact: true })).toHaveCount(0); // ocupada
      await expect(hours.getByRole('button', { name: '09:30', exact: true })).toBeVisible(); // pegada: no choca

      await d.getByRole('button', { name: 'Agendar', exact: true }).click();
      await expect(d.getByText('Quien atiende ya tiene otra cita a esa hora.')).toBeVisible();
      await expect(d.getByRole('button', { name: 'Agendar de todos modos' })).toBeVisible();
      for (const b of await d.getByRole('button').all()) {
        const box = await b.boundingBox();
        if (box) expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
      }
      await page.screenshot({ path: test.info().outputPath(`ocupada-${size.width}.png`) });

      await hours.getByRole('button', { name: '11:00', exact: true }).click();
      await expect(d.getByLabel('Hora', { exact: true })).toHaveValue('11:00');
      await expect(d.getByRole('button', { name: 'Agendar de todos modos' })).toHaveCount(0); // el aviso era de la hora anterior
      await d.getByRole('button', { name: 'Agendar', exact: true }).click();
      await expect(page.getByText(/Cita agendada para/)).toBeVisible();
    });
  });
}
