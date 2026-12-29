// E2E de ADR-98 (creador de formularios en dos paneles) contra la API y la web COMPILADAS (un solo origen y su política de contenido): los pasos a la izquierda, el teléfono a la derecha que
// cambia con el borrador sin guardar, publicar, abrir el enlace público, enviarlo y ver el lead con su asesor; en escritorio y teléfono, claro y oscuro, sin desborde y con contraste AA.
import { expect, test, type Page } from '@playwright/test';
import { auditContrast } from './contrast';
import { apiLogin, createAccount, state, uiLogin as login, uniqueEmail } from './support';

const json = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const phone = (page: Page) => page.frameLocator('iframe[title="Vista previa del formulario"]');

async function start(page: Page, email: string, name: string): Promise<void> {
  await login(page, email);
  await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
  await page.goto('/forms');
  await page.getByRole('button', { name: 'Nuevo formulario' }).click();
  await page.getByRole('dialog').getByLabel(/Nombre/).fill(name);
  await page.getByRole('button', { name: 'Crear formulario' }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

async function checkScreen(page: Page, width: number): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  for (const el of await page.locator('#step-panel :is(input, select, textarea, button, p, pre, li)').all()) {
    const box = await el.boundingBox();
    if (box) expect(box.x + box.width, await el.evaluate((n) => n.outerHTML.slice(0, 160))).toBeLessThanOrEqual(width + 1);
  }
  const { low } = await page.evaluate(auditContrast);
  expect(low).toEqual([]);
}

test('de cero a publicado: se arma, la vista previa cambia al instante, se comparte el enlace y el lead llega al asesor elegido', async ({ page, request, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const email = await createAccount(request, uniqueEmail('adr98'));
  await start(page, email, 'Curso de uñas');

  // Vista previa en vivo, sin guardar
  await expect(phone(page).getByRole('button', { name: 'Enviar' })).toBeVisible();
  await page.getByRole('region', { name: 'Agregar un campo' }).getByRole('button', { name: 'Selección' }).click();
  await page.getByLabel('Etiqueta', { exact: true }).fill('¿Qué horario prefieres?');
  await page.getByLabel('Tipo', { exact: true }).selectOption('radio');
  await page.getByLabel('Opciones').fill('Mañana\nTarde');
  await page.getByLabel('Obligatorio').check();
  await expect(phone(page).getByRole('radio', { name: 'Tarde' })).toBeVisible();

  // Arrastrar de verdad: la pregunta sube al primer lugar
  await page.getByRole('button', { name: 'Editar «¿Qué horario prefieres?»' }).click(); // se cierra
  const handle = (await page.getByRole('button', { name: /^Mover «¿Qué horario/ }).boundingBox())!;
  const first = (await page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Editar «Nombre»' }) }).boundingBox())!;
  await page.mouse.move(handle.x + 10, handle.y + 20);
  await page.mouse.down();
  await page.mouse.move(handle.x + 10, first.y + 5, { steps: 12 });
  await page.mouse.up();
  await expect(page.getByRole('list', { name: 'Campos del formulario' }).getByRole('button', { name: /^Editar / }).first()).toHaveAccessibleName('Editar «¿Qué horario prefieres?»');
  await expect(phone(page).locator('form > *').first()).toContainText('¿Qué horario prefieres?');
  await page.screenshot({ path: 'test-results/adr98-campos-1440.png' });

  // Destino: un asesor fijo
  await page.getByRole('tab', { name: 'Destino' }).click();
  await page.getByLabel('Asesor').selectOption({ index: 1 });

  // Diseño: color, forma y texto del botón se ven al instante
  await page.getByRole('tab', { name: 'Diseño' }).click();
  await page.getByRole('radio', { name: 'Color #e0a100' }).click();
  await page.getByRole('radio', { name: 'Píldora' }).click();
  await page.getByLabel(/Texto del botón/).fill('Quiero mi cupo');
  const button = phone(page).getByRole('button', { name: 'Quiero mi cupo' });
  await expect(button).toHaveCSS('background-color', 'rgb(224, 161, 0)');
  await expect(button).toHaveCSS('border-radius', '999px');
  await expect(button).toHaveCSS('color', 'rgb(28, 27, 41)'); // texto oscuro sobre un color claro
  await page.screenshot({ path: 'test-results/adr98-diseno-1440.png' });

  // Publicar guarda antes lo pendiente
  await page.getByRole('button', { name: 'Publicar', exact: true }).click();
  await expect(page.getByText('Formulario publicado. Ya puedes compartir su enlace.')).toBeVisible();
  await expect(page.getByText('Todo guardado')).toBeVisible();
  const link = await page.getByRole('textbox', { name: 'Enlace público del formulario' }).inputValue();

  // El cliente abre el enlace, sin que haya ningún dominio autorizado, y lo envía
  const visitor = await context.newPage();
  await visitor.setViewportSize({ width: 390, height: 844 });
  await visitor.goto(link);
  await expect(visitor.getByRole('button', { name: 'Quiero mi cupo' })).toHaveCSS('background-color', 'rgb(224, 161, 0)');
  await visitor.getByRole('radio', { name: 'Tarde' }).check();
  await visitor.getByLabel(/Nombre/).fill('Lucía Paredes');
  await visitor.getByRole('textbox', { name: /WhatsApp/ }).fill('0984217730');
  await visitor.locator('input[name=consent]').check();
  await visitor.screenshot({ path: 'test-results/adr98-publico-390.png' });
  await visitor.getByRole('button', { name: 'Quiero mi cupo' }).click();
  await expect(visitor.getByText(/Gracias/)).toBeVisible();
  await visitor.close();

  await page.reload();
  await page.getByRole('button', { name: 'Envíos (1)' }).click();
  const row = page.getByRole('list', { name: 'Envíos recibidos' }).getByRole('listitem');
  await expect(row).toContainText('Lucía Paredes');
  await expect(row).toContainText('Tarde');
  const { apiBase } = state();
  const headers = json(await apiLogin(request, email));
  const contacts = (await (await request.get(`${apiBase}/v1/contacts`, { headers })).json()) as { items: Array<{ name: string; owner: { id: string } | null }> };
  expect(contacts.items.find((c) => c.name === 'Lucía Paredes')?.owner).toBeTruthy(); // quedó con el asesor elegido
});

for (const { width, height, dark } of [{ width: 1440, height: 900, dark: true }, { width: 1024, height: 768, dark: false }, { width: 390, height: 844, dark: false }, { width: 360, height: 800, dark: true }]) {
  test(`los cinco pasos a ${width} px en ${dark ? 'oscuro' : 'claro'}: sin desborde, con contraste AA y con la vista previa a mano`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    const email = await createAccount(request, uniqueEmail(`adr98-${width}`));
    await start(page, email, 'Landing');
    await page.getByRole('region', { name: 'Agregar un campo' }).getByRole('button', { name: 'Selección' }).click();
    for (const step of ['Campos', 'Destino', 'Agenda', 'Seguimiento', 'Diseño', 'Publicación']) {
      await page.getByRole('tab', { name: step }).click();
      await checkScreen(page, width);
      await page.screenshot({ path: `test-results/adr98-${width}-${step}.png` });
    }
    if (width < 1024) {
      await expect(page.locator('iframe[title="Vista previa del formulario"]')).toBeHidden();
      await page.getByRole('button', { name: 'Vista previa' }).click();
    }
    await expect(phone(page).getByText('Elige una opción', { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: `test-results/adr98-${width}-vista.png` });
    // Volver con cambios sin guardar pregunta antes de perderlos
    await page.getByRole('button', { name: 'Volver a Formularios' }).click();
    await expect(page.getByRole('alertdialog', { name: 'Cambios sin guardar' })).toBeVisible();
  });
}
