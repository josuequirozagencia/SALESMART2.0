// ADR-102 · entrega 1a-2 en la web: filtro y columna en Contactos, marca en el Inbox y el tablero, aviso en la campana y disparador en Automatizaciones.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogOf, DEFAULT_COLUMNS, normalizeColumns } from '../src/features/contacts/columns';
import { NO_DATE } from '../src/features/contacts/contactDates';
import { filtersFromParams, filtersToParams } from '../src/features/contacts/contactUrl';
import { FilterBar } from '../src/features/contacts/FilterBar';
import { QualifiedBadge } from '../src/features/contacts/QualifiedBadge';
import { NO_CONTACT_FILTERS, contactsQuery, hasFilters, type ContactFilters } from '../src/features/contacts/useContacts';
import type { AppNotification, Conversation, NotificationPage } from '../src/lib/types';
import { authed, ME_ADMIN, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const NOW = new Date().toISOString();
const Q = { interest: 'Curso de barbería', wants_schedule: true, wants_price: true };

describe('Contactos: filtro de calificación', () => {
  it('viaja a la consulta y a la dirección de la página; lo que no se entiende o se contradice se ignora', () => {
    const f: ContactFilters = { ...NO_CONTACT_FILTERS, qualified: 'yes', qualifiedAt: { preset: 'last_7d', from: '', to: '' } };
    expect(hasFilters(f)).toBe(true);
    for (const p of [new URLSearchParams(contactsQuery(f)), filtersToParams(f)]) {
      expect(p.get('qualified')).toBe('yes');
      expect(p.get('qualified_preset')).toBe('last_7d');
    }
    expect(filtersFromParams(filtersToParams(f))).toMatchObject({ qualified: 'yes', qualifiedAt: { preset: 'last_7d' } });
    expect(filtersFromParams(new URLSearchParams('qualified=tal-vez')).qualified).toBe('');
    expect(filtersFromParams(new URLSearchParams('qualified=no&qualified_from=2026-03-01')).qualified).toBe('');
    expect(new URLSearchParams(contactsQuery(NO_CONTACT_FILTERS)).has('qualified')).toBe(false);
  });

  it('el selector cambia el filtro y «Sin calificar» suelta el periodo', async () => {
    const onChange = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (f: ContactFilters): ReactElement => <QueryClientProvider client={qc}><FilterBar filters={f} onChange={onChange} tags={[]} fields={[]} /></QueryClientProvider>;
    const { rerender } = render(ui({ ...NO_CONTACT_FILTERS, qualifiedAt: { preset: 'today', from: '', to: '' } }));
    expect(screen.getByRole('list', { name: 'Filtros activos' })).toHaveTextContent('Calificado: Hoy');
    await userEvent.selectOptions(screen.getByLabelText('Calificación'), 'Sin calificar');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ qualified: 'no', qualifiedAt: NO_DATE }));
    rerender(ui({ ...NO_CONTACT_FILTERS, qualified: 'yes' }));
    expect(screen.getByRole('list', { name: 'Filtros activos' })).toHaveTextContent('Prospectos calificados');
  });

  it('la columna está en el catálogo, no viene puesta y la marca se lee completa', () => {
    const catalog = catalogOf([]);
    expect(DEFAULT_COLUMNS).not.toContain('qualification');
    expect(normalizeColumns(['qualification'], catalog)).toEqual(['name', 'qualification']);
    render(<QualifiedBadge q={Q} />);
    expect(screen.getByText('Calificado').closest('[data-qualified]')).toHaveAttribute('title', 'Prospecto calificado: Curso de barbería (quiere horarios y precios)');
  });
});

const conv = (id: string, name: string, qualification: typeof Q | null): Conversation => ({
  id, status: 'working', unread_count: 0, last_message_at: NOW, last_inbound_at: NOW, assigned_at: NOW, closed_at: null, created_at: NOW,
  contact: { id: `k-${id}`, name, phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
  last_message: { direction: 'in', kind: 'text', preview: '¿Qué horarios hay?', status: 'received', at: NOW },
  window: { open: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false }, sla: null, qualification,
});

describe('Inbox: marca en la fila', () => {
  it('solo la lleva quien está calificado, y se anuncia en el nombre del enlace', async () => {
    mockApi({
      ...authed(ME_ADVISOR),
      'GET /conversations': () => ({ body: { items: [conv('c1', 'Ana Torres', Q), conv('c2', 'Beto Luna', null)], next_cursor: null, counts: { working: 2, pending: 0, closed: 0, unread: 0 } } }),
      'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    });
    renderApp('/inbox');
    const ana = await screen.findByRole('link', { name: /Ana Torres/ });
    expect(ana).toHaveAccessibleName(/prospecto calificado/);
    expect(ana.querySelector('[data-qualified]')).not.toBeNull();
    expect(screen.getByRole('link', { name: /Beto Luna/ }).querySelector('[data-qualified]')).toBeNull();
  });
});

describe('Campana: aviso de prospecto calificado', () => {
  it('dice quién y qué quiere, y lleva a la conversación', async () => {
    const notice = { id: 'n1', type: 'contact_qualified', read_at: null, created_at: NOW, actor: null, excerpt: null, conversation: { id: 'c1', contact: { id: 'k-c1', name: 'Ana Torres' } }, qualification: Q } as unknown as AppNotification;
    mockApi({
      ...authed(ME_ADVISOR),
      'GET /notifications': () => ({ body: { items: [notice], next_cursor: null, unread: 1 } satisfies NotificationPage }),
      'POST /notifications/n1/read': () => ({ body: { id: 'n1', read_at: NOW } }),
      'GET /conversations': () => ({ body: { items: [], next_cursor: null, counts: { working: 0, pending: 0, closed: 0, unread: 0 } } }),
      'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    });
    renderApp('/');
    await userEvent.click(await screen.findByRole('button', { name: 'Avisos (1 sin leer)' }));
    const d = within(await screen.findByRole('dialog', { name: 'Avisos' }));
    const link = await d.findByRole('link', { name: /Prospecto calificado: Ana Torres · Curso de barbería \(quiere horarios y precios\)/ });
    expect(link).toHaveAttribute('href', '/inbox/c1');
  });
});

describe('Automatizaciones: disparador de prospecto calificado', () => {
  it('se elige con «quién lo marcó» y se guarda con la forma exacta', async () => {
    const created: unknown[] = [];
    const server: Record<string, Handler> = {
      ...authed(ME_ADMIN),
      'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }),
      'GET /tags': () => ({ body: { items: [], access: { manage: true } } }),
      'GET /pipelines': () => ({ body: { items: [], access: { manage: true, write: true, view_all: true } } }),
      'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
      'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
      'GET /contacts/owners': () => ({ body: { items: [] } }),
      'GET /appointment-types': () => ({ body: { items: [], limits: { max_types: 50 }, variables: [] } }),
      'GET /agendas': () => ({ body: { items: [], limits: { max_agendas: 50 } } }),
      'GET /automations/settings': () => ({ body: { http_allowed_hosts: [], limits: { max_hosts: 20 } } }),
      'GET /automations': () => ({ body: { items: [], limits: { max_automations: 50 } } }),
      'POST /automations': (c) => { created.push(c.body); return { status: 201, body: { id: 'a1', name: 'x', description: null, status: 'draft', trigger: { type: 'contact_qualified', filter: {} }, conditions: [], actions: [], version: 1, recent: { done: 0, skipped: 0, failed: 0, queued: 0, waiting: 0 }, created_at: NOW, updated_at: NOW } }; },
      'GET /automations/a1/runs': () => ({ body: { items: [], next_cursor: null } }),
    };
    mockApi(server);
    renderApp('/automations/new');
    await userEvent.type(await screen.findByLabelText(/^Nombre/), 'Avisar al equipo');
    await userEvent.selectOptions(screen.getByLabelText('Cuando ocurre'), 'Un contacto queda como prospecto calificado');
    await userEvent.selectOptions(await screen.findByLabelText('Quién lo marcó (opcional)'), 'El agente de IA');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar como borrador' }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ trigger: { type: 'contact_qualified', filter: { by: 'ai' } } });
  });
});
