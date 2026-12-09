import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { messageAccess } from '../src/features/contacts/contactActions';
import type { StartConnection, StartOptions } from '../src/features/contacts/StartConversationDialog';
import type { Contact, ContactAccess } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, trial, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const ALL: ContactAccess = { message: true, sell: true, view_all: true, write: true, delete: true, import: true, export: true };
const READ: ContactAccess = { message: false, sell: false, view_all: true, write: false, delete: false, import: false, export: false };
const ANA: Contact = { id: 'c1', name: 'Ana Torres', email: null, phones: [{ e164: '+593987000111', primary: true }], owner: null, source: 'manual', consent: 'unknown', consent_updated_at: null, custom_fields: {}, tags: [], companies: [], attribution: null, created_at: '2026-10-10T15:00:00.000Z', updated_at: '2026-10-10T15:00:00.000Z' };

const connection = (over: Partial<StartConnection>): StartConnection => ({ id: 'qr1', name: 'Línea Ventas', kind: 'qr', mode: 'text', blocked: null, reason: null, conversation_id: null, department_id: 'q1', ...over });
const QR = connection({});
const OFFICIAL = connection({ id: 'of1', name: 'Número oficial', kind: 'official', mode: 'template', department_id: 'q2' });
const options = (over: Partial<StartOptions> = {}): StartOptions => ({
  contact: { id: 'c1', name: 'Ana Torres', phone: '+593987000111', consent: 'unknown' },
  blocked: null,
  blocked_reason: null,
  connections: [QR, OFFICIAL],
  departments: [{ id: 'q1', name: 'Barbería' }, { id: 'q2', name: 'Color' }],
  ...over,
});
const TEMPLATE = {
  id: 't1', name: 'bienvenida', language: 'es', category: 'utility', status: 'approved', rejected_reason: null, sendable: true, unsupported_reason: null,
  header: null, body: 'Hola {{1}}, gracias por tu interés.', footer: null, buttons: [], variables: [{ id: 'body:1', part: 'body', key: '1', index: null, example: 'Marta' }],
};

interface World { posts: Array<{ body: unknown; key: string | undefined }>; routes: Record<string, Handler> }

function world(over: { access?: ContactAccess; options?: StartOptions; routes?: Record<string, Handler> } = {}): World {
  const w: World = { posts: [], routes: {} };
  w.routes = {
    ...authed(ME_ADMIN, trial()),
    'GET /contacts': () => ({ body: { items: [ANA], next_cursor: null, total: 1, access: over.access ?? ALL } }),
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /contacts/c1/conversation': () => err(404, 'NO_CONVERSATION'),
    'GET /contacts/c1/conversation/start-options': () => ({ body: over.options ?? options() }),
    'GET /contacts/c1/conversation/templates': () => ({ body: { items: [TEMPLATE], synced_at: null, sync_error: null } }),
    'POST /contacts/c1/conversation/start': (c) => {
      w.posts.push({ body: c.body, key: c.headers['idempotency-key'] });
      return { status: 201, body: { conversation_id: 'conv-9', message: { id: 'm1' } } };
    },
    ...over.routes,
  };
  return w;
}

async function openDialog(w: World) {
  const user = userEvent.setup();
  const api = mockApi(w.routes);
  renderApp('/contacts');
  await screen.findByRole('table', { name: 'Contactos' });
  await user.click(screen.getByRole('button', { name: 'Iniciar conversación con Ana Torres' }));
  const dialog = await screen.findByRole('dialog', { name: 'Iniciar conversación' });
  return { user, api, d: within(dialog) };
}

function narrow(width: number): void {
  vi.stubGlobal('matchMedia', (q: string) => {
    const max = /max-width:\s*(\d+)px/.exec(q);
    const min = /min-width:\s*(\d+)px/.exec(q);
    const matches = max ? width <= Number(max[1]) : min ? width >= Number(min[1]) : false;
    return { matches, media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false };
  });
}

describe('Iniciar conversación desde un contacto (ADR-85)', () => {
  it('regla: se puede con permiso; sin él se dice por qué (solo lectura o falta de permiso)', () => {
    expect(messageAccess(true, false)).toEqual({ allowed: true, reason: null });
    expect(messageAccess(false, true)).toEqual({ allowed: false, reason: 'En solo lectura no se pueden escribir mensajes' });
    expect(messageAccess(false, false)).toEqual({ allowed: false, reason: 'No tienes permiso para escribir mensajes' });
  });

  it('por QR: texto libre, el departamento de la conexión, avisos de consentimiento y de línea no oficial, y envía con llave de idempotencia', async () => {
    const w = world();
    const { user, d } = await openDialog(w);
    expect(await d.findByRole('radio', { name: /Línea Ventas/ })).toBeChecked();
    expect(d.getByRole('combobox', { name: 'Departamento' })).toHaveValue('q1');
    expect(d.getByText(/No está registrado que este contacto aceptara/)).toBeInTheDocument();
    expect(d.getByText(/línea no oficial/)).toBeInTheDocument();

    await user.click(d.getByRole('button', { name: 'Enviar mensaje' }));
    expect(d.getByText('Escribe el mensaje.')).toBeInTheDocument();
    expect(w.posts).toEqual([]);

    await user.type(d.getByRole('textbox', { name: 'Mensaje' }), '  Hola Ana  ');
    await user.click(d.getByRole('button', { name: 'Enviar mensaje' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(w.posts[0]!.body).toEqual({ channel_id: 'qr1', queue_id: 'q1', text: 'Hola Ana' });
    expect(w.posts[0]!.key).toMatch(/^web-/);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Iniciar conversación' })).not.toBeInTheDocument());
  });

  it('por WhatsApp oficial: sin cuadro de texto; se elige la plantilla de esa conexión y se llenan sus variables', async () => {
    const w = world({ options: options({ contact: { id: 'c1', name: 'Ana Torres', phone: '+593987000111', consent: 'granted' } }) });
    const { user, api, d } = await openDialog(w);
    await user.click(await d.findByRole('radio', { name: /Número oficial/ }));
    expect(d.queryByRole('textbox', { name: 'Mensaje' })).not.toBeInTheDocument();
    expect(d.queryByText(/No está registrado/)).not.toBeInTheDocument();
    expect(d.getByRole('combobox', { name: 'Departamento' })).toHaveValue('q2');

    await user.click(d.getByRole('button', { name: 'Elegir plantilla' }));
    const list = within(await screen.findByRole('dialog', { name: 'Enviar una plantilla' }));
    await user.click(await list.findByRole('button', { name: 'Usar la plantilla bienvenida (es)' }));
    expect(api.last('GET /contacts/c1/conversation/templates')!.query.get('channel_id')).toBe('of1');
    const form = within(await screen.findByRole('dialog', { name: 'Plantilla bienvenida' }));
    await user.click(form.getByRole('button', { name: /Usar primer nombre/ }));
    await user.click(form.getByRole('button', { name: 'Enviar plantilla' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(w.posts[0]!.body).toEqual({ channel_id: 'of1', queue_id: 'q2', template_id: 't1', params: { 'body:1': 'Ana' } });
  });

  it('si ya hay una conversación abierta ofrece abrirla; las conexiones que no se pueden dicen por qué', async () => {
    const w = world({
      options: options({
        connections: [
          connection({ blocked: 'already_open', reason: 'Ya hay una conversación abierta', conversation_id: 'conv-1', mode: null }),
          connection({ id: 'x', name: 'Página', kind: 'other', blocked: 'unsupported', reason: 'Messenger no permite escribir primero', mode: null }),
        ],
      }),
    });
    const { d } = await openDialog(w);
    expect(await d.findByRole('link', { name: 'Abrir conversación' })).toHaveAttribute('href', '/inbox/conv-1');
    expect(d.getByRole('list', { name: 'Conexiones no disponibles' })).toHaveTextContent('Página: Messenger no permite escribir primero.');
    expect(d.queryByRole('button', { name: 'Enviar mensaje' })).not.toBeInTheDocument();
  });

  it('«No contactar» o sin teléfono: solo el motivo, sin formulario', async () => {
    const w = world({ options: options({ blocked: 'opted_out', blocked_reason: 'El contacto pidió que no le escriban' }) });
    const { d } = await openDialog(w);
    expect(await d.findByText('El contacto pidió que no le escriban.')).toBeInTheDocument();
    expect(d.queryByRole('radio')).not.toBeInTheDocument();
    expect(d.queryByRole('button', { name: 'Enviar mensaje' })).not.toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Cerrar' })).toBeInTheDocument();
  });

  it('un rechazo del servidor se muestra con su motivo y el diálogo no se cierra', async () => {
    const w = world({ routes: { 'POST /contacts/c1/conversation/start': () => err(409, 'QR_SESSION_DOWN', 'La línea está desconectada.') } });
    const { user, d } = await openDialog(w);
    await user.type(await d.findByRole('textbox', { name: 'Mensaje' }), 'Hola');
    await user.click(d.getByRole('button', { name: 'Enviar mensaje' }));
    expect(await d.findByText('La línea está desconectada.')).toBeInTheDocument();
  });

  it('sin permiso la acción se ve desactivada con su motivo', async () => {
    mockApi(world({ access: READ }).routes);
    renderApp('/contacts');
    await screen.findByRole('table', { name: 'Contactos' });
    expect(screen.getByRole('button', { name: 'Iniciar conversación con Ana Torres' })).toBeDisabled();
  });

  it('en la ficha el bloque «Acciones» trae las dos', async () => {
    const user = userEvent.setup();
    mockApi(world({ routes: { 'GET /contacts/c1': () => ({ body: ANA }) } }).routes);
    renderApp('/contacts');
    await screen.findByRole('table', { name: 'Contactos' });
    await user.click(screen.getByRole('button', { name: 'Abrir el contacto Ana Torres' }));
    const actions = within(await screen.findByRole('region', { name: 'Acciones' }));
    expect(actions.getByRole('button', { name: 'Registrar venta' })).toBeEnabled();
    await user.click(actions.getByRole('button', { name: 'Iniciar conversación' }));
    expect(await screen.findByRole('dialog', { name: 'Iniciar conversación' })).toBeInTheDocument();
  });

  it('en el teléfono la acción está en la hoja de la fila', async () => {
    narrow(360);
    const user = userEvent.setup();
    mockApi(world().routes);
    renderApp('/contacts');
    await screen.findByRole('table', { name: 'Contactos' });
    await user.click(screen.getByRole('button', { name: 'Acciones de Ana Torres' }));
    await user.click(await screen.findByRole('button', { name: 'Iniciar conversación con Ana Torres' }));
    expect(await screen.findByRole('dialog', { name: 'Iniciar conversación' })).toBeInTheDocument();
  });
});
