// E2E de ADR-104 (formularios que agendan) contra la API y la web COMPILADAS: se arma el filtro y la agenda en el editor, el cliente contesta, elige día y hora en el enlace público y la cita aparece en
// Envíos y en la Agenda; quien no califica no ve el calendario; con el calendario primero la hora elegida se guarda al enviar. El enlace de Meet se prueba en la API (aquí no hay Google conectado).
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const preview = (page: Page) => page.frameLocator('iframe[title="Vista previa del formulario"]');

/** Un tipo de cita por videollamada y una agenda que atiende todos los días. */
async function seed(request: APIRequestContext, email: string): Promise<Record<string, string>> {
  const headers = { authorization: `Bearer ${await apiLogin(request, email)}`, 'content-type': 'application/json' };
  const { apiBase } = state();
  const days = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['09:00', '17:00']]]));
  const agenda = await request.post(`${apiBase}/v1/agendas`, { headers, data: { name: 'Asesoría', capacity: 1, buffer_minutes: 0, days, inherit_queue_id: null } });
  expect(agenda.status(), await agenda.text()).toBe(201);
  const type = await request.post(`${apiBase}/v1/appointment-types`, { headers, data: { name: 'Diagnóstico', modality: 'video', duration_minutes: 30 } });
  expect(type.status(), await type.text()).toBe(201);
  return headers;
}
async function openEditor(page: Page, email: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto('/forms');
  await page.getByRole('button', { name: 'Nuevo formulario' }).click();
  await page.getByRole('dialog').getByLabel(/Nombre/).fill('Agendar diagnóstico');
  await page.getByRole('button', { name: 'Crear formulario' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Agendar diagnóstico' })).toBeVisible();
}
async function configure(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Agenda' }).click();
  await page.getByLabel('Que la persona agende su cita aquí mismo').check();
  await page.getByLabel('Tipo de cita').selectOption({ label: 'Diagnóstico' });
  await page.getByLabel('Horarios de').selectOption({ label: 'Asesoría' });
  await page.getByRole('button', { name: 'Elegir en Campos' }).click();
  await page.getByRole('region', { name: 'Agregar un campo' }).getByRole('button', { name: 'Selección' }).click();
  await page.getByLabel('Etiqueta', { exact: true }).fill('¿Cuánto inviertes en anuncios?');
  await page.getByLabel('Tipo', { exact: true }).selectOption('radio');
  await page.getByLabel('Opciones').fill('Todavía nada\nMás de $500 al mes');
  await page.getByRole('group', { name: 'Respuestas que no califican' }).getByLabel('Todavía nada').check();
}
async function publish(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Publicar', exact: true }).click();
  await expect(page.getByText('Formulario publicado. Ya puedes compartir su enlace.')).toBeVisible();
  return page.getByRole('textbox', { name: 'Enlace público del formulario' }).inputValue();
}
async function answer(page: Page, name: string, phone: string, option: string): Promise<void> {
  await page.getByLabel(/Nombre/).fill(name);
  await page.getByRole('textbox', { name: /WhatsApp/ }).fill(phone);
  await page.getByRole('radio', { name: option }).check();
  await page.locator('input[name=consent]').check();
  await page.getByRole('button', { name: 'Enviar' }).click();
}
/** Elige un día con horas (el primero, o uno entero) y devuelve la hora elegida. A hoy pueden faltarle las horas que ya pasaron o que están muy cerca: quien compara la lista completa pide `fullDay`. */
async function choose(page: Page, fullDay = false): Promise<string> {
  const calendar = page.getByRole('region', { name: 'Elige el día y la hora' });
  const days = calendar.locator('button.day:not([disabled])');
  await expect(days.first()).toBeVisible();
  if (fullDay && (await days.count()) > 1) await days.nth(1).click();
  else {
    if (fullDay) await calendar.getByRole('button', { name: 'Mes siguiente' }).click(); // hoy es el último día del mes
    await days.first().click();
  }
  const hour = calendar.locator('button.hour').first();
  const text = await hour.innerText();
  await hour.click();
  return text;
}
const noOverflow = async (page: Page, width: number): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
};

test('de la landing a la agenda: filtra, elige la hora y la cita aparece en Envíos y en la Agenda', async ({ page, request, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const email = await createAccount(request, uniqueEmail('adr104'));
  await seed(request, email);
  await openEditor(page, email);
  await configure(page);
  await page.getByRole('tab', { name: 'Agenda' }).click();
  await expect(page.getByRole('list', { name: 'Respuestas que no califican' })).toContainText('Todavía nada');
  await expect(preview(page).getByRole('region', { name: 'Elige el día y la hora' })).toBeVisible(); // la vista previa enseña el calendario
  await page.screenshot({ path: 'test-results/adr104-editor-1440.png' });
  const link = await publish(page);

  // Quien no califica no ve el calendario
  const visitor = await context.newPage();
  await visitor.setViewportSize({ width: 390, height: 844 });
  await visitor.goto(link);
  await expect(visitor.getByText('Paso 1 de 2')).toBeVisible();
  await answer(visitor, 'Pedro Curioso', '0984217731', 'Todavía nada');
  await expect(visitor.getByRole('status')).toBeVisible();
  await expect(visitor.getByRole('region', { name: 'Elige el día y la hora' })).toHaveCount(0);

  // Quien califica elige día y hora
  await visitor.goto(link);
  await answer(visitor, 'Lucía Paredes', '0984217730', 'Más de $500 al mes');
  const hour = await choose(visitor);
  await noOverflow(visitor, 390);
  await visitor.screenshot({ path: 'test-results/adr104-calendario-390.png', fullPage: true });
  await visitor.getByRole('button', { name: 'Agendar' }).click();
  await expect(visitor.getByText('Tu cita quedó agendada')).toBeVisible({ timeout: 20_000 });
  await expect(visitor.locator('.when')).toContainText(hour);
  await visitor.screenshot({ path: 'test-results/adr104-listo-390.png' });

  // Otro cliente ya no ve esa hora
  await visitor.goto(link);
  await answer(visitor, 'Marta Ruiz', '0984217732', 'Más de $500 al mes');
  const calendar = visitor.getByRole('region', { name: 'Elige el día y la hora' });
  await calendar.locator('button.day:not([disabled])').first().click();
  await expect(calendar.locator('button.hour').first()).not.toHaveText(hour);
  await visitor.close();

  await page.reload();
  await page.getByRole('button', { name: /^Envíos/ }).click();
  const list = page.getByRole('list', { name: 'Envíos recibidos' });
  await expect(list.getByRole('listitem').filter({ hasText: 'Lucía Paredes' })).toContainText('Agendó');
  await expect(list.getByRole('listitem').filter({ hasText: 'Pedro Curioso' })).toContainText('No calificó');
  await page.screenshot({ path: 'test-results/adr104-envios-1440.png' });
  const apiHeaders = { authorization: `Bearer ${await apiLogin(request, email)}` };
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 40 * 86_400_000).toISOString();
  const agenda = await request.get(`${state().apiBase}/v1/appointments?from=${from}&to=${to}`, { headers: apiHeaders });
  const items = ((await agenda.json()) as { items: Array<{ contact: { name: string }; origin: { created_via: string } }> }).items;
  expect(items.map((a) => [a.contact.name, a.origin.created_via])).toEqual([['Lucía Paredes', 'form']]);
});

for (const { width, dark } of [{ width: 1024, dark: true }, { width: 360, dark: false }]) {
  test(`calendario primero, a ${width} px: la hora se elige antes, se puede cambiar y se guarda al enviar; el editor cabe y se lee`, async ({ page, request, context }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    const email = await createAccount(request, uniqueEmail(`adr104-${width}`));
    await seed(request, email);
    await openEditor(page, email);
    await configure(page);
    await noOverflow(page, width);
    await page.getByRole('tab', { name: 'Agenda' }).click();
    await page.getByRole('radio', { name: /Primero el calendario/ }).click();
    await noOverflow(page, width);
    expect((await page.evaluate(auditContrast)).low).toEqual([]);
    await page.screenshot({ path: `test-results/adr104-editor-${width}.png`, fullPage: true });
    const link = await publish(page);

    const visitor = await context.newPage();
    await visitor.setViewportSize({ width, height: 800 });
    await visitor.goto(link);
    await choose(visitor);
    await noOverflow(visitor, width);
    await visitor.getByRole('button', { name: 'Continuar' }).click();
    await visitor.getByRole('button', { name: 'Cambiar' }).click();
    const hour = await choose(visitor);
    await visitor.getByRole('button', { name: 'Continuar' }).click();
    await expect(visitor.locator('.pick')).toContainText(hour);
    await visitor.screenshot({ path: `test-results/adr104-preguntas-${width}.png`, fullPage: true });
    await answer(visitor, 'Lucía Paredes', '0984217730', 'Más de $500 al mes');
    await expect(visitor.getByText('Tu cita quedó agendada')).toBeVisible({ timeout: 20_000 });
    await expect(visitor.locator('.when')).toContainText(hour);
  });
}

for (const width of [1280, 390]) {
  test(`encabezado y horario propio, a ${width} px: el visitante lee el detalle y solo ve las horas elegidas`, async ({ page, request, context }) => {
    await page.setViewportSize({ width, height: 900 });
    const email = await createAccount(request, uniqueEmail(`adr104-enc-${width}`));
    await seed(request, email);
    await openEditor(page, email);
    await configure(page);
    await page.getByLabel('Título').fill('Agenda de auditoría de marketing');
    await page.getByLabel('Texto', { exact: true }).fill('**Descubre por qué tus anuncios no convierten**\n\n- Revisamos tus campañas de Meta Ads\n- Detectamos dónde se pierden tus clientes\n- Te llevas un plan de acción\n\nMira ejemplos en https://ejemplo.test/casos');
    if (width >= 1024) await expect(preview(page).getByRole('heading', { name: 'Agenda de auditoría de marketing' })).toBeVisible();
    await noOverflow(page, width);
    await page.screenshot({ path: `test-results/adr104-encabezado-editor-${width}.png`, fullPage: true });
    await page.getByRole('tab', { name: 'Agenda' }).click();
    await page.getByRole('radio', { name: /Primero el calendario/ }).click();
    await page.getByRole('radio', { name: /Solo los horarios que yo elija/ }).click();
    for (const day of ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo']) {
      const open = page.getByLabel(`${day} abierto`);
      if (!(await open.isChecked())) await open.check();
      await page.getByLabel(`${day} tramo 1 desde`).fill('19:00');
      await page.getByLabel(`${day} tramo 1 hasta`).fill('20:30');
    }
    if (width >= 1024) {
      await preview(page).locator('button.day:not([disabled])').first().click();
      await expect(preview(page).locator('button.hour')).toHaveText([/^7:00/, /^7:30/, /^8:00/]);
    }
    await noOverflow(page, width);
    expect((await page.evaluate(auditContrast)).low).toEqual([]);
    await page.screenshot({ path: `test-results/adr104-horarios-editor-${width}.png`, fullPage: true });
    const link = await publish(page);

    const visitor = await context.newPage();
    await visitor.setViewportSize({ width, height: 900 });
    await visitor.goto(link);
    await expect(visitor.getByRole('heading', { name: 'Agenda de auditoría de marketing' })).toBeVisible();
    await expect(visitor.getByText('30 minutos', { exact: true })).toBeVisible();
    await choose(visitor, true);
    // La agenda atiende de 9 a 17: aquí solo salen las del formulario
    await expect(visitor.locator('button.hour')).toHaveText([/^7:00/, /^7:30/, /^8:00/]);
    await noOverflow(visitor, width);
    expect((await visitor.evaluate(auditContrast)).low).toEqual([]);
    await visitor.screenshot({ path: `test-results/adr104-encabezado-calendario-${width}.png`, fullPage: true });
    await visitor.getByRole('button', { name: 'Continuar' }).click();
    await expect(visitor.locator('.about .pick')).toContainText('7:00');
    await visitor.screenshot({ path: `test-results/adr104-encabezado-preguntas-${width}.png`, fullPage: true });
    await answer(visitor, 'Lucía Paredes', '0984217730', 'Más de $500 al mes');
    await expect(visitor.getByText('Tu cita quedó agendada')).toBeVisible({ timeout: 20_000 });
    await expect(visitor.getByRole('heading', { name: 'Agenda de auditoría de marketing' })).toBeVisible();
    await visitor.screenshot({ path: `test-results/adr104-encabezado-listo-${width}.png`, fullPage: true });
  });
}
