import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, Contact, Conversation, ConversationList, InboxOptions } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, noSocial, renderApp, resetWorld, type Handler } from './helpers';

// ADR-81 · 81.2 — Pedir el teléfono con el botón «Compartir contacto»: ajustes en Conexiones y el botón del panel del contacto.
beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); try { localStorage.clear(); } catch { /* sin almacenamiento */ } });

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const DEFAULT = 'Para atenderte mejor, ¿puedes compartirnos tu número de teléfono? Toca el botón que aparece debajo de este mensaje.';

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', status: 'working', unread_count: 0, last_message_at: ago(5 * MIN), last_inbound_at: ago(HOUR), assigned_at: ago(2 * HOUR), closed_at: null, created_at: ago(3 * HOUR),
  contact: { id: 'k1', name: 'Ana Torres', phone: null }, owner: { id: 'u2', name: 'Luis Navas' }, participants: [], my_access: 'owner', queue: null,
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active', kind: 'whatsapp' }, tags: [],
  last_message: { direction: 'in', kind: 'text', preview: 'Hola', status: 'received', at: ago(5 * MIN) },
  window: { open: true, expires_at: new Date(Date.now() + 23 * HOUR).toISOString() },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false }, sla: null, ...over,
});
const msg = (): ChatMessage => ({
  id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: 'Hola', media: null, extra: null, reaction: null, my_reaction: null, status: 'received', error: null, sent_at: ago(10 * MIN), delivered_at: null, read_at: null, is_note: false, template: null, attachment: null,
});
const CONTACT: Contact = {
  id: 'k1', name: 'Ana Torres', email: null, phones: [], owner: { id: 'u2', name: 'Luis Navas' }, source: 'meta_ctwa', consent: 'unknown', consent_at: null, consent_basis: null, custom_fields: {}, tags: [], companies: [], attribution: null, created_at: ago(9 * HOUR), updated_at: ago(HOUR),
} as unknown as Contact;
const OPTIONS: InboxOptions = { queues: [], channels: [{ id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }], owners: [], tags: [] };

function server(c: Conversation, extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    ...authed(ME_ADMIN),
    ...noSocial(),
    'GET /conversations': () => ({ body: { items: [c], next_cursor: null, counts: { working: 1, pending: 0, closed: 0, unread: 0 } } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: OPTIONS }),
    'GET /conversations/c1': () => ({ body: c }),
    'GET /conversations/c1/messages': () => ({ body: { items: [msg()], next_cursor: null } }),
    'GET /conversations/c1/scheduled': () => ({ body: { items: [] } }),
    'GET /conversations/c1/quick-replies': () => ({ body: { items: [] } }),
    'GET /tags': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /contacts/k1': () => ({ body: CONTACT }),
    'GET /contacts/owners': () => ({ body: { items: [{ id: 'u2', name: 'Luis Navas' }] } }),
    'GET /custom-fields': () => ({ body: { items: [], access: { manage: true } } }),
    'GET /appointments': () => ({ body: { items: [], timezone: 'America/Guayaquil' } }),
    'GET /sales': () => ({ body: { items: [], next_cursor: null } }),
    ...extra,
  };
}

const openSidebar = async () => {
  renderApp('/inbox/c1');
  await screen.findByRole('log', { name: 'Mensajes' });
  await userEvent.click(await screen.findByRole('heading', { name: 'Ana Torres' }));
  return within(await screen.findByRole('complementary', { name: 'Datos del contacto' }));
};

describe('Inbox · «Pedir teléfono»', () => {
  it('a quien no mostró su teléfono, en WhatsApp oficial y con la ventana abierta, se le puede pedir: manda la petición y avisa', async () => {
    const calls: string[] = [];
    mockApi(server(conv(), { 'POST /conversations/c1/request-phone': () => { calls.push('POST'); return { status: 201, body: { ...msg(), id: 'm2', direction: 'out', sender_type: 'human', kind: 'interactive', text: DEFAULT, status: 'queued' } }; } }));
    const side = await openSidebar();
    await userEvent.click(await side.findByRole('button', { name: 'Pedir teléfono' }));
    await waitFor(() => expect(calls).toEqual(['POST']));
    expect(await side.findByText(/Pedimos el teléfono/)).toBeInTheDocument();
  });

  it('si el servidor lo rechaza, muestra su motivo', async () => {
    mockApi(server(conv(), { 'POST /conversations/c1/request-phone': () => err(409, 'CONTACT_HAS_PHONE', 'Este contacto ya tiene un teléfono: no hace falta pedirlo') }));
    const side = await openSidebar();
    await userEvent.click(await side.findByRole('button', { name: 'Pedir teléfono' }));
    expect(await side.findByText('Este contacto ya tiene un teléfono: no hace falta pedirlo')).toBeInTheDocument();
  });

  it.each([
    ['el contacto ya tiene teléfono', conv({ contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' } })],
    ['la ventana de 24 h está cerrada', conv({ window: { open: false, expires_at: null } })],
    ['la conexión es WhatsApp por QR', conv({ channel: { id: 'ch1', name: 'Línea QR', state: 'active', kind: 'qr' } })],
  ])('no aparece si %s', async (_why, c) => {
    mockApi(server(c));
    const side = await openSidebar();
    await side.findByRole('button', { name: 'Ir a notas' });
    expect(side.queryByRole('button', { name: 'Pedir teléfono' })).toBeNull();
  });
});

describe('Configuración › Conexiones › Pedir teléfono', () => {
  it('muestra los ajustes, valida el texto propio y guarda los cambios', async () => {
    const bodies: unknown[] = [];
    mockApi({
      ...authed(ME_ADMIN),
      ...noSocial(),
      'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
      'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
      'GET /qr-channels': () => ({ body: { items: [], available: true, limits: { max_channels: 5 } } }),
      'GET /channels/meta/app': () => ({ body: { app: null, vault: { available: true } } }),
      'GET /channels/meta/phone-request': () => ({ body: { auto_enabled: true, body: null, default_body: DEFAULT, text: DEFAULT } }),
      'PUT /channels/meta/phone-request': ({ body }) => {
        bodies.push(body);
        const b = body as { auto_enabled: boolean; body: string | null };
        return { body: { auto_enabled: b.auto_enabled, body: b.body, default_body: DEFAULT, text: b.body ?? DEFAULT } };
      },
    });
    renderApp('/settings/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'Pedir teléfono' }));
    const d = within(await screen.findByRole('dialog', { name: 'Pedir el teléfono' }));
    const auto = await d.findByRole('checkbox', { name: /Pedirlo automáticamente/ });
    expect(auto).toBeChecked();
    expect(d.getByLabelText(/Mensaje que verá la persona/)).toBeDisabled();
    await userEvent.click(d.getByRole('checkbox', { name: /Usar mi propio texto/ }));
    const area = d.getByLabelText(/Mensaje que verá la persona/);
    await userEvent.clear(area);
    expect(d.getByText('Escribe el texto o desmarca la opción')).toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Guardar' })).toBeDisabled();
    await userEvent.type(area, 'Pásanos tu número, por favor');
    await userEvent.click(auto);
    await userEvent.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(bodies).toEqual([{ auto_enabled: false, body: 'Pásanos tu número, por favor' }]));
    expect(await d.findByText('Cambios guardados.')).toBeInTheDocument();
  });
});
