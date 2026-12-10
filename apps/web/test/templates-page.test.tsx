// ADR-82 82.4a — Configuración › Plantillas: ver las plantillas de cada cuenta de WhatsApp (oficial o vía Zernio) y crear una nueva que queda en revisión de Meta.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nameFrom, variableNumbers } from '../src/features/templates/templateFormat';
import type { Template, TemplateChannel } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const tpl = (over: Partial<Template> = {}): Template => ({
  id: 't1', channel_id: 'chz', name: 'recordatorio_cita', language: 'es', category: 'utility', status: 'approved', parameter_format: 'positional', header: null, body: 'Hola, te esperamos.', footer: null, buttons: [], variables: [],
  header_media: null, inbox_sendable: true, inbox_unsupported_reason: null, default_media: null, sendable: true, unsupported_reason: null, rejected_reason: null, synced_at: '2026-12-05T15:00:00.000Z', ...over,
});
const channel = (over: Partial<TemplateChannel> = {}): TemplateChannel => ({ id: 'chz', name: 'WhatsApp Ventas', via: 'zernio', detail: '+1 555 000 0000', connected: true, synced_at: null, sync_error: null, ...over });

function server(channels: TemplateChannel[] = [channel(), channel({ id: 'ch1', name: 'Oficial', via: 'meta', detail: null })]) {
  const s = { lists: { chz: [tpl(), tpl({ id: 't2', name: 'rechazada', status: 'rejected', sendable: false, unsupported_reason: 'Meta la rechazó: Contenido promocional', rejected_reason: 'Contenido promocional' })], ch1: [tpl({ id: 't9', channel_id: 'ch1', name: 'solo_oficial' })] } as Record<string, Template[]>, bodies: [] as unknown[], reply: undefined as Handler | undefined, routes: {} as Record<string, Handler> };
  s.routes = {
    ...authed(ME_ADMIN),
    'GET /whatsapp-templates/channels': () => ({ body: { items: channels } }),
  };
  for (const id of ['chz', 'ch1']) {
    s.routes[`GET /channels/${id}/templates`] = () => ({ body: { items: s.lists[id], synced_at: '2026-12-05T15:00:00.000Z', sync_error: null } });
    s.routes[`POST /channels/${id}/templates`] = async (call) => {
      s.bodies.push(call.body);
      if (s.reply) return s.reply(call);
      const t = tpl({ id: 'tn', channel_id: id, name: (call.body as { name: string }).name, status: 'pending', sendable: false, unsupported_reason: 'Meta todavía la está revisando' });
      s.lists[id] = [...s.lists[id]!, t];
      return { status: 201, body: t };
    };
  }
  return s;
}

const openForm = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Nueva plantilla' }));
  return within(await screen.findByRole('dialog', { name: 'Nueva plantilla en WhatsApp Ventas' }));
};
const box = (d: ReturnType<typeof within>, name: string | RegExp) => d.getByRole('textbox', { name });

describe('Configuración › Plantillas', () => {
  describe('archivo por defecto de una plantilla con archivo en el encabezado (ADR-86)', () => {
    const photo = (over: Partial<Template> = {}) => tpl({ id: 't7', name: 'catalogo_imagen', header: { format: 'image', text: null }, header_media: 'image', sendable: false, unsupported_reason: 'Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos', ...over });
    const LIBRARY = { folders: [], items: [{ id: 'x1', name: 'Oferta.jpg', description: null, kind: 'image', mime_type: 'image/jpeg', size_bytes: 2048, folder_id: null, usable_by_advisors: true, usable_by_ai: false, state: 'ready', scan_status: 'clean', created_at: '2026-12-05T15:00:00.000Z', archived_at: null }], next_cursor: null, usage: null, access: { manage: true }, storage_available: true };

    it('se ve «Con imagen» y que se puede enviar desde el Inbox, sin el motivo viejo de «cuando estén los adjuntos»', async () => {
      const s = server();
      s.lists['chz'] = [photo()];
      mockApi(s.routes);
      renderApp('/settings/templates');
      const row = within(await screen.findByRole('listitem'));
      expect(row.getByText('Con imagen')).toBeInTheDocument();
      expect(row.getByText('Se puede enviar desde el Inbox')).toBeInTheDocument();
      expect(row.getByText(/Sin archivo por defecto: quien la envíe elegirá el archivo/)).toBeInTheDocument();
      expect(row.queryByText(/cuando estén los adjuntos/)).not.toBeInTheDocument();
    });

    it('elegir un archivo de la biblioteca lo guarda y quitarlo lo borra', async () => {
      const s = server();
      s.lists['chz'] = [photo()];
      const calls: string[] = [];
      s.routes['PUT /channels/chz/templates/t7/media'] = (call) => {
        calls.push(`PUT ${JSON.stringify(call.body)}`);
        s.lists['chz'] = [photo({ default_media: { asset_id: 'x1', name: 'Oferta.jpg', format: 'image' } })];
        return { body: s.lists['chz']![0] };
      };
      s.routes['DELETE /channels/chz/templates/t7/media'] = () => {
        calls.push('DELETE');
        s.lists['chz'] = [photo()];
        return { body: s.lists['chz']![0] };
      };
      s.routes['GET /library'] = () => ({ body: LIBRARY });
      s.routes['GET /library/assets/x1/url'] = () => ({ body: { url: 'https://storage.test/x1', expires_at: '2099-01-01T00:00:00.000Z', kind: 'image', mime_type: 'image/jpeg', name: 'Oferta.jpg' } });
      mockApi(s.routes);
      renderApp('/settings/templates');
      await userEvent.click(await screen.findByRole('button', { name: 'Elegir el archivo por defecto de catalogo_imagen' }));
      const picker = within(await screen.findByRole('dialog', { name: /Archivo por defecto/ }));
      await userEvent.click(await picker.findByText('Oferta.jpg'));
      await userEvent.click(picker.getByRole('button', { name: 'Usar este archivo' }));
      await waitFor(() => expect(calls).toEqual(['PUT {"asset_id":"x1"}']));
      expect(await screen.findByText('Oferta.jpg', { selector: 'b' })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Quitar el archivo por defecto de catalogo_imagen' }));
      await waitFor(() => expect(calls).toEqual(['PUT {"asset_id":"x1"}', 'DELETE']));
      expect(await screen.findByText(/Sin archivo por defecto/)).toBeInTheDocument();
    });

    it('si el servidor rechaza el archivo (formato o permiso) se explica en la misma tarjeta', async () => {
      const s = server();
      s.lists['chz'] = [photo()];
      s.routes['PUT /channels/chz/templates/t7/media'] = () => err(409, 'TEMPLATE_MEDIA_MISMATCH', 'El encabezado de esta plantilla necesita una imagen JPEG o PNG');
      s.routes['GET /library'] = () => ({ body: LIBRARY });
      s.routes['GET /library/assets/x1/url'] = () => ({ body: { url: 'https://storage.test/x1', expires_at: '2099-01-01T00:00:00.000Z', kind: 'image', mime_type: 'image/jpeg', name: 'Oferta.jpg' } });
      mockApi(s.routes);
      renderApp('/settings/templates');
      await userEvent.click(await screen.findByRole('button', { name: 'Elegir el archivo por defecto de catalogo_imagen' }));
      const picker = within(await screen.findByRole('dialog', { name: /Archivo por defecto/ }));
      await userEvent.click(await picker.findByText('Oferta.jpg'));
      await userEvent.click(picker.getByRole('button', { name: 'Usar este archivo' }));
      expect(await screen.findByText(/necesita una imagen JPEG o PNG/)).toBeInTheDocument();
    });
  });

  it('la pestaña existe, muestra las plantillas de la primera cuenta con el motivo de Meta y deja elegir otra', async () => {
    mockApi(server().routes);
    renderApp('/settings/templates');
    expect(await screen.findByRole('heading', { name: 'Plantillas de WhatsApp' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Plantillas' })).toHaveAttribute('href', '/settings/templates');
    const list = within(await screen.findByRole('list', { name: 'Plantillas de la conexión' }));
    expect(list.getByText('recordatorio_cita')).toBeInTheDocument();
    expect(list.getByText('Meta la rechazó: Contenido promocional')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Estado' }), 'rejected');
    expect(list.queryByText('recordatorio_cita')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Cuenta de WhatsApp' }), 'ch1');
    expect(await screen.findByText('solo_oficial')).toBeInTheDocument();
  });

  it('crea una plantilla con variable y botones (las respuestas rápidas van primero) y avisa que quedó en revisión', async () => {
    const s = server();
    mockApi(s.routes);
    renderApp('/settings/templates');
    const d = await openForm();
    await userEvent.type(box(d, 'Nombre'), 'Aviso Número 1');
    expect(box(d, 'Nombre')).toHaveValue('aviso_numero_1');
    await userEvent.selectOptions(d.getByRole('combobox', { name: 'Categoría' }), 'marketing');
    await userEvent.type(box(d, 'Mensaje'), 'Hola ');
    await userEvent.click(d.getByRole('button', { name: 'Agregar variable' }));
    expect(box(d, 'Mensaje')).toHaveValue('Hola {{1}}');
    fireEvent.change(box(d, 'Mensaje'), { target: { value: 'Hola {{1}}, te esperamos.' } });
    await userEvent.type(box(d, 'Ejemplo de la variable {{1}}'), 'Marta');
    expect(within(d.getByRole('group', { name: 'Vista previa' })).getByText('Hola Marta, te esperamos.')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Agregar botón' }));
    const first = within(d.getByRole('group', { name: 'Botón 1' }));
    await userEvent.selectOptions(first.getByRole('combobox', { name: 'Tipo' }), 'url');
    await userEvent.type(first.getByRole('textbox', { name: 'Texto del botón' }), 'Ver');
    await userEvent.type(first.getByRole('textbox', { name: 'Dirección' }), 'https://ejemplo.test/promo');
    await userEvent.click(d.getByRole('button', { name: 'Agregar botón' }));
    await userEvent.type(within(d.getByRole('group', { name: 'Botón 2' })).getByRole('textbox', { name: 'Texto del botón' }), 'Me interesa');
    await userEvent.click(d.getByRole('button', { name: 'Enviar a revisión de Meta' }));
    expect(await screen.findByText(/La plantilla «aviso_numero_1» quedó en revisión de Meta/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(s.bodies).toEqual([{ name: 'aviso_numero_1', language: 'es', category: 'marketing', header: null, body: { text: 'Hola {{1}}, te esperamos.', examples: ['Marta'] }, footer: null, buttons: [{ type: 'quick_reply', text: 'Me interesa' }, { type: 'url', text: 'Ver', url: 'https://ejemplo.test/promo' }] }]);
    expect(await screen.findByText('aviso_numero_1')).toBeInTheDocument();
  });

  it('el botón «Compartir contacto» lleva el texto fijo de WhatsApp, se ve en la vista previa y viaja sin texto propio (ADR-81, 81.3)', async () => {
    const s = server();
    mockApi(s.routes);
    renderApp('/settings/templates');
    const d = await openForm();
    await userEvent.type(box(d, 'Nombre'), 'pedir_telefono');
    await userEvent.type(box(d, 'Mensaje'), 'Comparte tu número para seguir.');
    await userEvent.click(d.getByRole('button', { name: 'Agregar botón' }));
    const first = within(d.getByRole('group', { name: 'Botón 1' }));
    await userEvent.selectOptions(first.getByRole('combobox', { name: 'Tipo' }), 'request_contact');
    expect(first.getByRole('textbox', { name: 'Texto del botón' })).toHaveValue('Compartir contacto');
    expect(first.getByRole('textbox', { name: 'Texto del botón' })).toHaveAttribute('readonly');
    expect(within(d.getByRole('group', { name: 'Vista previa' })).getByText('Compartir contacto')).toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Enviar a revisión de Meta' }));
    expect(await screen.findByText(/quedó en revisión de Meta/)).toBeInTheDocument();
    expect(s.bodies[0]).toMatchObject({ buttons: [{ type: 'request_contact', text: 'Compartir contacto' }] });
  });

  it('cada error del servidor cae en su campo (también en el botón correcto) y un rechazo de Meta se muestra con su motivo', async () => {
    const s = server();
    s.reply = () => ({ status: 400, body: { error: { code: 'invalid_template', message: 'Revisa la plantilla', request_id: 'r', details: [{ path: 'body.text', code: 'x', message: 'Escribe el mensaje' }, { path: 'buttons.1.url', code: 'x', message: 'Escribe una dirección completa' }] } } });
    mockApi(s.routes);
    renderApp('/settings/templates');
    const d = await openForm();
    await userEvent.click(d.getByRole('button', { name: 'Agregar botón' }));
    await userEvent.selectOptions(within(d.getByRole('group', { name: 'Botón 1' })).getByRole('combobox', { name: 'Tipo' }), 'url');
    await userEvent.click(d.getByRole('button', { name: 'Agregar botón' }));
    await userEvent.click(d.getByRole('button', { name: 'Enviar a revisión de Meta' }));
    expect(await d.findByText('Escribe el mensaje')).toBeInTheDocument();
    expect(within(d.getByRole('group', { name: 'Botón 1' })).getByText('Escribe una dirección completa')).toBeInTheDocument();
    s.reply = () => err(409, 'TEMPLATE_REJECTED', 'Meta no aceptó la plantilla: el texto no cumple las políticas');
    await userEvent.click(d.getByRole('button', { name: 'Enviar a revisión de Meta' }));
    expect(await d.findByText('Meta no aceptó la plantilla: el texto no cumple las políticas')).toBeInTheDocument();
  });

  it('una cuenta desconectada no deja sincronizar ni crear; ?channel= elige la cuenta', async () => {
    mockApi(server([channel(), channel({ id: 'ch1', name: 'Oficial', via: 'meta', connected: false })]).routes);
    renderApp('/settings/templates?channel=ch1');
    expect(await screen.findByText(/Esta conexión está desconectada o desactivada/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nueva plantilla' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sincronizar ahora' })).toBeDisabled();
  });

  it('sin cuentas de WhatsApp lo explica y lleva a Conexiones', async () => {
    mockApi(server([]).routes);
    renderApp('/settings/templates');
    expect(await screen.findByText(/Aún no hay ninguna cuenta de WhatsApp que admita plantillas/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Ir a Conexiones' })).toHaveAttribute('href', '/settings/connections'));
  });

  it('el nombre y las variables se leen como Meta los admite', () => {
    expect(nameFrom('  ¡Promo de Diciembre!')).toBe('promo_de_diciembre_');
    expect(nameFrom('1_ya')).toBe('ya');
    expect(variableNumbers('{{2}} y {{1}} y {{ 2 }} {{nombre}}')).toEqual([1, 2]);
  });
});
