import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaBranches, MetaSettings } from '../src/features/meta/useMeta';
import { authed, ME_ADMIN, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const NOW = new Date().toISOString();
const TOKEN = 'EAAGm0PX4ZCpsBAmall0123456789abcdef';
const settings: MetaSettings = { configured: true, available: true, dataset_id: '1843602649897601', waba_id: '846949441288299', messaging_dataset_id: '1679063053673775', token_last4: 'cdef', grace_minutes: 30, test_event_code: null, enabled: true, last_error: null, last_check_at: NOW, counts: {} };

const branches = (): MetaBranches => ({
  configured: true,
  available: true,
  branches: [
    { id: 'def', name: 'Jakilu Academy', is_default: true, status: 'active', dataset_id: '1843602649897601', token_last4: 'cdef', test_event_code: null, last_error: null, last_check_at: NOW, departments: 2, events: { pending: 0, attention: 0 } },
    { id: 'mall', name: 'Sucursal Mall Plaza', is_default: false, status: 'active', dataset_id: '1679063053', token_last4: 'wxyz', test_event_code: null, last_error: 'Meta rechazó las credenciales: token vencido', last_check_at: NOW, departments: 0, events: { pending: 3, attention: 0 } },
  ],
  connections: [
    { id: 'c1', name: 'Cate', provider: 'waha', status: 'active', branch_id: 'def', waba_id: null, waba_editable: true, messaging_dataset_id: null, error: null, checked_at: null },
    { id: 'c2', name: 'Oficial', provider: 'meta_cloud', status: 'active', branch_id: 'def', waba_id: '100100100100100', waba_editable: false, messaging_dataset_id: '300300300300300', error: null, checked_at: NOW },
  ],
  departments: [{ id: 'q1', name: 'AC/ Oficios', branch_id: 'def' }, { id: 'q2', name: 'AC/ Belleza', branch_id: 'def' }],
});

interface World { data: MetaBranches; calls: Array<{ method: string; path: string; body: unknown }> }
const world = (): World => ({ data: branches(), calls: [] });

function server(w: World): Record<string, Handler> {
  const rec = (c: Call) => w.calls.push({ method: c.method, path: c.path, body: c.body });
  const done = (c: Call) => { rec(c); return { body: w.data }; };
  return {
    ...authed(ME_ADMIN),
    'GET /meta/settings': () => ({ body: settings }),
    'GET /meta/events': () => ({ body: { items: [], next_cursor: null } }),
    'GET /meta/branches': () => ({ body: w.data }),
    'POST /meta/branches': done,
    'PATCH /meta/branches/mall': done,
    'POST /meta/branches/mall/test': (c) => { rec(c); return { body: { ok: false, checks: [{ label: 'Pixel', ok: false, detail: 'token vencido' }] } }; },
    'PUT /meta/departments/q2/branch': done,
    'PUT /meta/connections/c1': done,
    'DELETE /meta/connections/c2': done,
    // Lo demás de la pantalla de Conexiones
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /queues': () => ({ body: { items: [] } }),
  };
}

describe('Configuración › API de Conversiones con sucursales (ADR-90)', () => {
  it('una tarjeta por sucursal con su pixel, su mensajería y su estado; el detalle se despliega y la mensajería de los números solo se lee', async () => {
    mockApi(server(world()));
    renderApp('/settings/meta');
    const list = within(await screen.findByRole('region', { name: 'Sucursales conectadas' }));
    const main = within(list.getByRole('listitem', { name: 'Jakilu Academy' }));
    expect(main.getByText('Por omisión')).toBeInTheDocument();
    expect(main.getByText('2 departamentos')).toBeInTheDocument();
    expect(main.getByText(/Pixel 1843602649897601 · 2 datasets de mensajes · token comprobado hoy/)).toBeInTheDocument();
    expect(main.getByRole('img', { name: 'Conectada' })).toBeInTheDocument();
    const mall = within(list.getByRole('listitem', { name: 'Sucursal Mall Plaza' }));
    expect(mall.getByText('Requiere reconectar')).toBeInTheDocument();
    expect(mall.getByText(/Pixel 1679063053 · mensajería sin configurar · eventos en espera/)).toBeInTheDocument();

    expect(screen.queryByRole('region', { name: 'Conexión con Meta' })).toBeNull();
    await userEvent.click(main.getByRole('button', { name: /Ver pixel y mensajería/ }));
    expect(main.getByRole('region', { name: 'Conexión con Meta' })).toBeInTheDocument();
    const numbers = within(main.getByRole('list', { name: 'Números de Jakilu Academy' }));
    expect(numbers.getByText('Oficial')).toBeInTheDocument();
    expect(numbers.queryByRole('textbox')).toBeNull();
    expect(main.getByRole('link', { name: 'Cambiar en Conexiones' })).toHaveAttribute('href', '/settings/connections#mensajeria');
  });

  it('agregar una sucursal manda nombre, pixel y token, y el token no queda en pantalla', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/settings/meta');
    await userEvent.click(await screen.findByRole('button', { name: '+ Agregar sucursal' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Agregar sucursal' }));
    await userEvent.click(dialog.getByRole('button', { name: 'Agregar sucursal' }));
    expect(w.calls).toHaveLength(0);
    await userEvent.type(dialog.getByLabelText('Nombre de la sucursal'), 'Norte');
    await userEvent.type(dialog.getByLabelText('Identificador del dataset (pixel)'), '999900001111222');
    await userEvent.type(dialog.getByLabelText('Token de acceso'), TOKEN);
    await userEvent.click(dialog.getByRole('button', { name: 'Agregar sucursal' }));
    await waitFor(() => expect(w.calls).toEqual([{ method: 'POST', path: '/meta/branches', body: { name: 'Norte', dataset_id: '999900001111222', access_token: TOKEN, test_event_code: null } }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it('«Probar» dice qué falló, el menú desactiva y cada departamento elige su pixel', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/settings/meta');
    const mall = within(await screen.findByRole('listitem', { name: 'Sucursal Mall Plaza' }));
    await userEvent.click(mall.getByRole('button', { name: 'Probar Sucursal Mall Plaza' }));
    expect(await mall.findByText(/✗ Pixel: token vencido/)).toBeInTheDocument();
    await userEvent.click(mall.getByRole('button', { name: 'Más acciones de Sucursal Mall Plaza' }));
    await userEvent.click(mall.getByRole('menuitem', { name: 'Desactivar' }));
    await waitFor(() => expect(w.calls.at(-1)).toEqual({ method: 'PATCH', path: '/meta/branches/mall', body: { status: 'inactive' } }));
    await userEvent.selectOptions(screen.getByLabelText('Pixel de AC/ Belleza'), 'mall');
    await waitFor(() => expect(w.calls.at(-1)).toEqual({ method: 'PUT', path: '/meta/departments/q2/branch', body: { branch_id: 'mall' } }));
  });
});

describe('Configuración › Conexiones · mensajería por número (ADR-90)', () => {
  it('un número por QR pide su cuenta y la manda con su sucursal; el oficial no deja escribirla y puede volver a la de la empresa', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/settings/connections');
    const section = within(await screen.findByRole('region', { name: 'Mensajería de Meta por número' }));
    const qr = within(section.getByRole('listitem', { name: 'Cate' }));
    await userEvent.click(qr.getByRole('button', { name: 'Guardar la mensajería de Cate' }));
    expect(qr.getByText('El identificador de la cuenta son solo dígitos')).toBeInTheDocument();
    await userEvent.type(qr.getByLabelText('Cuenta de WhatsApp Business (ID)'), '200200200200200');
    await userEvent.selectOptions(qr.getByLabelText('Sucursal (con qué token se envía)'), 'mall');
    await userEvent.click(qr.getByRole('button', { name: 'Guardar la mensajería de Cate' }));
    await waitFor(() => expect(w.calls.at(-1)).toEqual({ method: 'PUT', path: '/meta/connections/c1', body: { branch_id: 'mall', waba_id: '200200200200200' } }));

    const official = within(section.getByRole('listitem', { name: 'Oficial' }));
    expect(official.queryByLabelText('Cuenta de WhatsApp Business (ID)')).toBeNull();
    await userEvent.click(official.getByRole('button', { name: 'Usar la cuenta de la empresa en Oficial' }));
    await waitFor(() => expect(w.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/meta/connections/c2' }));
  });
});
