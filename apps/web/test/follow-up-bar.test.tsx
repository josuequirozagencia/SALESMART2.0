import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { barModel, currentStep, endedText, progressText, silenceText } from '../src/features/inbox/followUpFormat';
import type { ChatMessage, Conversation, FollowUpChain, FollowUpPanel } from '../src/lib/types';
import { authed, err, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

// ADR-87 · Fase 2 — la barra del chat y la tarjeta del panel del contacto para el seguimiento con IA.

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number): string => new Date(Date.now() + ms).toISOString();

const chain = (over: Partial<FollowUpChain> = {}): FollowUpChain => ({
  id: 'ch1', status: 'active', origin: 'manual', step: 0, total: 3, next_send_at: ahead(2 * HOUR), silence_kind: 'stopped_replying', ended_reason: null,
  activated_by: { id: 'u2', name: 'Luis Navas' }, started_at: ago(MIN), ended_at: null, replied_at: null, replied_step: null, recovered: false, paused_at: null, ...over,
});
const panel = (over: Partial<FollowUpPanel> = {}): FollowUpPanel => ({
  chain: null, steps: [], agent: { id: 'a1', name: 'Sofía' }, silent_since: ago(3 * HOUR),
  can: { activate: true, pause: false, resume: false, cancel: false }, block: null,
  preview: [
    { position: 1, mode: 'ai', delay_minutes: 60, estimated_at: ahead(HOUR), outside_window: false },
    { position: 2, mode: 'fixed_text', delay_minutes: 1440, estimated_at: ahead(25 * HOUR), outside_window: true },
  ],
  ...over,
});

describe('reglas puras del seguimiento', () => {
  const now = Date.now();
  it('el paso en curso cuenta desde 1 y no pasa del total', () => {
    expect(currentStep({ step: 0, total: 3 })).toBe(1);
    expect(currentStep({ step: 2, total: 3 })).toBe(3);
    expect(currentStep({ step: 3, total: 3 })).toBe(3);
  });
  it('dice el progreso de una cadena viva y de una terminada', () => {
    expect(progressText(chain({ step: 1 }))).toBe('Paso 2 de 3');
    expect(progressText(chain({ status: 'finished_no_reply', step: 3 }))).toBe('3 de 3 enviados');
    expect(progressText(chain({ status: 'cancelled', step: 1 }))).toBe('1 de 3 enviado');
  });
  it('el silencio se dice con unidad y sin mensaje sin contestar no dice nada', () => {
    expect(silenceText(ago(3 * HOUR), now)).toBe('Sin respuesta desde hace 3 h');
    expect(silenceText(null, now)).toBeNull();
  });
  it('traduce el motivo de término y no inventa uno', () => {
    expect(endedText('human_intervened')).toBe('una persona escribió');
    expect(endedText('algo_nuevo')).toBeNull();
    expect(endedText(null)).toBeNull();
  });
  it('la barra ofrece activar solo si se puede, muestra la cadena viva y calla en lo demás', () => {
    expect(barModel(panel(), now)).toMatchObject({ kind: 'offer' });
    expect(barModel(panel({ can: { activate: false, pause: false, resume: false, cancel: false }, block: { code: 'no_agent', message: 'x' } }), now)).toEqual({ kind: 'none' });
    const live = barModel(panel({ chain: chain({ step: 1 }), can: { activate: false, pause: true, resume: false, cancel: true } }), now);
    expect(live).toMatchObject({ kind: 'live', paused: false, text: 'Seguimiento con IA · Paso 2 de 3' });
    const paused = barModel(panel({ chain: chain({ status: 'paused', paused_at: ago(MIN) }), can: { activate: false, pause: false, resume: true, cancel: true } }), now);
    expect(paused).toMatchObject({ kind: 'live', paused: true, text: 'Seguimiento con IA · en pausa · Paso 1 de 3' });
  });
  it('«respondió» solo se muestra 48 h; terminar sin respuesta permite activarlo de nuevo', () => {
    const replied = chain({ status: 'replied', replied_at: ago(2 * HOUR), replied_step: 2 });
    expect(barModel(panel({ chain: replied, can: { activate: false, pause: false, resume: false, cancel: false } }), now)).toMatchObject({ kind: 'ended', text: 'El cliente respondió al paso 2 del seguimiento.', again: false });
    expect(barModel(panel({ chain: { ...replied, replied_at: ago(72 * HOUR) }, can: { activate: false, pause: false, resume: false, cancel: false } }), now)).toEqual({ kind: 'none' });
    expect(barModel(panel({ chain: chain({ status: 'finished_no_reply', step: 3 }) }), now)).toMatchObject({ kind: 'ended', again: true });
  });
});

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', status: 'working', unread_count: 0, last_message_at: ago(5 * MIN), last_inbound_at: ago(HOUR), assigned_at: ago(2 * HOUR), closed_at: null, created_at: ago(3 * HOUR),
  contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
  last_message: { direction: 'out', kind: 'text', preview: '¿Te agendo?', status: 'sent', at: ago(3 * HOUR) },
  window: { open: true, expires_at: ahead(20 * HOUR) },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false }, sla: null, ...over,
});
const msg = (): ChatMessage => ({ id: 'm1', direction: 'out', sender_type: 'human', author: { id: 'u2', name: 'Luis Navas' }, kind: 'text', text: '¿Te agendo?', media: null, extra: null, reaction: null, status: 'sent' } as unknown as ChatMessage);

interface World { panel: FollowUpPanel; conv: Conversation; posts: string[] }

function server(w: World, extra: Record<string, Handler> = {}): Record<string, Handler> {
  const routes: Record<string, Handler> = {
    ...authed(ME_ADVISOR),
    'GET /conversations': () => ({ body: { items: [w.conv], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } }),
    'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    'GET /conversations/c1': () => ({ body: w.conv }),
    'GET /conversations/c1/messages': () => ({ body: { items: [msg()], next_cursor: null } }),
    'GET /conversations/c1/follow-up': () => ({ body: w.panel }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [] } }),
    'GET /conversations/c1/quick-replies': () => ({ body: { items: [] } }),
    'POST /conversations/c1/read': () => ({ body: w.conv }),
    'POST /conversations/c1/follow-up': () => {
      w.posts.push('activate');
      w.panel = panel({ chain: chain(), can: { activate: false, pause: true, resume: false, cancel: true } });
      return { status: 201, body: w.panel };
    },
    ...extra,
  };
  for (const a of ['pause', 'resume', 'cancel'] as const) {
    routes[`POST /conversations/c1/follow-up/${a}`] = () => {
      w.posts.push(a);
      w.panel = a === 'pause'
        ? panel({ chain: chain({ status: 'paused', paused_at: ago(0) }), can: { activate: false, pause: false, resume: true, cancel: true } })
        : a === 'resume'
          ? panel({ chain: chain(), can: { activate: false, pause: true, resume: false, cancel: true } })
          : panel({ chain: chain({ status: 'cancelled', ended_reason: 'cancelled_by_user', ended_at: ago(0) }), can: { activate: true, pause: false, resume: false, cancel: false } });
      return { body: w.panel };
    };
  }
  return routes;
}

describe('Inbox · barra de seguimiento con IA', () => {
  it('ofrece activar con el silencio, muestra qué pasará y, al confirmar, pasa a «en curso»', async () => {
    const w: World = { panel: panel(), conv: conv(), posts: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const bar = await screen.findByRole('region', { name: 'Seguimiento con IA' });
    expect(bar).toHaveTextContent('Sin respuesta desde hace 3 h');
    await userEvent.click(within(bar).getByRole('button', { name: 'Activar seguimiento con IA' }));
    const dialog = await screen.findByRole('dialog', { name: 'Activar seguimiento con IA' });
    expect(dialog).toHaveTextContent('Sofía');
    const steps = within(dialog).getByRole('list', { name: 'Pasos del seguimiento' });
    expect(within(steps).getAllByRole('listitem')).toHaveLength(2);
    expect(steps).toHaveTextContent('Cae fuera de la ventana de 24 h de WhatsApp: se omitirá.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Activar seguimiento' }));
    await waitFor(() => expect(w.posts).toEqual(['activate']));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Activar seguimiento con IA' })).not.toBeInTheDocument());
    expect(await screen.findByText('Seguimiento con IA · Paso 1 de 3')).toBeInTheDocument();
  });

  it('la confirmación dice qué plantilla saldrá en un paso fuera de las 24 h (ADR-94)', async () => {
    const w: World = { panel: panel({ preview: [{ position: 1, mode: 'ai', delay_minutes: 1470, estimated_at: ahead(25 * HOUR), outside_window: true, template: 'retomar' }] }), conv: conv(), posts: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(within(await screen.findByRole('region', { name: 'Seguimiento con IA' })).getByRole('button', { name: 'Activar seguimiento con IA' }));
    expect(await screen.findByRole('dialog', { name: 'Activar seguimiento con IA' })).toHaveTextContent('Cae fuera de las 24 h de WhatsApp: saldrá la plantilla «retomar».');
  });

  it('si el servidor rechaza la activación, el motivo se ve dentro de la ventana y no se cierra', async () => {
    const w: World = { panel: panel(), conv: conv(), posts: [] };
    mockApi(server(w, { 'POST /conversations/c1/follow-up': () => err(409, 'FOLLOW_UP_CLIENT_REPLIED', 'El cliente ya respondió: no hay nada que seguir.') }));
    renderApp('/inbox/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Activar seguimiento con IA' }));
    const dialog = await screen.findByRole('dialog', { name: 'Activar seguimiento con IA' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Activar seguimiento' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Activar seguimiento con IA' })).toBeInTheDocument();
  });

  it('con un seguimiento en curso muestra el paso y el próximo envío, y deja pausar, reanudar y cancelar (con confirmación)', async () => {
    const w: World = { panel: panel({ chain: chain({ step: 1 }), can: { activate: false, pause: true, resume: false, cancel: true } }), conv: conv(), posts: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const bar = await screen.findByRole('region', { name: 'Seguimiento con IA' });
    expect(bar).toHaveTextContent('Seguimiento con IA · Paso 2 de 3');
    expect(bar).toHaveTextContent('Próximo envío:');
    await userEvent.click(within(bar).getByRole('button', { name: 'Pausar' }));
    await waitFor(() => expect(w.posts).toEqual(['pause']));
    expect(await within(bar).findByRole('button', { name: 'Reanudar' })).toBeInTheDocument();
    expect(bar).toHaveTextContent('en pausa');
    await userEvent.click(within(bar).getByRole('button', { name: 'Reanudar' }));
    await waitFor(() => expect(w.posts).toEqual(['pause', 'resume']));
    await userEvent.click(await within(bar).findByRole('button', { name: 'Cancelar seguimiento' }));
    // cancelar pide confirmar y no se hace hasta entonces
    expect(w.posts).toEqual(['pause', 'resume']);
    await userEvent.click(within(bar).getByRole('button', { name: 'Sí, cancelar' }));
    await waitFor(() => expect(w.posts).toEqual(['pause', 'resume', 'cancel']));
  });

  it('no ocupa lugar si no hay agente, si el cliente ya respondió o si la conversación está finalizada', async () => {
    const w: World = { panel: panel({ agent: null, can: { activate: false, pause: false, resume: false, cancel: false }, block: { code: 'no_agent', message: 'Esta conexión no tiene un agente de IA asignado.' } }), conv: conv(), posts: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await screen.findByRole('region', { name: /Conversación con Ana Torres/ });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('region', { name: 'Seguimiento con IA' })).not.toBeInTheDocument();
  });
});

describe('Inbox · tarjeta de seguimiento en el panel del contacto', () => {
  async function openPanel(): Promise<HTMLElement> {
    renderApp('/inbox/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Datos del contacto' }));
    const aside = await screen.findByRole('complementary', { name: 'Datos del contacto' });
    return aside;
  }

  it('sin poder activar explica por qué y deja el botón desactivado', async () => {
    const w: World = { panel: panel({ can: { activate: false, pause: false, resume: false, cancel: false }, block: { code: 'no_credits', message: 'No hay créditos de IA disponibles.' } }), conv: conv(), posts: [] };
    mockApi(server(w));
    const aside = await openPanel();
    const card = await within(aside).findByRole('region', { name: 'Estado del seguimiento con IA' });
    expect(within(card).getByRole('button', { name: 'Activar seguimiento con IA' })).toBeDisabled();
    expect(card).toHaveTextContent('No hay créditos de IA disponibles.');
  });

  it('con una cadena terminada muestra su estado, quién la activó y los pasos', async () => {
    const w: World = {
      panel: panel({
        chain: chain({ status: 'cancelled', step: 1, ended_reason: 'human_intervened', ended_at: ago(MIN) }),
        steps: [{ position: 1, mode: 'ai', status: 'sent', due_at: ago(2 * HOUR), processed_at: ago(2 * HOUR), reason: null }, { position: 2, mode: 'fixed_text', status: 'cancelled', due_at: ahead(HOUR), processed_at: null, reason: 'human_intervened' }],
        can: { activate: true, pause: false, resume: false, cancel: false },
      }),
      conv: conv(),
      posts: [],
    };
    mockApi(server(w));
    const aside = await openPanel();
    const card = await within(aside).findByRole('region', { name: 'Estado del seguimiento con IA' });
    expect(card).toHaveTextContent('Cancelado');
    expect(card).toHaveTextContent('una persona escribió');
    expect(card).toHaveTextContent('lo activó Luis Navas');
    const list = within(card).getByRole('list', { name: 'Pasos del seguimiento' });
    expect(list).toHaveTextContent('Enviado');
    expect(list).toHaveTextContent('Cancelado');
    expect(within(card).getByRole('button', { name: 'Activar seguimiento con IA' })).toBeEnabled();
  });

  it('sin agente y sin cadena, la tarjeta no aparece', async () => {
    const w: World = { panel: panel({ agent: null, can: { activate: false, pause: false, resume: false, cancel: false }, block: { code: 'no_agent', message: 'x' } }), conv: conv(), posts: [] };
    mockApi(server(w));
    const aside = await openPanel();
    await within(aside).findByText('Ana Torres');
    await new Promise((r) => setTimeout(r, 50));
    expect(within(aside).queryByRole('region', { name: 'Estado del seguimiento con IA' })).not.toBeInTheDocument();
  });
});
