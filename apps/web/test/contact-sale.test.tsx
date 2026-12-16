import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sellAccess } from '../src/features/contacts/contactActions';
import type { Contact, ContactAccess } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, renderApp, resetWorld, trial, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const ALL: ContactAccess = { message: true, sell: true, view_all: true, write: true, delete: true, import: true, export: true };
const READ: ContactAccess = { message: false, sell: false, view_all: true, write: false, delete: false, import: false, export: false };
const ANA: Contact = { id: 'c1', name: 'Ana Torres', email: null, phones: [], owner: null, source: 'manual', consent: 'unknown', consent_updated_at: null, custom_fields: {}, tags: [], companies: [], attribution: null, created_at: '2026-10-10T15:00:00.000Z', updated_at: '2026-10-10T15:00:00.000Z' };

const CUT = { id: 'p1', name: 'Corte', kind: 'service', price: '10.00', negotiable: false };
const DYE = { id: 'p2', name: 'Tinte', kind: 'service', price: '25.00', negotiable: false };
const OPTIONS = {
  currency: 'USD', contact: { id: 'c1', name: 'Ana Torres' }, seller: { id: 'u1', name: 'Ana Pérez' }, conversation_id: null, can_negotiate: false, blocked: null,
  departments: [{ id: 'q1', name: 'Barbería', products: [CUT] }, { id: 'q2', name: 'Color', products: [DYE] }],
};

interface World { posts: Array<{ body: unknown; key: string | undefined }>; routes: Record<string, Handler> }

function world(access: ContactAccess = ALL, options: unknown = OPTIONS, extra: Record<string, Handler> = {}): World {
  const w: World = { posts: [], routes: {} };
  w.routes = {
    ...authed(ME_ADMIN, trial()),
    'GET /contacts': () => ({ body: { items: [ANA], next_cursor: null, total: 1, access } }),
    'GET /contacts/owners': () => ({ body: { items: [] } }),
    'GET /contacts/c1/conversation': () => err(404, 'NO_CONVERSATION'),
    'GET /sales/contact-options': () => ({ body: options }),
    'POST /sales': (c) => {
      w.posts.push({ body: c.body, key: c.headers['idempotency-key'] });
      return { status: 201, body: { id: 's1', amount: '25.00', balance: '25.00', currency: 'USD' } };
    },
    ...extra,
  };
  return w;
}

async function openContacts(w: World) {
  const api = mockApi(w.routes);
  renderApp('/contacts');
  await screen.findByRole('table', { name: 'Contactos' });
  return api;
}

function narrow(width: number): void {
  vi.stubGlobal('matchMedia', (q: string) => {
    const max = /max-width:\s*(\d+)px/.exec(q);
    const min = /min-width:\s*(\d+)px/.exec(q);
    const matches = max ? width <= Number(max[1]) : min ? width >= Number(min[1]) : false;
    return { matches, media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false };
  });
}

describe('Registrar venta desde un contacto (ADR-85)', () => {
  it('regla: se puede con permiso; sin él se dice por qué (solo lectura o falta de permiso)', () => {
    expect(sellAccess(true, false)).toEqual({ allowed: true, reason: null });
    expect(sellAccess(false, true)).toEqual({ allowed: false, reason: 'En solo lectura no se pueden registrar ventas' });
    expect(sellAccess(false, false)).toEqual({ allowed: false, reason: 'No tienes permiso para registrar ventas' });
  });

  it('desde la fila: elige departamento y producto, y envía el contacto y el departamento (sin conversación) con llave de idempotencia', async () => {
    const user = userEvent.setup();
    const w = world();
    const api = await openContacts(w);
    await user.click(screen.getByRole('button', { name: 'Registrar venta a Ana Torres' }));
    const d = within(await screen.findByRole('dialog', { name: 'Registrar venta' }));
    expect(await d.findByText('Ana Pérez')).toBeInTheDocument(); // quién queda como vendedor
    expect(api.last('GET /sales/contact-options')!.query.get('contact_id')).toBe('c1');

    // Sin departamento no hay productos: se dice qué falta
    await user.click(d.getByRole('button', { name: 'Registrar venta' }));
    expect(d.getByText('Elige primero el departamento')).toBeInTheDocument();
    expect(w.posts).toHaveLength(0);

    await user.selectOptions(d.getByLabelText('Departamento'), 'q1');
    await user.selectOptions(d.getByLabelText('Producto o servicio'), 'p1');
    // Cambiar de departamento descarta el producto del otro catálogo
    await user.selectOptions(d.getByLabelText('Departamento'), 'q2');
    expect(d.getByLabelText('Producto o servicio')).toHaveValue('');
    await user.selectOptions(d.getByLabelText('Producto o servicio'), 'p2');
    expect(d.getByLabelText('Total de la venta (USD)')).toHaveValue('25.00');
    await user.click(d.getByRole('button', { name: 'Registrar venta' }));

    expect(await screen.findByRole('dialog', { name: 'Venta registrada' })).toBeInTheDocument();
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]!.body).toEqual({ contact_id: 'c1', queue_id: 'q2', product_id: 'p2', quantity: 1, amount: '25.00' });
    expect(w.posts[0]!.key).toMatch(/^web-/);
  });

  it('con un solo departamento no hay que elegirlo; un error del servidor se muestra con su motivo', async () => {
    const user = userEvent.setup();
    const w = world(ALL, { ...OPTIONS, departments: [OPTIONS.departments[0]] }, { 'POST /sales': () => err(409, 'SALE_NO_SELLER', 'Asigna un responsable al contacto antes de registrar la venta') });
    await openContacts(w);
    await user.click(screen.getByRole('button', { name: 'Registrar venta a Ana Torres' }));
    const d = within(await screen.findByRole('dialog', { name: 'Registrar venta' }));
    expect(await d.findByLabelText('Departamento')).toHaveValue('q1');
    await user.selectOptions(d.getByLabelText('Producto o servicio'), 'p1');
    await user.click(d.getByRole('button', { name: 'Registrar venta' }));
    expect(await d.findByText('Asigna un responsable al contacto antes de registrar la venta')).toBeInTheDocument();
  });

  it('sin catálogo o sin vendedor posible se explica y no hay formulario', async () => {
    const user = userEvent.setup();
    const w = world(ALL, { ...OPTIONS, departments: [], blocked: 'no_products' });
    await openContacts(w);
    await user.click(screen.getByRole('button', { name: 'Registrar venta a Ana Torres' }));
    const d = within(await screen.findByRole('dialog', { name: 'Registrar venta' }));
    expect(await d.findByText(/Ningún departamento tiene productos/)).toBeInTheDocument();
    expect(d.queryByRole('button', { name: 'Registrar venta' })).not.toBeInTheDocument();
  });

  it('con una conversación abierta, la venta se registra en ella como desde el chat', async () => {
    const user = userEvent.setup();
    const w = world(ALL, { ...OPTIONS, conversation_id: 'v1' }, {
      'GET /conversations/v1': () => ({ body: { id: 'v1', contact: { id: 'c1', name: 'Ana Torres' }, can: { set_queue: true } } }),
      'GET /sales/options': () => ({ body: { currency: 'USD', queue: { id: 'q1', name: 'Barbería' }, products: [CUT], blocked: null } }),
    });
    await openContacts(w);
    await user.click(screen.getByRole('button', { name: 'Registrar venta a Ana Torres' }));
    // La ventana del contacto se cambia por la del chat al saber que hay conversación
    await screen.findByLabelText('Producto o servicio');
    const d = within(screen.getByRole('dialog', { name: 'Registrar venta' }));
    await user.selectOptions(d.getByLabelText('Producto o servicio'), 'p1');
    expect(d.queryByLabelText('Departamento')).not.toBeInTheDocument();
    await user.click(d.getByRole('button', { name: 'Registrar venta' }));
    await waitFor(() => expect(w.posts).toHaveLength(1));
    expect(w.posts[0]!.body).toEqual({ conversation_id: 'v1', product_id: 'p1', quantity: 1, amount: '10.00' });
  });

  it('la ficha del contacto trae «Acciones» con «Registrar venta»', async () => {
    const user = userEvent.setup();
    const w = world();
    await openContacts(w);
    await user.click(screen.getByRole('button', { name: 'Abrir el contacto Ana Torres' }));
    const d = within(await screen.findByRole('dialog', { name: 'Contacto' }));
    const actions = within(d.getByRole('region', { name: 'Acciones' }));
    await user.click(actions.getByRole('button', { name: 'Registrar venta' }));
    expect(await screen.findByRole('dialog', { name: 'Registrar venta' })).toBeInTheDocument();
  });

  it('en solo lectura la acción se ve desactivada con su motivo, en la fila y en la ficha', async () => {
    const user = userEvent.setup();
    const w = world(READ);
    await openContacts(w);
    const row = screen.getByRole('button', { name: 'Registrar venta a Ana Torres' });
    expect(row).toBeDisabled();
    expect(row).toHaveAttribute('title', 'En solo lectura no se pueden registrar ventas');
    await user.click(screen.getByRole('button', { name: 'Abrir el contacto Ana Torres' }));
    const actions = within(within(await screen.findByRole('dialog', { name: 'Contacto' })).getByRole('region', { name: 'Acciones' }));
    expect(actions.getByRole('button', { name: 'Registrar venta' })).toBeDisabled();
    expect(actions.getByText('En solo lectura no se pueden registrar ventas.')).toBeInTheDocument();
  });

  it('en el teléfono las acciones de la fila van en una hoja inferior', async () => {
    narrow(390);
    const user = userEvent.setup();
    const w = world();
    await openContacts(w);
    expect(screen.queryByRole('button', { name: 'Registrar venta a Ana Torres' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Acciones de Ana Torres' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Acciones de Ana Torres' }));
    expect(sheet.getByRole('button', { name: 'Llamar a Ana Torres' })).toBeDisabled();
    // Sin conversaciones se dice en la misma hoja
    await user.click(sheet.getByRole('button', { name: 'Abrir la conversación con Ana Torres' }));
    expect(await sheet.findByText('Sin conversaciones')).toBeInTheDocument();
    await user.click(sheet.getByRole('button', { name: 'Registrar venta a Ana Torres' }));
    expect(screen.queryByRole('dialog', { name: 'Acciones de Ana Torres' })).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: 'Registrar venta' })).toBeInTheDocument();
  });
});
