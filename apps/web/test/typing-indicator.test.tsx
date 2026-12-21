// v34 — Indicador de escribiendo (solo WhatsApp por QR; el servidor decide si corresponde, aquí no se sabe el canal).
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, Conversation, ConversationList, InboxOptions } from '../src/lib/types';
import { authed, ME_ADVISOR, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';
import { lastSocket, sockets } from './fake-socket';

beforeEach(() => {
  vi.unstubAllGlobals();
  resetWorld();
  sockets.length = 0;
});

const NOW = new Date().toISOString();
const conv = (over: Partial<Conversation> = {}): Conversation =>
  ({
    id: 'c1',
    status: 'working',
    unread_count: 0,
    last_message_at: NOW,
    last_inbound_at: NOW,
    assigned_at: NOW,
    closed_at: null,
    created_at: NOW,
    contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' },
    owner: { id: 'u2', name: 'Luis Navas' },
    participants: [],
    my_access: 'owner',
    queue: null,
    channel: { id: 'ch1', name: 'Chip WhatsApp', kind: 'qr', session: 'open' },
    tags: [],
    last_message: { direction: 'in', kind: 'text', preview: 'Hola', status: 'received', at: NOW },
    window: { open: true, expires_at: null },
    can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false },
    sla: null,
    ...over,
  }) as Conversation;
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: 'Hola', media: null, extra: null, reaction: null, status: 'received', error: null, sent_at: NOW, delivered_at: null, read_at: null, is_note: false, template: null, attachment: null, ...over,
});
const OPTIONS: InboxOptions = { queues: [], channels: [{ id: 'ch1', name: 'Chip WhatsApp', state: 'active' }], owners: [], tags: [] };

function server(c: Conversation, posts: Array<{ path: string; body: unknown }> = []): Record<string, Handler> {
  return {
    ...authed(ME_ADVISOR),
    'GET /conversations': () => ({ body: { items: [c], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: OPTIONS }),
    'GET /conversations/c1': () => ({ body: c }),
    'GET /conversations/c1/messages': () => ({ body: { items: [msg()], next_cursor: null } }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [] } }),
    'POST /conversations/c1/messages': (call: Call) => {
      posts.push({ path: '/conversations/c1/messages', body: call.body });
      return { status: 201, body: { ...msg({ id: `out-${posts.length}` }), direction: 'out', sender_type: 'human', author: { id: 'u2', name: 'Luis Navas' }, text: (call.body as { text: string }).text, status: 'sent' } };
    },
  };
}

const live = async (): Promise<void> => {
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  lastSocket().fire('connect');
};

describe('Indicador de escribiendo (v34)', () => {
  it('escribir en el redactor avisa «composing» y, a los 4 s de no tocarlo, avisa «paused»', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    const box = await screen.findByRole('textbox', { name: 'Mensaje' });
    await userEvent.type(box, 'Hola', { delay: null });
    await waitFor(() => expect(lastSocket().emitted.filter((e) => e.event === 'typing')).not.toHaveLength(0));
    const typing = () => lastSocket().emitted.filter((e) => e.event === 'typing');
    expect(typing().at(-1)).toEqual({ event: 'typing', payload: { conversation_id: 'c1', composing: true } });
    const before = typing().length;
    vi.advanceTimersByTime(4_100);
    await waitFor(() => expect(typing().length).toBeGreaterThan(before));
    expect(typing().at(-1)).toEqual({ event: 'typing', payload: { conversation_id: 'c1', composing: false } });
    vi.useRealTimers();
  });

  it('vaciar el cuadro avisa «paused» de inmediato', async () => {
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    const box = await screen.findByRole('textbox', { name: 'Mensaje' });
    await userEvent.type(box, 'Hola');
    await waitFor(() => expect(lastSocket().emitted.some((e) => e.event === 'typing' && (e.payload as { composing: boolean }).composing)).toBe(true));
    await userEvent.clear(box);
    await waitFor(() => expect(lastSocket().emitted.at(-1)).toEqual({ event: 'typing', payload: { conversation_id: 'c1', composing: false } }));
  });

  it('en una nota interna no se avisa nada (no es un mensaje al cliente)', async () => {
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    await screen.findByRole('textbox', { name: 'Mensaje' }); // ya montado y conectado: lo que haya avisado el montaje no cuenta
    lastSocket().emitted.length = 0;
    await userEvent.click(await screen.findByRole('button', { name: 'Nota interna' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Nota interna' }), 'Prefiere la tarde');
    expect(lastSocket().emitted.some((e) => e.event === 'typing')).toBe(false);
  });

  it('cuando el contacto escribe, la cabecera dice «Escribiendo…» en vez del teléfono y el canal; al pausar, vuelve a lo de siempre', async () => {
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    expect(await screen.findByText(/\+593984217730/)).toBeInTheDocument();
    lastSocket().fire('conversation.typing', { data: { conversation_id: 'c1', composing: true } });
    expect(await screen.findByText('Escribiendo…')).toBeInTheDocument();
    expect(screen.queryByText(/\+593984217730/)).not.toBeInTheDocument();
    lastSocket().fire('conversation.typing', { data: { conversation_id: 'c1', composing: false } });
    await waitFor(() => expect(screen.queryByText('Escribiendo…')).not.toBeInTheDocument());
    expect(await screen.findByText(/\+593984217730/)).toBeInTheDocument();
  });

  it('un aviso de OTRA conversación no enciende el indicador', async () => {
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    lastSocket().fire('conversation.typing', { data: { conversation_id: 'c2', composing: true } });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Escribiendo…')).not.toBeInTheDocument();
  });

  it('al caerse la conexión se apaga el indicador (pudo perderse el aviso de que paró)', async () => {
    mockApi(server(conv()));
    renderApp('/inbox/c1');
    await live();
    lastSocket().fire('conversation.typing', { data: { conversation_id: 'c1', composing: true } });
    expect(await screen.findByText('Escribiendo…')).toBeInTheDocument();
    lastSocket().fire('disconnect', 'transport close');
    await waitFor(() => expect(screen.queryByText('Escribiendo…')).not.toBeInTheDocument());
  });
});
