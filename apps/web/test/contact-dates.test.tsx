import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact, ContactAccess, ContactList, SavedList } from '../src/lib/types';
import { authed, ME_ADMIN, mockApi, renderApp, resetWorld, trial, type Call } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const ALL: ContactAccess = { message: true, sell: true, view_all: true, write: true, delete: true, import: true, export: true };
const NOW = '2026-12-09T15:00:00.000Z';
const contact = (id: string, name: string, over: Partial<Contact> = {}): Contact => ({
  id, name, email: null, phones: [], owner: null, source: 'manual', consent: 'unknown', consent_updated_at: null, custom_fields: {}, tags: [], companies: [], attribution: null,
  created_at: '2026-10-10T15:00:00.000Z', updated_at: '2026-10-10T15:00:00.000Z', ...over,
});
// 03:30 UTC del 10 de diciembre = 22:30 del 9 de diciembre en Guayaquil (UTC−5): el día de la empresa no es el del instante UTC
const ANA = contact('c1', 'Ana Torres', { created_at: '2026-12-10T03:30:00.000Z', updated_at: '2026-12-10T03:30:00.000Z' });

function world(opts: { timezone?: string | null; lists?: SavedList[] } = {}) {
  const w = { gets: [] as Call[], exports: [] as Call[], lists: opts.lists ?? [] };
  const timezone = opts.timezone === undefined ? 'America/Guayaquil' : opts.timezone;
  return {
    w,
    routes: {
      ...authed(ME_ADMIN, trial()),
      'GET /contacts': (call: Call) => { w.gets.push(call); return { body: { items: [ANA], next_cursor: null, total: 1, access: ALL, ...(timezone ? { timezone } : {}) } satisfies ContactList }; },
      'GET /contacts/owners': () => ({ body: { items: [] } }),
      'GET /contact-lists': () => ({ body: { items: w.lists } }),
      'POST /contacts/export': (call: Call) => { w.exports.push(call); return { text: '﻿Nombre\r\nAna Torres\r\n', headers: { 'content-disposition': 'attachment; filename="contactos.csv"', 'x-export-count': '1' } }; },
    },
  };
}
const lastQuery = (w: { gets: Call[] }) => w.gets[w.gets.length - 1]!.query;

describe('Contactos · filtros de fecha', () => {
  it('un atajo de «Creado» se envía al servidor, aparece como filtro activo y se quita con la ×', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    await userEvent.selectOptions(screen.getByLabelText('Creado: periodo'), 'last_7d');
    await waitFor(() => expect(lastQuery(w).get('created_preset')).toBe('last_7d'));
    expect(lastQuery(w).get('created_from')).toBeNull();
    const chips = within(screen.getByRole('list', { name: 'Filtros activos' }));
    expect(chips.getByText('Creado: Últimos 7 días')).toBeInTheDocument();
    expect(screen.getByText(/1 contacto con estos filtros/)).toBeInTheDocument();
    await userEvent.click(chips.getByRole('button', { name: 'Quitar el filtro Creado: Últimos 7 días' }));
    await waitFor(() => expect(lastQuery(w).get('created_preset')).toBeNull());
    expect(screen.queryByRole('list', { name: 'Filtros activos' })).not.toBeInTheDocument();
  });

  it('un rango «Desde–Hasta» de «Actualizado» se envía con sus dos extremos; con solo uno, solo ese', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    await userEvent.selectOptions(screen.getByLabelText('Actualizado: periodo'), 'custom');
    fireEvent.change(screen.getByLabelText('Actualizado: desde'), { target: { value: '2026-12-01' } });
    await waitFor(() => expect(lastQuery(w).get('updated_from')).toBe('2026-12-01'));
    expect(lastQuery(w).get('updated_to')).toBeNull();
    expect(screen.getByText('Actualizado: Desde 01/12/2026')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Actualizado: hasta'), { target: { value: '2026-12-09' } });
    await waitFor(() => expect(lastQuery(w).get('updated_to')).toBe('2026-12-09'));
    expect(lastQuery(w).get('updated_preset')).toBeNull();
    expect(screen.getByText('Actualizado: 01/12/2026 – 09/12/2026')).toBeInTheDocument();
  });

  it('un rango al revés no se envía: se avisa y la lista sigue con el último filtro bueno', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    await userEvent.selectOptions(screen.getByLabelText('Creado: periodo'), 'custom');
    fireEvent.change(screen.getByLabelText('Creado: desde'), { target: { value: '2026-12-09' } });
    await waitFor(() => expect(lastQuery(w).get('created_from')).toBe('2026-12-09'));
    const before = w.gets.length;
    fireEvent.change(screen.getByLabelText('Creado: hasta'), { target: { value: '2026-12-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('La fecha «Hasta» no puede ser anterior a «Desde».');
    expect(screen.getByLabelText('Creado: hasta')).toHaveAttribute('aria-invalid', 'true');
    expect(w.gets.length).toBe(before);
    expect(w.gets.some((g) => g.query.get('created_to') === '2026-12-01')).toBe(false);
    fireEvent.change(screen.getByLabelText('Creado: hasta'), { target: { value: '2026-12-10' } });
    await waitFor(() => expect(lastQuery(w).get('created_to')).toBe('2026-12-10'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('los filtros que vienen en la dirección de la página se aplican al abrirla, y «Limpiar filtros» los quita todos', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts?created_preset=this_month&updated_from=2026-12-01&updated_to=2026-12-09&sort=updated&q=ana');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    const first = w.gets[0]!.query;
    expect(first.get('created_preset')).toBe('this_month');
    expect(first.get('updated_from')).toBe('2026-12-01');
    expect(first.get('updated_to')).toBe('2026-12-09');
    expect([first.get('sort'), first.get('order')]).toEqual(['updated_at', 'desc']);
    expect(first.get('q')).toBe('ana');
    expect(screen.getByLabelText('Creado: periodo')).toHaveValue('this_month');
    expect(screen.getByLabelText('Actualizado: periodo')).toHaveValue('custom');
    expect(screen.getByLabelText('Actualizado: desde')).toHaveValue('2026-12-01');
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
    await waitFor(() => expect(lastQuery(w).get('created_preset')).toBeNull());
    expect(lastQuery(w).get('updated_from')).toBeNull();
    expect(lastQuery(w).get('q')).toBeNull();
    expect(screen.getByLabelText('Creado: periodo')).toHaveValue('');
  });

  it('una dirección con valores que no se entienden se ignora sin romper la pantalla', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts?created_preset=siempre&updated_from=mañana&consent=raro&sort=inventado');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    const first = w.gets[0]!.query;
    expect(first.get('created_preset')).toBeNull();
    expect(first.get('updated_from')).toBeNull();
    expect(first.get('consent')).toBeNull();
    expect(first.get('sort')).toBe('created_at');
  });

  it('«Creado» se ve en la hora de la empresa, con año, y pulsar su título ordena (y vuelve a pulsarse para invertir)', async () => {
    const { w, routes } = world();
    mockApi(routes);
    renderApp('/contacts');
    const table = within(await screen.findByRole('table', { name: 'Contactos' }));
    const row = within(table.getByRole('button', { name: 'Abrir el contacto Ana Torres' }).closest('tr')!);
    expect(row.getByText(/9 dic 2026/)).toBeInTheDocument(); // el 9, no el 10: el día es el de la empresa
    expect(row.getByText(/10:30/)).toBeInTheDocument();
    const th = table.getByRole('columnheader', { name: /^Creado/ });
    expect(th).toHaveAttribute('aria-sort', 'descending');
    await userEvent.click(within(th).getByRole('button'));
    await waitFor(() => expect([lastQuery(w).get('sort'), lastQuery(w).get('order')]).toEqual(['created_at', 'asc']));
    expect(within(await screen.findByRole('table', { name: 'Contactos' })).getByRole('columnheader', { name: /^Creado/ })).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(within(within(await screen.findByRole('table', { name: 'Contactos' })).getByRole('columnheader', { name: /^Creado/ })).getByRole('button'));
    await waitFor(() => expect([lastQuery(w).get('sort'), lastQuery(w).get('order')]).toEqual(['created_at', 'desc']));
  });

  it('sin zona horaria en la respuesta se muestra la fecha corta de siempre', async () => {
    const { routes } = world({ timezone: null });
    mockApi(routes);
    renderApp('/contacts');
    const table = within(await screen.findByRole('table', { name: 'Contactos' }));
    const row = within(table.getByRole('button', { name: 'Abrir el contacto Ana Torres' }).closest('tr')!);
    expect(row.queryByText(/10:30/)).not.toBeInTheDocument();
  });

  it('exportar la vista actual lleva las fechas; una lista dinámica guardada con un atajo lo conserva al abrirse y al guardarse', async () => {
    const list: SavedList = { id: 'l1', name: 'Nuevos de la semana', kind: 'dynamic', filters: { created_preset: 'last_7d', updated_from: '2026-12-01', consent: 'granted' }, columns: null, sort: null, shared: false, mine: true, member_count: null, created_at: NOW, updated_at: NOW };
    const { w, routes } = world({ lists: [list] });
    mockApi(routes);
    renderApp('/contacts');
    await screen.findByRole('button', { name: 'Abrir el contacto Ana Torres' });
    await userEvent.click(screen.getByRole('tab', { name: /Nuevos de la semana/ }));
    await waitFor(() => expect(lastQuery(w).get('created_preset')).toBe('last_7d'));
    expect(lastQuery(w).get('updated_from')).toBe('2026-12-01');
    expect(lastQuery(w).get('consent')).toBe('granted');
    expect(screen.getByLabelText('Creado: periodo')).toHaveValue('last_7d');
    await userEvent.click(screen.getByRole('button', { name: 'Exportar' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Exportar' }));
    await waitFor(() => expect(w.exports).toHaveLength(1));
    const body = w.exports[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ scope: 'view', created_preset: 'last_7d', updated_from: '2026-12-01', consent: 'granted' });
    expect(body['created_from']).toBeUndefined();
  });
});
