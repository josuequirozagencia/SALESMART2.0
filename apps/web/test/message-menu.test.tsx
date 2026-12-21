import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDrafts } from '../src/features/inbox/draftStore';
import { MessageBubble } from '../src/features/inbox/MessageBubble';
import { canForward, canReactIn, copyableText, forwardBlock, menuOptions, placeMenu } from '../src/features/inbox/menuRules';
import { HOLD_MS } from '../src/features/inbox/useLongPress';
import type { ChatMessage, Conversation, ConversationList, InboxOptions } from '../src/lib/types';
import { authed, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

// Menú de mensajes: qué se ofrece en cada mensaje, cómo se abre y se cierra, y Responder, Copiar, Info, Reaccionar, Reenviar, Editar y Eliminar.

function stubWidth(width: number): void {
  vi.stubGlobal('matchMedia', (q: string) => {
    const max = /max-width:\s*(\d+)px/.exec(q);
    const min = /min-width:\s*(\d+)px/.exec(q);
    const matches = max ? width <= Number(max[1]) : min ? width >= Number(min[1]) : false;
    return { matches, media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false };
  });
}
beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); clearDrafts(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const MIN = 60_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: '¿Atienden mañana?', media: null, extra: null, reaction: null, my_reaction: null, status: 'received', error: null,
  sent_at: ago(10 * MIN), delivered_at: null, read_at: null, is_note: false, template: null, attachment: null, ...over,
});
const mine = (over: Partial<ChatMessage> = {}): ChatMessage => msg({ id: 'o1', direction: 'out', sender_type: 'human', author: { id: 'u2', name: 'Luis Navas' }, text: 'Sí, de 9 a 18', status: 'sent', ...over });
const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', status: 'working', unread_count: 0, last_message_at: ago(5 * MIN), last_inbound_at: ago(60 * MIN), assigned_at: ago(120 * MIN), closed_at: null, created_at: ago(180 * MIN),
  contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active', kind: 'whatsapp' }, tags: [], favorite: false,
  last_message: { direction: 'in', kind: 'text', preview: 'Hola', status: 'received', at: ago(5 * MIN) },
  window: { open: true, expires_at: new Date(Date.now() + 23 * 60 * MIN).toISOString() },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: true, share: true }, sla: null, ...over,
});
const channel = (kind: NonNullable<Conversation['channel']['kind']>, network?: 'facebook' | 'instagram' | 'whatsapp'): Conversation['channel'] => ({ id: 'ch1', name: 'Canal', state: 'active', kind, ...(network ? { network } : {}) });
const readOnly = { reply: false, note: false, accept: false, take: false, close: false, transfer: false, share: false };

describe('qué se ofrece en cada mensaje', () => {
  it('un mensaje del cliente por WhatsApp oficial: Info, Responder, Copiar, Reaccionar y Reenviar', () => {
    expect(menuOptions(conv(), msg())).toEqual({ info: true, reply: true, copy: '¿Atienden mañana?', react: true, forward: true, edit: false, remove: false });
  });
  it('lo nuestro (persona, IA, automático, campaña) no admite reacción', () => {
    for (const sender_type of ['human', 'ai', 'automation', 'campaign']) expect(menuOptions(conv(), mine({ sender_type }))).toEqual({ info: true, reply: true, copy: 'Sí, de 9 a 18', react: false, forward: true, edit: false, remove: false });
  });
  it('según el canal: sin reacción por QR; sin citar ni reaccionar por GoHighLevel, Messenger o Instagram; por Zernio WhatsApp se cita', () => {
    expect(menuOptions(conv({ channel: channel('qr') }), msg())).toMatchObject({ reply: true, react: false });
    expect(menuOptions(conv({ channel: channel('ghl') }), msg())).toMatchObject({ reply: false, react: false });
    expect(menuOptions(conv({ channel: channel('social', 'facebook') }), msg())).toMatchObject({ reply: false, react: false });
    expect(menuOptions(conv({ channel: channel('social', 'instagram') }), msg())).toMatchObject({ reply: false });
    expect(menuOptions(conv({ channel: channel('social', 'whatsapp') }), msg())).toMatchObject({ reply: true, react: false });
  });
  it('conversación finalizada, sin permiso de responder («Ver como») o ventana cerrada: solo Info y Copiar', () => {
    const only = { info: true, reply: false, copy: '¿Atienden mañana?', react: false, forward: false, edit: false, remove: false };
    expect(menuOptions(conv({ status: 'closed', can: readOnly }), msg())).toEqual(only);
    expect(menuOptions(conv({ can: readOnly }), msg())).toEqual(only);
    expect(menuOptions(conv({ window: { open: false, expires_at: ago(MIN) } }), msg())).toEqual(only);
    expect(canReactIn(conv({ window: { open: false, expires_at: ago(MIN) } }))).toBe(false);
  });
  it('lo que aún no salió o falló no se puede citar; una nota interna solo se copia', () => {
    expect(menuOptions(conv(), mine({ status: 'queued' })).reply).toBe(false);
    expect(menuOptions(conv(), mine({ status: 'failed' })).reply).toBe(false);
    expect(menuOptions(conv(), mine({ is_note: true, kind: 'note', text: 'Llamar el lunes' }))).toEqual({ info: false, reply: false, copy: 'Llamar el lunes', react: false, forward: false, edit: false, remove: false });
  });
  it('«Copiar» usa el pie o la transcripción; sin texto no hay nada que copiar', () => {
    expect(copyableText(msg({ kind: 'image', text: 'Mi recibo' }))).toBe('Mi recibo');
    expect(copyableText(msg({ kind: 'audio', text: null, transcript: { text: 'Quiero una cita', seconds: 4 } }))).toBe('Quiero una cita');
    expect(copyableText(msg({ kind: 'location', text: null }))).toBeNull();
  });
  it('«Reenviar»: texto y archivos ya guardados; no ubicaciones, contactos, stickers, ni un archivo con virus o sin descargar', () => {
    const file = { id: 'a1', kind: 'image', mime_type: 'image/jpeg', filename: null, size_bytes: 10, scan_status: 'skipped' as const, error: null, url: null, expires_at: null };
    expect(canForward(conv(), msg({ kind: 'image', text: null, attachment: file }))).toBe(true);
    expect(canForward(conv(), msg({ kind: 'image', text: null, attachment: null }))).toBe(false);
    expect(canForward(conv(), msg({ kind: 'image', attachment: { ...file, scan_status: 'infected' as const } }))).toBe(false);
    expect(canForward(conv(), msg({ kind: 'image', attachment: { ...file, error: 'No se pudo descargar' } }))).toBe(false);
    for (const kind of ['location', 'contacts', 'sticker', 'unsupported']) expect(canForward(conv(), msg({ kind, text: null }))).toBe(false);
    expect(canForward(conv(), mine({ kind: 'template', text: 'Hola Ana' }))).toBe(true);
  });
  it('por qué una conversación no admite el reenvío', () => {
    expect(forwardBlock(conv(), true)).toBeNull();
    expect(forwardBlock(conv({ status: 'unassigned' }), false)).toBe('Sin asesor: tómala o asígnala primero');
    expect(forwardBlock(conv({ can: readOnly }), false)).toBe('No puedes escribir en ella');
    expect(forwardBlock(conv({ window: { open: false, expires_at: ago(MIN) } }), false)).toBe('Ventana de 24 h cerrada');
    expect(forwardBlock(conv({ window: { open: false, expires_at: ago(MIN), human_until: ago(-MIN) }, channel: channel('social', 'facebook') }), false)).toBeNull();
    expect(forwardBlock(conv({ channel: channel('ghl') }), true)).toBe('GoHighLevel no admite archivos');
    expect(forwardBlock(conv({ channel: channel('ghl') }), false)).toBeNull();
  });
});

describe('dónde se coloca', () => {
  const view = { left: 0, top: 0, width: 400, height: 600 };
  const size = { width: 200, height: 160 };
  it('con clic derecho nace en el punto y se voltea si no cabe', () => {
    expect(placeMenu(view, size, { point: { x: 50, y: 60 } })).toEqual({ left: 50, top: 60 });
    expect(placeMenu(view, size, { point: { x: 380, y: 580 } })).toEqual({ left: 180, top: 420 });
  });
  it('junto a la burbuja va debajo, encima si no cabe, y nunca se sale', () => {
    expect(placeMenu(view, size, { rect: { left: 20, top: 100, width: 150, height: 40 }, alignEnd: false })).toEqual({ left: 20, top: 146 });
    expect(placeMenu(view, size, { rect: { left: 230, top: 500, width: 150, height: 40 }, alignEnd: true })).toEqual({ left: 180, top: 334 });
    expect(placeMenu(view, size, { rect: { left: 0, top: 10, width: 400, height: 580 }, alignEnd: false })).toEqual({ left: 8, top: 432 });
  });
  it('con el teclado del teléfono abierto solo cuenta lo que queda a la vista', () => {
    expect(placeMenu({ ...view, height: 300 }, size, { rect: { left: 20, top: 260, width: 150, height: 30 }, alignEnd: false }).top).toBeLessThanOrEqual(300 - 8 - size.height);
  });
});

interface World { c: Conversation; items: ChatMessage[]; reactions: unknown[] }
const server = (w: World): Record<string, Handler> => ({
  ...authed(ME_ADVISOR),
  'GET /conversations': () => ({ body: { items: [w.c], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList }),
  'GET /conversations/options': () => ({ body: { queues: [], channels: [{ id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }], owners: [], tags: [] } satisfies InboxOptions }),
  'GET /conversations/c1': () => ({ body: w.c }),
  'GET /conversations/c1/messages': () => ({ body: { items: w.items, next_cursor: null } }),
  'GET /conversations/c1/scheduled': () => ({ body: { items: [], time_zone: 'America/Guayaquil' } }),
  'GET /conversations/c1/quick-replies': () => ({ body: { items: [] } }),
  'PUT /conversations/c1/messages/m1/reaction': (call) => {
    const { emoji } = call.body as { emoji: string | null };
    w.reactions.push(call.body);
    w.items = w.items.map((m) => (m.id === 'm1' ? { ...m, my_reaction: emoji } : m));
    return { body: { id: 'm1', my_reaction: emoji } };
  },
});
async function openThread(over: Partial<World> = {}): Promise<World> {
  stubWidth(1440);
  const w: World = { c: conv(), items: [msg(), mine({ dispatched_at: ago(9 * MIN), delivered_at: ago(8 * MIN) }), mine({ id: 'n1', is_note: true, kind: 'note', text: 'Llamar el lunes', status: 'sent' })], reactions: [], ...over };
  mockApi(server(w));
  renderApp('/inbox/c1');
  await screen.findByText('¿Atienden mañana?');
  return w;
}
const li = (text: string): HTMLElement => within(screen.getByRole('log', { name: 'Mensajes' })).getByText(text).closest('li')!;
const bubble = (text: string): HTMLElement => within(li(text)).getByText(text).closest('div[class*="rounded-lg"]')!;
const chevron = (text: string): HTMLElement => within(li(text)).getByRole('button', { name: 'Opciones del mensaje' });
const items = (): string[] => within(screen.getByRole('menu', { name: 'Opciones del mensaje' })).getAllByRole('menuitem').map((x) => x.textContent ?? '');

describe('borrado por el cliente', () => {
  it('el mensaje conserva su texto y avisa que el cliente lo eliminó', async () => {
    await openThread({ items: [msg({ client_deleted_at: ago(MIN) })] });
    expect(li('¿Atienden mañana?')).toHaveTextContent('El cliente eliminó este mensaje');
  });
});

describe('abrir y cerrar', () => {
  it('la flechita abre el menú; Esc lo cierra y devuelve el foco; los botones ☺ y ↩ siguen ahí', async () => {
    await openThread();
    expect(within(li('¿Atienden mañana?')).getByRole('button', { name: 'Reaccionar al mensaje' })).toBeInTheDocument();
    expect(within(li('¿Atienden mañana?')).getByRole('button', { name: 'Responder a este mensaje' })).toBeInTheDocument();
    await userEvent.click(chevron('¿Atienden mañana?'));
    expect(items()).toEqual(['Info. del mensaje', 'Responder', 'Copiar', 'Reaccionar', 'Reenviar']);
    expect(screen.getByRole('menuitem', { name: 'Info. del mensaje' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(chevron('¿Atienden mañana?')).toHaveFocus();
  });

  it('el clic derecho abre el menú; tocar fuera lo cierra', async () => {
    await openThread();
    expect(fireEvent.contextMenu(bubble('Sí, de 9 a 18'), { clientX: 200, clientY: 200 })).toBe(false); // sin el menú del navegador
    expect(items()).toEqual(['Info. del mensaje', 'Responder', 'Copiar', 'Reenviar']);
    fireEvent.pointerDown(screen.getByTestId('menu-backdrop'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('con texto seleccionado en la burbuja, el clic derecho deja el menú del navegador', async () => {
    await openThread();
    const text = within(li('Sí, de 9 a 18')).getByText('Sí, de 9 a 18');
    window.getSelection()!.selectAllChildren(text);
    expect(fireEvent.contextMenu(bubble('Sí, de 9 a 18'))).toBe(true);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    window.getSelection()!.removeAllRanges();
  });

  it('Mayús+F10 y la tecla de menú abren; las flechas, Inicio, Fin y la primera letra se mueven', async () => {
    await openThread();
    li('¿Atienden mañana?').focus();
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menuitem', { name: 'Info. del mensaje' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Responder' })).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('menuitem', { name: 'Reenviar' })).toHaveFocus();
    await userEvent.keyboard('{Home}{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'Reenviar' })).toHaveFocus();
    await userEvent.keyboard('c');
    expect(screen.getByRole('menuitem', { name: 'Copiar' })).toHaveFocus();
    await userEvent.keyboard('{Tab}'); // el foco no sale del menú
    expect(screen.getByRole('dialog', { name: 'Opciones del mensaje' })).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    fireEvent.keyDown(li('¿Atienden mañana?'), { key: 'ContextMenu' });
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('una nota interna solo ofrece «Copiar»; con la ventana cerrada, un mensaje solo Info y Copiar', async () => {
    await openThread({ c: conv({ window: { open: false, expires_at: ago(MIN) } }) });
    await userEvent.click(chevron('Llamar el lunes'));
    expect(items()).toEqual(['Copiar']);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(chevron('¿Atienden mañana?'));
    expect(items()).toEqual(['Info. del mensaje', 'Copiar']);
    expect(screen.queryByRole('group', { name: 'Reacciones rápidas' })).not.toBeInTheDocument();
  });
});

describe('las acciones', () => {
  it('«Copiar» lleva el texto al portapapeles y lo avisa', async () => {
    const user = userEvent.setup();
    await openThread();
    await user.click(chevron('Sí, de 9 a 18'));
    await user.click(screen.getByRole('menuitem', { name: 'Copiar' }));
    expect(await navigator.clipboard.readText()).toBe('Sí, de 9 a 18');
    expect(await screen.findByText('Mensaje copiado')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('«Responder» deja la cita sobre el redactor', async () => {
    await openThread();
    await userEvent.click(chevron('¿Atienden mañana?'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Responder' }));
    expect(await screen.findByRole('group', { name: 'Respondiendo a un mensaje' })).toHaveTextContent('¿Atienden mañana?');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('«Info» muestra quién, cuándo y el estado; solo las horas que constan, y nunca un correo', async () => {
    await openThread({ items: [msg(), mine({ author: { id: 'u2', name: 'luis@empresa.com' }, dispatched_at: ago(9 * MIN), delivered_at: ago(8 * MIN) })] });
    await userEvent.click(chevron('Sí, de 9 a 18'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Info. del mensaje' }));
    const info = within(await screen.findByRole('dialog', { name: 'Info. del mensaje' }));
    for (const label of ['De', 'Canal', 'Escrito', 'Salió', 'Entregado', 'Estado', 'Texto']) expect(info.getByText(label, { selector: 'dt' })).toBeInTheDocument();
    expect(info.queryByText('Leído', { selector: 'dt' })).not.toBeInTheDocument();
    expect(info.getByText('Asesor')).toBeInTheDocument();
    expect(screen.queryByText('luis@empresa.com')).not.toBeInTheDocument();
    await userEvent.click(info.getByRole('button', { name: 'Cerrar' }));
    expect(screen.queryByRole('dialog', { name: 'Info. del mensaje' })).not.toBeInTheDocument();
  });

  it('una reacción rápida sale; la que ya estaba puesta se quita; «+» abre todos los emojis', async () => {
    const w = await openThread();
    await userEvent.click(chevron('¿Atienden mañana?'));
    await userEvent.click(within(screen.getByRole('group', { name: 'Reacciones rápidas' })).getByRole('button', { name: 'Reaccionar con 👍' }));
    await waitFor(() => expect(w.reactions).toEqual([{ emoji: '👍' }]));
    await within(li('¿Atienden mañana?')).findByRole('img', { name: 'Tu reacción: 👍' });
    await userEvent.click(chevron('¿Atienden mañana?'));
    const quick = within(screen.getByRole('group', { name: 'Reacciones rápidas' })).getByRole('button', { name: 'Reaccionar con 👍' });
    expect(quick).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(quick);
    await waitFor(() => expect(w.reactions).toEqual([{ emoji: '👍' }, { emoji: null }]));
    await userEvent.click(chevron('¿Atienden mañana?'));
    await userEvent.click(screen.getByRole('button', { name: 'Más reacciones' }));
    const picker = within(screen.getByRole('dialog', { name: 'Elegir una reacción' }));
    await userEvent.type(picker.getByRole('searchbox', { name: 'Buscar emoji' }), 'fuego');
    await userEvent.click(picker.getByRole('gridcell', { name: 'fuego' }));
    await waitFor(() => expect(w.reactions[2]).toEqual({ emoji: '🔥' }));
  });
});

describe('con el dedo', () => {
  const show = (props: Partial<Parameters<typeof MessageBubble>[0]> = {}) => render(<ul><MessageBubble m={msg()} canRetry={false} retrying={false} onRetry={() => undefined} contactName="Ana Torres" {...props} /></ul>);
  const touch = { pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: 100, clientY: 300 };
  const target = (): HTMLElement => screen.getByText('¿Atienden mañana?').closest('div[class*="rounded-lg"]')!;

  it('mantener pulsado abre el menú; moverse o soltar antes, no', () => {
    stubWidth(390);
    vi.useFakeTimers();
    const onMenu = vi.fn();
    show({ onMenu, onReply: vi.fn() });
    fireEvent.pointerDown(target(), touch);
    fireEvent.pointerUp(target(), touch);
    act(() => { vi.advanceTimersByTime(HOLD_MS); });
    fireEvent.pointerDown(target(), touch);
    fireEvent.pointerMove(target(), { ...touch, clientY: 340 });
    act(() => { vi.advanceTimersByTime(HOLD_MS); });
    expect(onMenu).not.toHaveBeenCalled();
    fireEvent.pointerDown(target(), touch);
    act(() => { vi.advanceTimersByTime(HOLD_MS); });
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onMenu.mock.calls[0]![2]).toBe(true);
  });

  it('el ratón apretado no abre nada (es para seleccionar texto)', () => {
    stubWidth(390);
    vi.useFakeTimers();
    const onMenu = vi.fn();
    show({ onMenu });
    fireEvent.pointerDown(target(), { ...touch, pointerType: 'mouse', button: 0 });
    act(() => { vi.advanceTimersByTime(HOLD_MS * 2); });
    expect(onMenu).not.toHaveBeenCalled();
  });

  it('en el chat móvil, «atrás» cierra el menú sin salir de la conversación', async () => {
    stubWidth(390);
    const w: World = { c: conv(), items: [msg()], reactions: [] };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await screen.findByText('¿Atienden mañana?');
    fireEvent.contextMenu(bubble('¿Atienden mañana?')); // lo que dispara Android al mantener pulsado
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(window.history.state).toMatchObject({ ssMenu: true });
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByText('¿Atienden mañana?')).toBeInTheDocument();
  });
});

describe('reenviar', () => {
  const other = (id: string, name: string, over: Partial<Conversation> = {}): Conversation => conv({ id, contact: { id: `k-${id}`, name, phone: '+593999000111' }, last_message_at: ago(MIN), ...over });

  async function openForward(result: () => { status?: number; body: unknown } = () => ({ status: 201, body: mine({ id: 'f1', forwarded: true }) })) {
    stubWidth(1440);
    const sent: Array<{ body: unknown; key: string | null }> = [];
    const searches: string[] = [];
    const list = [conv(), other('c2', 'Bruno Paz'), other('c3', 'Carla Ruiz', { window: { open: false, expires_at: ago(MIN) } })];
    mockApi({
      ...server({ c: conv(), items: [msg()], reactions: [] }),
      'GET /conversations': (call) => {
        const q = call.query.get('q');
        if (q) searches.push(q);
        const items = call.query.get('tab') !== 'pending' ? list.filter((c) => !q || c.contact.name.toLowerCase().includes(q.toLowerCase())) : [];
        return { body: { items, next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList };
      },
      'POST /conversations/c1/messages/m1/forward': (call) => {
        sent.push({ body: call.body, key: call.headers['idempotency-key'] ?? null });
        return result();
      },
    });
    renderApp('/inbox/c1');
    await screen.findByRole('log', { name: 'Mensajes' });
    await within(screen.getByRole('log', { name: 'Mensajes' })).findByText('¿Atienden mañana?');
    await userEvent.click(chevron('¿Atienden mañana?'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Reenviar' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reenviar mensaje' });
    await within(dialog).findByRole('button', { name: /Bruno Paz/ });
    return { dialog, sent, searches };
  }

  it('lista otras conversaciones (nunca la actual), apaga las que no se pueden y pide confirmar antes de enviar', async () => {
    const { dialog, sent } = await openForward();
    expect(within(dialog).queryByRole('button', { name: /Ana Torres/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Carla Ruiz.*Ventana de 24 h cerrada/ })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: /Bruno Paz/ }));
    expect(sent).toHaveLength(0); // todavía no
    const confirm = screen.getByRole('dialog', { name: 'Reenviar mensaje' });
    expect(confirm).toHaveTextContent('Vas a reenviar a Bruno Paz');
    expect(confirm).toHaveTextContent('¿Atienden mañana?');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Reenviar' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Reenviar mensaje' })).not.toBeInTheDocument());
    expect(sent).toEqual([{ body: { to_conversation_id: 'c2' }, key: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
    expect(screen.getByText('Mensaje reenviado a Bruno Paz')).toBeInTheDocument();
  });

  it('busca por nombre en el servidor', async () => {
    const { dialog, searches } = await openForward();
    await userEvent.type(within(dialog).getByRole('searchbox', { name: 'Buscar la conversación de destino' }), 'bru');
    await waitFor(() => expect(searches).toContain('bru'));
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: /Carla Ruiz/ })).not.toBeInTheDocument());
  });

  it('si el servidor lo rechaza muestra el motivo; reintentar usa la misma llave', async () => {
    const { dialog, sent } = await openForward(() => ({ status: 409, body: { error: { code: 'CONTACT_OPTED_OUT', message: 'Este contacto pidió no recibir mensajes: no se le puede reenviar', request_id: 'r' } } }));
    await userEvent.click(within(dialog).getByRole('button', { name: /Bruno Paz/ }));
    const confirm = screen.getByRole('dialog', { name: 'Reenviar mensaje' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Reenviar' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent('Este contacto pidió no recibir mensajes');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Reenviar' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.key).toBe(sent[0]!.key);
  });

  it('un mensaje reenviado lo dice en la burbuja y en «Info»', async () => {
    await openThread({ items: [msg(), mine({ forwarded: true })] });
    expect(li('Sí, de 9 a 18')).toHaveTextContent('Reenviado');
    expect(li('¿Atienden mañana?')).not.toHaveTextContent('Reenviado');
    await userEvent.click(chevron('Sí, de 9 a 18'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Info. del mensaje' }));
    expect(screen.getByRole('dialog', { name: 'Info. del mensaje' })).toHaveTextContent('Desde otra conversación');
  });
});

describe('editar y eliminar lo ya enviado (WhatsApp por QR)', () => {
  const soon = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const qr = (): Conversation => conv({ channel: channel('qr'), window: { open: true, expires_at: null } });
  const sent = (over: Partial<ChatMessage> = {}): ChatMessage => mine({ edit_until: soon(10 * MIN), delete_until: soon(60 * MIN), ...over });

  it('se ofrecen solo mientras dura el plazo que dice el servidor y si se puede responder', () => {
    expect(menuOptions(qr(), sent())).toMatchObject({ edit: true, remove: true });
    expect(menuOptions(qr(), sent({ edit_until: ago(MIN) }))).toMatchObject({ edit: false, remove: true });
    expect(menuOptions(qr(), sent({ edit_until: null, delete_until: null }))).toMatchObject({ edit: false, remove: false });
    expect(menuOptions(qr(), sent(), Date.now() + 61 * MIN)).toMatchObject({ edit: false, remove: false });
    expect(menuOptions(conv({ can: readOnly }), sent())).toMatchObject({ edit: false, remove: false });
    expect(menuOptions(conv({ status: 'closed' }), sent())).toMatchObject({ edit: false, remove: false });
  });

  it('un mensaje eliminado solo se mira y se copia', () => {
    expect(menuOptions(qr(), sent({ deleted_at: ago(MIN) }))).toEqual({ info: true, reply: false, copy: 'Sí, de 9 a 18', react: false, forward: false, edit: false, remove: false });
  });

  async function openChange(item: 'Editar' | 'Eliminar', result?: () => { status?: number; body: unknown }) {
    stubWidth(1440);
    const w: World = { c: qr(), items: [msg(), sent()], reactions: [] };
    const calls: Array<{ method: string; body: unknown }> = [];
    mockApi({
      ...server(w),
      'PATCH /conversations/c1/messages/o1': (call) => {
        calls.push({ method: 'PATCH', body: call.body });
        if (result) return result();
        w.items = [msg(), sent({ text: (call.body as { text: string }).text, edited: { at: new Date().toISOString(), hidden: false } })];
        return { body: { id: 'o1' } };
      },
      'DELETE /conversations/c1/messages/o1': (call) => {
        calls.push({ method: 'DELETE', body: call.body });
        if (result) return result();
        w.items = [msg(), sent({ deleted_at: new Date().toISOString(), edit_until: null, delete_until: null })];
        return { body: { id: 'o1' } };
      },
    });
    renderApp('/inbox/c1');
    await screen.findByRole('log', { name: 'Mensajes' });
    await within(screen.getByRole('log', { name: 'Mensajes' })).findByText('Sí, de 9 a 18');
    await userEvent.click(chevron('Sí, de 9 a 18'));
    expect(items()).toEqual(['Info. del mensaje', 'Responder', 'Copiar', 'Reenviar', 'Editar', 'Eliminar']);
    expect(screen.getByRole('menuitem', { name: 'Eliminar' })).toHaveClass('text-crit');
    expect(within(screen.getByRole('menu')).getByRole('separator')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: item }));
    return { calls };
  }

  it('«Editar» parte del texto actual, no deja guardar sin cambios y marca «Editado»', async () => {
    const { calls } = await openChange('Editar');
    const dialog = screen.getByRole('dialog', { name: 'Editar mensaje' });
    const box = within(dialog).getByRole('textbox', { name: 'Texto del mensaje' });
    expect(box).toHaveValue('Sí, de 9 a 18');
    expect(within(dialog).getByRole('button', { name: 'Guardar cambio' })).toBeDisabled();
    await userEvent.clear(box);
    await userEvent.type(box, 'Sí, de 10 a 18');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambio' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Editar mensaje' })).not.toBeInTheDocument());
    expect(calls).toEqual([{ method: 'PATCH', body: { text: 'Sí, de 10 a 18' } }]);
    await waitFor(() => expect(li('Sí, de 10 a 18')).toHaveTextContent('Editado'));
    expect(screen.getByText('Mensaje editado')).toBeInTheDocument();
  });

  it('«Eliminar» pide confirmación clara y deja el mensaje marcado', async () => {
    const { calls } = await openChange('Eliminar');
    const dialog = screen.getByRole('dialog', { name: 'Eliminar para todos' });
    expect(dialog).toHaveTextContent('WhatsApp no confirma que el cliente no lo haya visto');
    expect(dialog).toHaveTextContent('se conserva, marcado como eliminado');
    expect(calls).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sí, eliminar para todos' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Eliminar para todos' })).not.toBeInTheDocument());
    expect(calls).toEqual([{ method: 'DELETE', body: undefined }]);
    await waitFor(() => expect(li('Sí, de 9 a 18')).toHaveTextContent('Eliminado para todos'));
    await userEvent.click(chevron('Sí, de 9 a 18'));
    expect(items()).toEqual(['Info. del mensaje', 'Copiar']);
  });

  it('si el servidor no puede, muestra el motivo y nada cambia', async () => {
    await openChange('Eliminar', () => ({ status: 409, body: { error: { code: 'QR_SESSION_DOWN', message: 'La sesión de WhatsApp por QR está caída: vuelve a escanear el QR en Configuración › Conexiones', request_id: 'r' } } }));
    const dialog = screen.getByRole('dialog', { name: 'Eliminar para todos' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sí, eliminar para todos' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('La sesión de WhatsApp por QR está caída');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(li('Sí, de 9 a 18')).not.toHaveTextContent('Eliminado');
  });
});

describe('cambios que esperan a WhatsApp (ADR-84)', () => {
  const soon = (ms: number): string => new Date(Date.now() + ms).toISOString();
  const qr = (): Conversation => conv({ channel: channel('qr'), window: { open: true, expires_at: null } });
  const waiting = (over: Partial<NonNullable<ChatMessage['pending_change']>> = {}): NonNullable<ChatMessage['pending_change']> => ({ action: 'edit', state: 'pending', text: 'Sí, de 10 a 18', reason: null, expires_at: soon(10 * MIN), can_cancel: true, ...over });
  const sent = (over: Partial<ChatMessage> = {}): ChatMessage => mine({ edit_until: soon(10 * MIN), delete_until: soon(60 * MIN), ...over });

  it('con una eliminación esperando no se ofrece editar ni eliminar; con una edición esperando, sí', () => {
    expect(menuOptions(qr(), sent({ pending_change: waiting({ action: 'delete', text: null }) }))).toMatchObject({ edit: false, remove: false });
    expect(menuOptions(qr(), sent({ pending_change: waiting() }))).toMatchObject({ edit: true, remove: true });
    expect(menuOptions(qr(), sent({ pending_change: waiting({ action: 'delete', text: null, state: 'failed', reason: 'expired' }) }))).toMatchObject({ edit: true, remove: true });
  });

  async function openThread(m: ChatMessage, extra: Record<string, Handler> = {}) {
    stubWidth(1440);
    const w: World = { c: qr(), items: [msg(), m], reactions: [] };
    mockApi({ ...server(w), ...extra });
    renderApp('/inbox/c1');
    await screen.findByRole('log', { name: 'Mensajes' });
    return w;
  }

  it('la edición pendiente dice el texto nuevo y se puede cancelar', async () => {
    const cancelled: string[] = [];
    const w: World = await openThread(sent({ pending_change: waiting() }), {
      'DELETE /conversations/c1/messages/o1/change': () => {
        cancelled.push('o1');
        w.items = [msg(), sent()];
        return { body: { id: 'o1', cancelled: true } };
      },
    });
    expect(await screen.findByText(/Edición pendiente: «Sí, de 10 a 18»/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancelar cambio' }));
    await waitFor(() => expect(screen.queryByText(/Edición pendiente/)).not.toBeInTheDocument());
    expect(cancelled).toEqual(['o1']);
  });

  it('la eliminación pendiente avisa que el cliente todavía lo ve; quien no puede cancelar no ve el botón', async () => {
    await openThread(sent({ pending_change: waiting({ action: 'delete', text: null, can_cancel: false }) }));
    expect(await screen.findByText(/Eliminación pendiente: el cliente todavía puede verlo/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancelar eliminación' })).not.toBeInTheDocument();
  });

  it('si no se pudo, dice por qué y ofrece quitar el aviso', async () => {
    await openThread(sent({ pending_change: waiting({ state: 'failed', reason: 'expired' }) }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo editar: se venció el plazo de WhatsApp. El cliente ve el mensaje como estaba.');
    expect(screen.getByRole('button', { name: 'Entendido' })).toBeInTheDocument();
  });

  it('si WhatsApp no responde al guardar, la ventana se cierra y avisa que quedó pendiente', async () => {
    const w: World = await openThread(sent(), {
      'PATCH /conversations/c1/messages/o1': () => {
        w.items = [msg(), sent({ pending_change: waiting() })];
        return { body: { id: 'o1', edited_at: null, pending: true } };
      },
    });
    await within(screen.getByRole('log', { name: 'Mensajes' })).findByText('Sí, de 9 a 18');
    await userEvent.click(chevron('Sí, de 9 a 18'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Editar' }));
    const dialog = await screen.findByRole('dialog', { name: 'Editar mensaje' });
    const field = within(dialog).getByRole('textbox', { name: 'Texto del mensaje' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Sí, de 10 a 18');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar cambio' }));
    expect(await screen.findByText('Pendiente: se editará solo')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Editar mensaje' })).not.toBeInTheDocument();
    expect(await screen.findByText(/Edición pendiente: «Sí, de 10 a 18»/)).toBeInTheDocument();
  });
});
