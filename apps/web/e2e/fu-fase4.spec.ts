// E2E de ADR-87 · Fase 4, contra la API y la web COMPILADAS: automatizaciones con disparadores y condiciones del seguimiento de la IA y la espera que se detiene si el cliente responde.
//  · Escritorio (1440) y teléfono (390 y 360), claro y oscuro: el editor arma la regla, la guarda con la forma exacta, sin desborde y con contraste AA.
//  · Punta a punta (una vez): una regla activa se ejecuta cuando el seguimiento empieza y cuando sale el paso 1, y se ve en el historial.
//  · A↔B: otra empresa no ve la regla (404 uniforme).
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uniqueEmail } from './support';
import { fixture, json, uiLogin, withDb } from './fu-support';

test.use({ viewport: { width: 1440, height: 900 } });

async function noOverflow(page: Page, label: string): Promise<void> {
  const outside = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll('main *, [role="region"] *, [role="complementary"] *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && getComputedStyle(e).position !== 'fixed' && b.right > w + 0.5; }).length;
  });
  expect(outside, label).toBe(0);
}

interface Rule { id: string; name: string; status: string; trigger: { type: string; filter: Record<string, unknown> }; conditions: Array<Record<string, unknown>>; actions: Array<Record<string, unknown>> }

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, width, height] of [['escritorio', 1440, 900], ['teléfono', 390, 800], ['teléfono angosto', 360, 740]] as const) {
    test(`editor con el seguimiento de la IA (${scheme}, ${name}): arma y guarda la regla`, async ({ page, request }) => {
      test.setTimeout(120_000);
      const f = await fixture(request, `fu4${scheme}${width}`);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height });
      await uiLogin(page, f.email);
      await page.goto('/automations/new');
      await page.getByLabel(/^Nombre/).fill('Seguimiento sin respuesta');
      await page.getByRole('combobox', { name: 'Cuando ocurre' }).selectOption({ label: 'El seguimiento de la IA envía un paso' });
      await page.getByLabel('Paso (opcional)').selectOption({ label: 'Solo el paso 1' });
      await page.getByRole('button', { name: 'Agregar condición' }).click();
      await page.getByLabel('Condición 1: campo').selectOption({ label: 'El cliente nunca ha respondido' });
      await page.getByRole('button', { name: 'Agregar condición' }).click();
      await page.getByLabel('Condición 2: campo').selectOption({ label: 'Pasos enviados del seguimiento' });
      await page.getByLabel('Condición 2: número de pasos').fill('1');
      await page.getByRole('button', { name: 'Agregar acción' }).click();
      await page.getByLabel('Acción 1: qué hacer').selectOption({ label: 'Esperar' });
      await page.getByLabel('Acción 1: cuánto esperar').fill('3');
      await page.getByLabel('Acción 1: unidad de la espera').selectOption({ label: 'días' });
      await page.getByRole('checkbox', { name: 'Acción 1: detenerse si el cliente responde' }).check();
      await page.getByRole('button', { name: 'Agregar acción' }).click();
      await page.getByLabel('Acción 2: qué hacer').selectOption({ label: 'Crear una tarea' });
      await page.getByLabel('Acción 2: título de la tarea').fill('Llamar a {{primer_nombre}}');
      await noOverflow(page, `${name} · editor`);
      const audit = await page.evaluate(auditContrast);
      expect(audit.low, `${scheme} ${name} · editor`).toEqual([]);
      await page.getByRole('button', { name: 'Guardar como borrador' }).click();
      const mine = async (): Promise<Rule[]> => ((await (await request.get(`${state().apiBase}/v1/automations`, { headers: json(f.token) })).json()) as { items: Rule[] }).items.filter((r) => r.name === 'Seguimiento sin respuesta');
      await expect.poll(async () => (await mine()).length, { timeout: 20_000 }).toBe(1);
      const rule = (await mine())[0]!;
      expect(rule.trigger).toEqual({ type: 'follow_up_step_sent', filter: { step: 1 } });
      expect(rule.conditions).toEqual([{ field: 'client_never_replied', op: 'eq', value: 'yes' }, { field: 'follow_up_step', op: 'gte', value: '1' }]);
      expect(rule.actions[0]).toEqual({ type: 'wait', amount: 3, unit: 'days', cancel_if_client_replies: true });
      expect(rule.actions[1]).toMatchObject({ type: 'create_task' });
      // la regla guardada se vuelve a abrir tal como quedó
      await page.goto(`/automations/${rule.id}`);
      await expect(page.getByLabel('Paso (opcional)')).toHaveValue('1');
      await expect(page.getByRole('checkbox', { name: 'Acción 1: detenerse si el cliente responde' })).toBeChecked();
      await noOverflow(page, `${name} · regla guardada`);
    });
  }
}

test('punta a punta: la regla se ejecuta al empezar el seguimiento y al salir el paso 1, y se ve en el historial; otra empresa no la ve', async ({ page, request }) => {
  test.setTimeout(180_000);
  const f = await fixture(request, 'fu4e2e');
  const api = state().apiBase;
  const me = await withDb(async (db) => (await db.query(`SELECT id FROM users WHERE email = $1`, [f.email])).rows[0].id as string); // el contacto de la prueba no tiene responsable: la tarea va a quien administra
  const mk = async (name: string, type: string, filter: Record<string, unknown>, title: string): Promise<string> => {
    const r = await request.post(`${api}/v1/automations`, { headers: json(f.token), data: { name, trigger: { type, filter }, conditions: [], actions: [{ type: 'create_task', title, assignee: me }] } });
    expect(r.status(), await r.text()).toBe(201);
    const id = ((await r.json()) as { id: string }).id;
    expect((await request.post(`${api}/v1/automations/${id}/activate`, { headers: json(f.token) })).status()).toBe(200);
    return id;
  };
  const started = await mk('Empezó', 'follow_up_activated', {}, 'Empezó el seguimiento');
  await mk('Paso 1', 'follow_up_step_sent', { step: 1 }, 'Salió el paso 1');
  const act = await request.post(`${api}/v1/conversations/${f.conversation}/follow-up`, { headers: json(f.token) });
  expect(act.status(), await act.text()).toBe(201);
  const titles = (): Promise<string[]> => withDb(async (db) => (await db.query(`SELECT title FROM tasks ORDER BY title`)).rows.map((r) => r.title as string));
  await expect.poll(titles, { timeout: 30_000 }).toContain('Empezó el seguimiento');
  // adelanta el primer paso para no esperar una hora: el motor de seguimientos lo envía en su siguiente pasada
  await withDb((db) => db.query(`UPDATE agent_follow_up_runs SET due_at = now() - interval '1 minute' WHERE status = 'pending'`));
  await expect.poll(titles, { timeout: 90_000 }).toContain('Salió el paso 1');
  // el historial de la regla lo muestra
  await uiLogin(page, f.email);
  await page.goto(`/automations/${started}`);
  await page.getByRole('tab', { name: 'Historial' }).click();
  await expect(page.getByText('Hecha').first()).toBeVisible();
  // otra empresa no ve la regla
  const other = await createAccount(request, uniqueEmail('fu4b'));
  const otherToken = await apiLogin(request, other);
  expect((await request.get(`${api}/v1/automations/${started}`, { headers: json(otherToken) })).status()).toBe(404);
  const list = (await (await request.get(`${api}/v1/automations`, { headers: json(otherToken) })).json()) as { items: Array<{ id: string }> };
  expect(list.items.map((r) => r.id)).not.toContain(started);
});
