import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDrafts, readDraft, restoreText } from '../src/features/inbox/draftStore';
import type { MyProfile } from '../src/features/profile/useMyProfile';
import type { ChatMessage, Conversation, ConversationList, HeldMessage, InboxOptions } from '../src/lib/types';
import { authed, err, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

// ADR-83 — Ventana para editar antes de enviar: la burbuja en espera (cuenta, editar, deshacer, no salió) y el ajuste en «Mi perfil».
beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); clearDrafts(); window.localStorage.clear(); });

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const later = (ms: number): string => new Date(Date.now() + ms).toISOString();

const FULL = { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false, leave: false };
const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', status: 'working', unread_count: 0, last_message_at: ago(5 * MIN), last_inbound_at: ago(HOUR), assigned_at: ago(2 * HOUR), closed_at: null, created_at: ago(3 * HOUR),
  contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }, tags: [],
  last_message: { direction: 'in', kind: 'text', preview: '¿Cuánto cuesta?', status: 'received', at: ago(5 * MIN) },
  window: { open: true, expires_at: later(23 * HOUR) }, can: FULL, sla: null, ...over,
});
const msg = (): ChatMessage => ({
  id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: '¿Cuánto cuesta?', media: null, extra: null, reaction: null, my_reaction: null, status: 'received', error: null, sent_at: ago(10 * MIN), delivered_at: null, read_at: null, is_note: false, template: null, attachment: null,
});
const OPTIONS: InboxOptions = { queues: [], channels: [{ id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }], owners: [], tags: [] };
const held = (over: Partial<HeldMessage> = {}): HeldMessage => ({
  held: true, id: 'h1', text: 'Cuesta $2', reply_to_message_id: null, status: 'waiting', reason: null, send_after: later(30_000), seconds_left: 30, delay_seconds: 30, message_id: null, mine: true, ...over,
});

interface World { items: HeldMessage[]; calls: string[]; alreadySent?: boolean }
function server(w: World, c: Conversation = conv()): Record<string, Handler> {
  const one = (): HeldMessage => w.items[0]!;
  const gone = () => err(409, 'HELD_ALREADY_SENT', 'Ese mensaje ya salió');
  return {
    ...authed(ME_ADVISOR),
    'GET /conversations': () => ({ body: { items: [c], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: OPTIONS }),
    'GET /conversations/c1': () => ({ body: c }),
    'GET /conversations/c1/messages': () => ({ body: { items: [msg()], next_cursor: null } }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [], time_zone: 'America/Guayaquil' } }),
    'GET /conversations/c1/quick-replies': () => ({ body: { items: [] } }),
    'GET /conversations/c1/held': () => ({ body: { items: w.items } }),
    'POST /conversations/c1/messages': (call) => {
      const text = (call.body as { text: string }).text;
      w.items = [held({ text })];
      return { status: 201, body: one() };
    },
    'POST /conversations/c1/held/h1/edit': () => {
      w.calls.push('edit');
      if (w.alreadySent) { w.items = []; return gone(); }
      w.items = [{ ...one(), status: 'editing', seconds_left: 0, reason: null }];
      return { body: one() };
    },
    'PATCH /conversations/c1/held/h1': (call) => {
      w.calls.push(`save:${(call.body as { text: string }).text}`);
      w.items = [{ ...one(), status: 'waiting', text: (call.body as { text: string }).text, seconds_left: 30 }];
      return { body: one() };
    },
    'DELETE /conversations/c1/held/h1': () => {
      w.calls.push('discard');
      const last = { ...one(), status: 'discarded' as const };
      w.items = [];
      return { body: last };
    },
    'POST /conversations/c1/held/h1/send': () => {
      w.calls.push('send');
      const last = { ...one(), status: 'sent' as const, message_id: 'm2' };
      w.items = [];
      return { body: last };
    },
  };
}
const composer = () => screen.findByRole('textbox', { name: 'Mensaje' });
const bubble = async (name = 'Mensaje en espera de salir') => within(await screen.findByRole('group', { name }));

describe('El mensaje en espera dentro del chat', () => {
  it('al enviar aparece con la cuenta regresiva; «Editar» la detiene y «Guardar» la reinicia con el texto nuevo', async () => {
    const w: World = { items: [], calls: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.type(await composer(), 'Cuesta $2{Enter}');
    const b = await bubble();
    expect(b.getByText('Cuesta $2')).toBeInTheDocument();
    expect(b.getByText(/^Sale en 0:(30|29)$/)).toBeInTheDocument();
    await userEvent.click(b.getByRole('button', { name: 'Editar' }));
    const editing = await bubble('Mensaje en edición, todavía no sale');
    const field = await editing.findByRole('textbox', { name: 'Editar el mensaje antes de que salga' });
    expect(field).toHaveFocus();
    await userEvent.type(field, '0');
    await userEvent.click(editing.getByRole('button', { name: 'Guardar' }));
    expect((await bubble()).getByText('Cuesta $20')).toBeInTheDocument();
    expect(w.calls).toEqual(['edit', 'save:Cuesta $20']);
  });

  it('«Deshacer envío» quita la burbuja y devuelve el texto al redactor, sin pisar lo que ya se escribía', async () => {
    const w: World = { items: [held({ text: 'No era para ti' })], calls: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const input = await composer();
    await userEvent.type(input, 'Hola');
    await userEvent.click((await bubble()).getByRole('button', { name: 'Deshacer envío' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Mensaje en espera de salir' })).not.toBeInTheDocument());
    expect(input).toHaveValue('Hola\n\nNo era para ti');
    expect(w.calls).toEqual(['discard']);
  });

  it('la cuenta baja sola y al llegar a cero desaparecen las opciones', async () => {
    const w: World = { items: [held({ seconds_left: 1 })], calls: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const b = await bubble();
    expect(await b.findByText('Enviando…', {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(b.queryByRole('button')).not.toBeInTheDocument();
  });

  it('si ya salió cuando se quiso editar, se dice y la burbuja se va', async () => {
    const w: World = { items: [held()], calls: [], alreadySent: true };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click((await bubble()).getByRole('button', { name: 'Editar' }));
    expect(await screen.findByText('Ese mensaje ya salió')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Mensaje en espera de salir' })).not.toBeInTheDocument());
  });

  it('el texto vuelve al redactor aunque la lista se refresque y quite la burbuja antes de terminar', async () => {
    const w: World = { items: [held({ text: 'Vuelve' })], calls: [] };
    const routes = server(w);
    let slow = false;
    // La consulta de «en espera» ya no lo trae antes de que responda el resto del refresco
    const conversation = routes['GET /conversations/c1']!;
    routes['GET /conversations/c1'] = async (call) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 150));
      return conversation(call);
    };
    mockApi(routes);
    renderApp('/inbox/c1');
    const input = await composer();
    const b = await bubble();
    slow = true;
    await userEvent.click(b.getByRole('button', { name: 'Deshacer envío' }));
    await waitFor(() => expect(input).toHaveValue('Vuelve'));
    expect(screen.queryByRole('group', { name: 'Mensaje en espera de salir' })).not.toBeInTheDocument();
  });

  it('lo que no salió dice por qué y ofrece enviarlo, corregirlo o descartarlo', async () => {
    const w: World = { items: [held({ status: 'unsent', reason: 'late', seconds_left: 0 })], calls: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const b = await bubble('Mensaje que no salió');
    expect(b.getByText('No salió a su hora y no lo enviamos tarde sin avisarte.')).toBeInTheDocument();
    expect(b.getByRole('button', { name: 'Editar' })).toBeInTheDocument();
    expect(b.getByRole('button', { name: 'Descartar' })).toBeInTheDocument();
    await userEvent.click(b.getByRole('button', { name: 'Enviar ahora' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Mensaje que no salió' })).not.toBeInTheDocument());
    expect(w.calls).toEqual(['send']);
  });

  it('lo ajeno que no salió solo se puede descartar, y no vuelve a mi redactor', async () => {
    const w: World = { items: [held({ status: 'unsent', reason: 'conversation_changed', mine: false, text: 'De otra persona' })], calls: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    const b = await bubble('Mensaje que no salió');
    expect(b.queryByRole('button', { name: 'Enviar ahora' })).not.toBeInTheDocument();
    expect(b.queryByRole('button', { name: 'Editar' })).not.toBeInTheDocument();
    await userEvent.click(b.getByRole('button', { name: 'Descartar' }));
    await waitFor(() => expect(w.calls).toEqual(['discard']));
    expect(await composer()).toHaveValue('');
  });

  it('con el redactor cerrado, el texto devuelto queda como borrador de su conversación', () => {
    restoreText('otra', 'Para después');
    expect(readDraft('otra')).toMatchObject({ text: 'Para después', mode: 'reply' });
  });
});

describe('Mi perfil · Tiempo para editar antes de enviar', () => {
  const profile: MyProfile = { email: 'luis@empresa.test', full_name: 'Luis Navas', phone: '+593984217730', hours: null, time_zone: 'America/Guayaquil', photo: false };

  it('viene apagado, avisa de la demora y guarda al elegir', async () => {
    let seconds = 0;
    const api = mockApi({
      ...authed(ME_ADVISOR),
      'GET /me/profile': () => ({ body: profile }),
      'GET /me/send-delay': () => ({ body: { seconds } }),
      'PUT /me/send-delay': (call) => { seconds = (call.body as { seconds: number }).seconds; return { body: { seconds } }; },
    });
    renderApp('/profile');
    const card = within(await screen.findByRole('region', { name: 'Tiempo para editar antes de enviar' }));
    expect(card.getByText(/Tus mensajes tardarán ese tiempo en salir/)).toBeInTheDocument();
    expect(card.getByRole('radio', { name: 'Apagado' })).toBeChecked();
    await userEvent.click(card.getByRole('radio', { name: '30 segundos' }));
    expect(await card.findByText('Guardado')).toBeInTheDocument();
    expect(card.getByRole('radio', { name: '30 segundos' })).toBeChecked();
    expect(api.last('PUT /me/send-delay')?.body).toEqual({ seconds: 30 });
  });

  it('quien no puede responder en el Inbox no ve el ajuste', async () => {
    const api = mockApi({ ...authed(ME_ADVISOR), 'GET /me/profile': () => ({ body: profile }), 'GET /me/send-delay': () => err(403, 'FORBIDDEN') });
    renderApp('/profile');
    await screen.findByRole('form', { name: 'Mis datos' });
    await waitFor(() => expect(api.count('GET /me/send-delay')).toBe(1));
    expect(screen.queryByRole('region', { name: 'Tiempo para editar antes de enviar' })).not.toBeInTheDocument();
  });
});
