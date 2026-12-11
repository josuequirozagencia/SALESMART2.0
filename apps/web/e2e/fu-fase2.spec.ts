// E2E de ADR-87 · Fase 2, contra la API y la web COMPILADAS: la barra de «Seguimiento con IA» sobre el redactor y su tarjeta en el panel del contacto.
//  · Escritorio y teléfono, claro y oscuro: ofrece activar con el silencio, muestra los pasos y su hora, activa, pausa, reanuda y cancela; sin desborde horizontal y con contraste AA.
//  · A↔B: la persona de otra empresa no ve ni toca el seguimiento (404 uniforme).
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { adminToken, apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

test.use({ viewport: { width: 1440, height: 900 } });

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

async function enableProviders(request: APIRequestContext): Promise<void> {
  const { apiBase } = state();
  const root = json(await adminToken(request));
  const set = async (service: string, provider: string, values: Record<string, string>): Promise<void> => {
    const c = await request.put(`${apiBase}/v1/platform/providers/${service}/${provider}/credentials`, { headers: root, data: { values } });
    expect(c.status(), await c.text()).toBe(200);
    expect((await request.put(`${apiBase}/v1/platform/providers/${service}/active`, { headers: root, data: { provider } })).status()).toBe(200);
  };
  await set('text_ai', 'openai', { api_key: 'sk-e2e-de-mentira-0123456789' });
  await set('whatsapp_official', 'meta_cloud', { app_id: '1234567890', app_secret: 'app-secret-e2e-fu2-0123456789abcdef', verify_token: 'verify-e2e-fu2-0123456789' });
}

interface Fixture { email: string; token: string; agent: string; channel: string; conversation: string }

/** Una empresa con una conexión de WhatsApp oficial, un agente activo con dos pasos de seguimiento y una conversación suya con el último mensaje nuestro (sin respuesta desde hace 3 h). */
async function fixture(request: APIRequestContext, tag: string): Promise<Fixture> {
  const { apiBase } = state();
  await enableProviders(request);
  const email = await createAccount(request, uniqueEmail(tag));
  const token = await apiLogin(request, email);
  const ok = async <X,>(r: Awaited<ReturnType<APIRequestContext['get']>>, status = 200): Promise<X> => {
    expect(r.status(), await r.text()).toBe(status);
    return (await r.json()) as X;
  };
  const channel = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/channels`, { headers: json(token), data: { name: 'Línea seguimiento', waba_id: '1234567890123', phone_number_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`, access_token: 'fake-valid-token' } }), 201)).id;
  const agent = (await ok<{ id: string }>(await request.post(`${apiBase}/v1/agents`, { headers: json(token), data: { name: 'Vendedora' } }), 201)).id;
  await ok(await request.patch(`${apiBase}/v1/agents/${agent}`, { headers: json(token), data: { personality: 'Atiende con amabilidad.', active: true } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/channels`, { headers: json(token), data: { channel_ids: [channel] } }));
  await ok(await request.put(`${apiBase}/v1/agents/${agent}/follow-ups`, { headers: json(token), data: { enabled: true, auto_start: false, steps: [{ delay_minutes: 60, mode: 'ai' }, { delay_minutes: 1440, mode: 'fixed_text', fixed_text: 'Hola {{primer_nombre}}, ¿sigues interesado?' }] } }));
  const conversation = await withDb(async (db) => {
    const org = (await db.query(`SELECT organization_id AS org FROM channel_accounts WHERE id = $1`, [channel])).rows[0].org as string;
    const user = (await db.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0].id as string;
    const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name) VALUES (gen_random_uuid(), $1, 'Cliente Seguimiento') RETURNING id`, [org])).rows[0].id as string;
    await db.query(`INSERT INTO contact_phones(id, organization_id, contact_id, e164, is_primary) VALUES (gen_random_uuid(), $1, $2, '+593984218700', true)`, [org, contact]);
    const id = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, last_message_at, last_inbound_at, unread_count, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now() - interval '5 hours', now() - interval '3 hours', now() - interval '5 hours', 0, '593984218700') RETURNING id`, [org, contact, channel, user])).rows[0].id as string;
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.FU2IN', 'in', 'contact', 'text', 'Hola, me interesa', 'received', now() - interval '5 hours')`, [org, id, channel]);
    await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, external_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'wamid.FU2OUT', 'out', 'human', 'text', '¿Te agendo una cita?', 'sent', now() - interval '3 hours')`, [org, id, channel]);
    return id;
  });
  return { email, token, agent, channel, conversation };
}

async function uiLogin(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
}

/** Nada de la pantalla del chat se sale por la derecha (`overflow: hidden` esconde el desborde: se mide cada elemento). */
async function noOverflow(page: Page, label: string): Promise<void> {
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
