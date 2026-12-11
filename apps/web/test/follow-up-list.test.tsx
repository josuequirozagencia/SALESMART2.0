import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rowChip } from '../src/features/inbox/followUpFormat';
import { activeFilterCount, DEFAULT_INBOX_FILTERS } from '../src/features/inbox/useInbox';
import type { Conversation, FollowUpMark } from '../src/lib/types';
import { authed, ME_ADVISOR, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';

// ADR-87 · Fase 3 — la marca del seguimiento con IA en la fila de la lista y sus filtros.

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number): string => new Date(Date.now() + ms).toISOString();
const mark = (over: Partial<FollowUpMark> = {}): FollowUpMark => ({ status: 'active', step: 2, total: 3, next_send_at: ahead(HOUR), silence_kind: 'stopped_replying', replied_step: null, replied_at: null, recovered: false, ...over });

describe('rowChip', () => {
  const now = Date.now();
  it('en curso y en pausa dicen el paso; el teléfono usa un texto más corto y la etiqueta accesible lo dice completo', () => {
    expect(rowChip(mark(), now, false)).toMatchObject({ kind: 'accent', text: 'Seguimiento 2/3' });
    expect(rowChip(mark(), now, true)).toMatchObject({ kind: 'accent', text: 'IA 2/3' });
    expect(rowChip(mark(), now, false)!.label).toContain('paso 2 de 3');
    expect(rowChip(mark({ status: 'paused', next_send_at: null }), now, false)).toMatchObject({ kind: 'warn', text: 'Seguimiento en pausa 2/3' });
    expect(rowChip(mark({ status: 'paused', next_send_at: null }), now, true)!.text).toBe('IA en pausa 2/3');
  });
  it('terminar sin respuesta se marca mientras sea la cadena vigente; «respondió» solo 48 h; lo cancelado y lo que no existe, nada', () => {
    expect(rowChip(mark({ status: 'finished_no_reply', step: 3 }), now, false)).toMatchObject({ kind: 'muted', text: 'Seguimiento sin respuesta' });
    expect(rowChip(mark({ status: 'replied', step: 2, replied_step: 2, replied_at: ago(2 * HOUR) }), now, false)).toMatchObject({ kind: 'ok', text: 'Respondió al paso 2' });
    expect(rowChip(mark({ status: 'replied', step: 2, replied_step: 2, replied_at: ago(72 * HOUR) }), now, false)).toBeNull();
    expect(rowChip(mark({ status: 'cancelled' }), now, false)).toBeNull();
    expect(rowChip(null, now, false)).toBeNull();
    expect(rowChip(undefined, now, true)).toBeNull();
  });
});

describe('filtros del seguimiento: cuenta', () => {
  it('cada filtro del seguimiento suma uno', () => {
    expect(activeFilterCount(DEFAULT_INBOX_FILTERS)).toBe(0);
    expect(activeFilterCount({ ...DEFAULT_INBOX_FILTERS, followUp: 'any', followUpStep: '2', followUpSilence: 'never_replied' })).toBe(3);
  });
});

const conv = (id: string, name: string, follow_up: FollowUpMark | null): Conversation => ({
  id, status: 'working', unread_count: 0, last_message_at: ago(5 * MIN), last_inbound_at: ago(HOUR), assigned_at: ago(2 * HOUR), closed_at: null, created_at: ago(3 * HOUR),
  contact: { id: `k-${id}`, name, phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
  last_message: { direction: 'out', kind: 'text', preview: '¿Te agendo?', status: 'sent', at: ago(5 * MIN) },
  window: { open: true, expires_at: ahead(20 * HOUR) },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false }, sla: null, follow_up, ...(follow_up === undefined ? {} : {}),
});

function server(items: Conversation[], seen: Call[]): Record<string, Handler> {
  return {
    ...authed(ME_ADVISOR),
    'GET /conversations': (call) => {
      seen.push(call);
      const f = call.query.get('follow_up');
      const out = f === 'any' ? items.filter((c) => c.follow_up && (c.follow_up.status === 'active' || c.follow_up.status === 'paused')) : items;
      return { body: { items: out, next_cursor: null, counts: { working: out.length, pending: 0, closed: 0, unread: 0 } } };
    },
    'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
  };
}

describe('Inbox · la lista muestra el seguimiento y lo filtra', () => {
  it('cada fila con seguimiento lleva su chip (ícono y texto) y se lee completo en la etiqueta del enlace; las demás, nada', async () => {
    const seen: Call[] = [];
    mockApi(server([conv('c1', 'Ana Torres', mark()), conv('c2', 'Beto Luna', null), conv('c3', 'Carla Vera', mark({ status: 'replied', step: 2, replied_step: 2, replied_at: ago(HOUR) }))], seen));
    renderApp('/inbox');
    const ana = await screen.findByRole('link', { name: /Ana Torres/ });
    expect(ana).toHaveAccessibleName(/Seguimiento con IA en curso: paso 2 de 3/);
    expect(within(ana).getByText('Seguimiento 2/3')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Carla Vera/ })).toHaveAccessibleName(/respondió al paso 2/);
    expect(within(screen.getByRole('link', { name: /Beto Luna/ })).queryByText(/Seguimiento|Respondió/)).not.toBeInTheDocument();
  });

  it('«Con seguimiento» y los selectores piden al servidor lo que corresponde y el conteo de filtros activos sube', async () => {
    const seen: Call[] = [];
    mockApi(server([conv('c1', 'Ana Torres', mark()), conv('c2', 'Beto Luna', null)], seen));
    renderApp('/inbox');
    await screen.findByRole('link', { name: /Ana Torres/ });
    await userEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Con seguimiento' }));
    await waitFor(() => expect(seen.at(-1)!.query.get('follow_up')).toBe('any'));
    await waitFor(() => expect(screen.queryByRole('link', { name: /Beto Luna/ })).not.toBeInTheDocument());
    // con un filtro de seguimiento puesto aparecen el paso y el silencio
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Paso del seguimiento' }), '2');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Silencio del cliente' }), 'never_replied');
    await waitFor(() => expect(seen.at(-1)!.query.get('follow_up_step')).toBe('2'));
    expect(seen.at(-1)!.query.get('follow_up_silence')).toBe('never_replied');
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
    await waitFor(() => expect(seen.at(-1)!.query.get('follow_up')).toBeNull());
    expect(seen.at(-1)!.query.get('follow_up_step')).toBeNull();
  });

  it('el selector «Seguimiento con IA» ofrece cada estado', async () => {
    const seen: Call[] = [];
    mockApi(server([conv('c1', 'Ana Torres', mark())], seen));
    renderApp('/inbox');
    await screen.findByRole('link', { name: /Ana Torres/ });
    await userEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    const select = await screen.findByRole('combobox', { name: 'Seguimiento con IA' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Todas', 'Con seguimiento (en curso o en pausa)', 'En curso', 'En pausa', 'Terminó sin respuesta', 'Respondió']);
    await userEvent.selectOptions(select, 'finished_no_reply');
    await waitFor(() => expect(seen.at(-1)!.query.get('follow_up')).toBe('finished_no_reply'));
  });
});
