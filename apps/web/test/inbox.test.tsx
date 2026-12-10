import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, Conversation, ConversationList, InboxOptions, Template, TemplateList } from '../src/lib/types';
import { authed, err, ME_ADMIN, ME_ADVISOR, mockApi, pickMore, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
/** Una hora fija de un día del calendario local (0 = hoy, 1 = ayer): los separadores «Hoy» y «Ayer» no dependen de a qué hora corra la prueba. */
const onDay = (daysBack: number, hour: number, minute: number): string => {
  const d = new Date();
  d.setDate(d.getDate() - daysBack);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const MIN = 60_000;
const HOUR = 60 * MIN;

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1',
  status: 'working',
  unread_count: 0,
  last_message_at: ago(5 * MIN),
  last_inbound_at: ago(HOUR),
  assigned_at: ago(2 * HOUR),
  closed_at: null,
  created_at: ago(3 * HOUR),
  contact: { id: 'k1', name: 'Ana Torres', phone: '+593984217730' },
  owner: { id: 'u2', name: 'Luis Navas' },
  participants: [],
  my_access: 'owner',
  queue: { id: 'q1', name: 'Ventas', color: '#7c5cfa' },
  channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'active' },
  tags: [],
  last_message: { direction: 'in', kind: 'text', preview: 'Hola, ¿tienen cita mañana?', status: 'received', at: ago(5 * MIN) },
  window: { open: true, expires_at: new Date(Date.now() + 23 * HOUR).toISOString() },
  can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false },
  sla: null,
  ...over,
});
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1', direction: 'in', sender_type: 'contact', author: null, kind: 'text', text: 'Hola, ¿tienen cita mañana?', media: null, extra: null, reaction: null, status: 'received', error: null, sent_at: ago(10 * MIN), delivered_at: null, read_at: null, is_note: false, template: null, attachment: null, ...over,
});
const out = (id: string, text: string, status: ChatMessage['status'], over: Partial<ChatMessage> = {}): ChatMessage =>
  msg({ id, direction: 'out', sender_type: 'human', author: { id: 'u2', name: 'Luis Navas' }, text, status, ...over });

const OPTIONS: InboxOptions = {
  queues: [{ id: 'q1', name: 'Ventas', color: '#7c5cfa' }, { id: 'q2', name: 'Soporte', color: '#0b7a6b' }],
  channels: [{ id: 'ch1', name: 'Barbería WhatsApp', state: 'active' }],
  owners: [],
  tags: [{ id: 't1', name: 'Lead', color: '#6a44f2', system_key: 'lead', is_system: true }],
};

interface World {
  convs: Conversation[];
  counts: ConversationList['counts'];
  messages: Record<string, ChatMessage[]>;
  options: InboxOptions;
  posts: Array<{ path: string; body: unknown }>;
  /** Respuesta de un envío: por omisión, el mensaje enviado. */
  onReply?: (text: string) => ReturnType<Handler>;
  /** Plantillas de la conexión (M5.6a) y la respuesta al enviar una (por omisión, el mensaje de la plantilla enviado). */
  templates?: TemplateList;
  onTemplate?: (body: { template_id: string; params: Record<string, string> }) => ReturnType<Handler>;
}
function world(over: Partial<World> = {}): World {
  return { convs: [conv()], counts: { working: 1, pending: 0, closed: 0, unread: 0 }, messages: { c1: [msg()] }, options: OPTIONS, posts: [], ...over };
}

/** Servidor del Inbox. mockApi no admite rutas con parámetros: se enrutan por conversación (c1, c2). */
function server(w: World, me = ME_ADVISOR) {
  const routes: Record<string, Handler> = {
    ...authed(me),
    'GET /conversations': () => ({ body: { items: w.convs, next_cursor: null, counts: w.counts } satisfies ConversationList }),
    'GET /conversations/options': () => ({ body: w.options }),
  };
  for (const id of ['c1', 'c2', 'c404']) {
    routes[`GET /conversations/${id}`] = () => {
      const c = w.convs.find((x) => x.id === id);
      return c ? { body: c } : err(404, 'NOT_FOUND', 'Recurso no encontrado');
    };
    routes[`GET /conversations/${id}/messages`] = ({ query }) => {
      const all = w.messages[id] ?? [];
      // Dos páginas de prueba: con cursor, lo más antiguo; sin él, lo más reciente
      if (query.get('cursor')) return { body: { items: all.slice(0, 2), next_cursor: null } };
      return { body: { items: all.length > 2 && w.messages['paged'] ? all.slice(2) : all, next_cursor: all.length > 2 && w.messages['paged'] ? 'older' : null } };
    };
    routes[`POST /conversations/${id}/messages`] = (call: Call) => {
      w.posts.push({ path: `/conversations/${id}/messages`, body: call.body });
      if (w.onReply) return w.onReply((call.body as { text: string }).text);
      const sent = out(`new-${w.posts.length}`, (call.body as { text: string }).text, 'sent', { sent_at: new Date().toISOString() });
      w.messages[id] = [...(w.messages[id] ?? []), sent];
      return { status: 201, body: sent };
    };
    routes[`POST /conversations/${id}/notes`] = (call: Call) => {
      w.posts.push({ path: `/conversations/${id}/notes`, body: call.body });
      const note = out(`note-${w.posts.length}`, (call.body as { text: string }).text, 'internal', { kind: 'note', is_note: true, sent_at: new Date().toISOString() });
      w.messages[id] = [...(w.messages[id] ?? []), note];
      return { status: 201, body: note };
    };
    routes[`GET /conversations/${id}/templates`] = () => ({ body: w.templates ?? { items: [], synced_at: null, sync_error: null } });
    routes[`POST /conversations/${id}/template`] = (call: Call) => {
      const body = call.body as { template_id: string; params: Record<string, string> };
      w.posts.push({ path: `/conversations/${id}/template`, body });
      if (w.onTemplate) return w.onTemplate(body);
      const t = w.templates?.items.find((x) => x.id === body.template_id);
      const sent = out(`tpl-${w.posts.length}`, t?.body ?? 'plantilla', 'sent', { kind: 'template', sent_at: new Date().toISOString(), template: t ? { name: t.name, language: t.language, category: t.category, buttons: t.buttons } : null });
      w.messages[id] = [...(w.messages[id] ?? []), sent];
      return { status: 201, body: sent };
    };
    for (const action of ['accept', 'take', 'close', 'read'] as const) {
      routes[`POST /conversations/${id}/${action}`] = () => {
        w.posts.push({ path: `/conversations/${id}/${action}`, body: undefined });
        const next: Partial<Conversation> = action === 'accept' ? { status: 'working', can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false } } : action === 'take' ? { status: 'working', owner: { id: 'u1', name: 'Ana Pérez' }, can: { reply: true, note: true, accept: false, take: false, close: true, transfer: false, share: false } } : action === 'close' ? { status: 'closed', closed_at: new Date().toISOString(), can: { reply: false, note: true, accept: false, take: false, close: false, transfer: false, share: false } } : { unread_count: 0 };
        w.convs = w.convs.map((c) => (c.id === id ? { ...c, ...next } : c));
        return { body: w.convs.find((c) => c.id === id) };
      };
    }
  }
  for (const m of ['m3', 'm9']) {
    routes[`POST /messages/${m}/retry`] = () => {
      w.posts.push({ path: `/messages/${m}/retry`, body: undefined });
      w.messages['c1'] = (w.messages['c1'] ?? []).map((x) => (x.id === m ? { ...x, status: 'sent', error: null } : x));
      return { body: w.messages['c1']!.find((x) => x.id === m) };
    };
  }
  return routes;
}

describe('Inbox · listado', () => {
  it('la sección «Inbox» está en el menú y lleva a /inbox', async () => {
    mockApi(server(world()));
    renderApp('/inbox');
    expect(await screen.findByRole('link', { name: 'Inbox' })).toHaveAttribute('href', '/inbox');
    expect(await screen.findByText('Elige una conversación')).toBeInTheDocument();
  });

  it('cada conversación muestra contacto, último mensaje, no leídos, estado, cola, responsable y etiquetas; las pestañas traen sus conteos', async () => {
    const w = world({
      convs: [
        conv({ id: 'c1', unread_count: 3, tags: [{ id: 't1', name: 'Lead', color: '#6a44f2', system_key: 'lead', is_system: true }] }),
        conv({ id: 'c2', status: 'waiting', contact: { id: 'k2', name: 'Bruno Díaz', phone: '+593984000002' }, last_message: { direction: 'out', kind: 'text', preview: 'Te espero a las 3', status: 'sent', at: ago(HOUR) }, owner: null, queue: null }),
      ],
      counts: { working: 2, pending: 5, closed: 7, unread: 1 },
    });
    mockApi(server(w));
    renderApp('/inbox');
    const a = within(await screen.findByRole('link', { name: 'Ana Torres, 3 sin leer' }));
    expect(a.getByText('Hola, ¿tienen cita mañana?')).toBeInTheDocument();
    expect(a.getByText('Trabajando')).toBeInTheDocument();
    expect(a.getByText('Ventas')).toBeInTheDocument();
    expect(a.getByText('Luis')).toBeInTheDocument();
    expect(a.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ana Torres, 3 sin leer' })).toHaveAttribute('href', '/inbox/c1');
    const b = within(screen.getByRole('link', { name: 'Bruno Díaz' }));
    expect(b.getByText('Esperando al cliente')).toBeInTheDocument();
    expect(b.getByText('Te espero a las 3')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Trabajando\s*2/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Esperando\s*5/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Finalizadas\s*7/ })).toBeInTheDocument();
  });

  it('cambiar de pestaña, buscar y filtrar piden al servidor justo eso', async () => {
    const w = world({ options: { ...OPTIONS, owners: [{ id: 'u2', name: 'Luis Navas' }] } });
    const api = mockApi(server(w, ME_ADMIN));
    renderApp('/inbox');
    await screen.findByRole('link', { name: 'Ana Torres' });
    expect(api.last('GET /conversations')!.query.get('tab')).toBe('working');
    await userEvent.click(screen.getByRole('tab', { name: /Esperando/ }));
    await waitFor(() => expect(api.last('GET /conversations')!.query.get('tab')).toBe('pending'));
    await userEvent.type(screen.getByRole('searchbox', { name: 'Buscar conversaciones' }), 'ana');
    await waitFor(() => expect(api.last('GET /conversations')!.query.get('q')).toBe('ana'));
    await userEvent.click(screen.getByRole('button', { name: /Filtros/ }));
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Responsable' }), 'u2');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Departamento' }), 'q2');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Solo no leídas' }));
    await waitFor(() => {
      const q = api.last('GET /conversations')!.query;
      expect([q.get('tab'), q.get('q'), q.get('owner'), q.get('queue'), q.get('unread')]).toEqual(['pending', 'ana', 'u2', 'q2', '1']);
    });
    expect(screen.getByRole('button', { name: /Filtros\s*3/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
    await waitFor(() => {
      const q = api.last('GET /conversations')!.query;
      expect([q.get('owner'), q.get('queue'), q.get('unread'), q.get('q')]).toEqual([null, null, null, 'ana']);
    });
  });

  it('quien no ve todo no tiene el filtro de responsable', async () => {
    mockApi(server(world(), ME_ADVISOR));
    renderApp('/inbox');
    await screen.findByRole('link', { name: 'Ana Torres' });
    await userEvent.click(screen.getByRole('button', { name: /Filtros/ }));
    expect(await screen.findByRole('combobox', { name: 'Departamento' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Responsable' })).not.toBeInTheDocument();
  });

  it('sin conversaciones explica por qué según la pestaña, y si hay filtros lo dice', async () => {
    const w = world({ convs: [], counts: { working: 0, pending: 0, closed: 0, unread: 0 } });
    mockApi(server(w));
    renderApp('/inbox');
    expect(await screen.findByText('No tienes conversaciones en curso.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Finalizadas/ }));
    expect(await screen.findByText('Aún no hay conversaciones finalizadas.')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Buscar conversaciones' }), 'zzz');
    expect(await screen.findByText('No hay conversaciones con estos filtros.')).toBeInTheDocument();
  });

  it('un error al cargar se muestra con «Reintentar»', async () => {
    const routes = server(world());
    let fail = true;
    routes['GET /conversations'] = () => (fail ? err(500, 'INTERNAL') : { body: { items: [conv()], next_cursor: null, counts: null } });
    mockApi(routes);
    renderApp('/inbox');
    expect(await screen.findByText(/No pudimos cargar las conversaciones|Tuvimos un problema/)).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByRole('link', { name: 'Ana Torres' })).toBeInTheDocument();
  });
});

describe('Inbox · hilo', () => {
  it('muestra el encabezado, los mensajes con su estado de envío, las notas internas y los separadores de día', async () => {
    const w = world({
      messages: {
        c1: [
          msg({ id: 'm0', text: 'Mensaje de ayer', sent_at: onDay(1, 12, 0) }),
          msg({ id: 'm1', text: 'Hola, ¿tienen cita mañana?', sent_at: onDay(0, 12, 0) }),
          out('m2', 'Claro que sí', 'delivered', { sent_at: onDay(0, 12, 1) }),
          out('m4', 'Leído por el cliente', 'read', { sent_at: onDay(0, 12, 2) }),
          out('m5', 'Aún enviándose', 'queued', { sent_at: onDay(0, 12, 3) }),
          out('m6', 'Recordar el descuento', 'internal', { kind: 'note', is_note: true, sent_at: onDay(0, 12, 4) }),
          msg({ id: 'm7', kind: 'image', text: null, media: { mime_type: 'image/jpeg', filename: null }, sent_at: onDay(0, 12, 5) }),
          msg({ id: 'm8', kind: 'location', text: null, extra: { location: { name: 'Local', address: 'Av. 9 de Octubre' } }, sent_at: onDay(0, 12, 6) }),
        ],
      },
    });
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByRole('heading', { name: 'Ana Torres' })).toBeInTheDocument();
    expect(screen.getByText(/\+593984217730 · Barbería WhatsApp · Ventas/)).toBeInTheDocument();
    expect(screen.getByText('Asignada a Luis Navas')).toBeInTheDocument();
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('Claro que sí')).toBeInTheDocument();
    expect(log.getByText('Ayer')).toBeInTheDocument();
    expect(log.getByText('Hoy')).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Entregado' })).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Leído' })).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Enviando' })).toBeInTheDocument();
    expect(log.getByText(/Nota interna · Luis Navas/)).toBeInTheDocument();
    expect(log.getByText('Recordar el descuento')).toBeInTheDocument();
    expect(log.getByText('Imagen')).toBeInTheDocument();
    expect(log.getByText('El archivo aún no se puede ver aquí.')).toBeInTheDocument();
    expect(log.getByText('Av. 9 de Octubre', { exact: false })).toBeInTheDocument();
    // la nota no lleva marca de envío
    expect(log.getAllByRole('img').map((x) => x.getAttribute('aria-label'))).toEqual(['Entregado', 'Leído', 'Enviando']);
  });

  it('la reacción del cliente a un mensaje se ve sobre ese mensaje, en el nuestro y en el suyo, y sin reacción no aparece nada', async () => {
    const w = world({ messages: { c1: [msg({ id: 'm1', text: 'Mensaje del cliente', reaction: '\u{2764}\u{FE0F}' }), out('m2', 'Respuesta nuestra', 'delivered', { reaction: '\u{1F44D}' }), out('m3', 'Sin reacción', 'sent')] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByRole('img', { name: 'Reacción del cliente: \u{2764}\u{FE0F}' })).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Reacción del cliente: \u{1F44D}' })).toBeInTheDocument();
    expect(log.getAllByRole('img').filter((x) => x.getAttribute('aria-label')?.startsWith('Reacción'))).toHaveLength(2);
  });

  it('un mensaje fallido muestra por qué y se puede reintentar', async () => {
    const w = world({ messages: { c1: [msg(), out('m3', 'No salió', 'failed', { error: 'WhatsApp rechazó el mensaje' })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByText('WhatsApp rechazó el mensaje')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'No se pudo enviar' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(w.posts.map((p) => p.path)).toContain('/messages/m3/retry'));
    await waitFor(() => expect(screen.queryByText('WhatsApp rechazó el mensaje')).not.toBeInTheDocument());
  });

  it('quien no puede responder no ve «Reintentar» en un mensaje fallido', async () => {
    const w = world({ convs: [conv({ can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } })], messages: { c1: [out('m3', 'No salió', 'failed', { error: 'WhatsApp rechazó el mensaje' })] } });
    mockApi(server(w, ME_ADMIN));
    renderApp('/inbox/c1');
    expect(await screen.findByText('WhatsApp rechazó el mensaje')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeInTheDocument();
  });

  it('carga los mensajes anteriores por páginas', async () => {
    const all = [msg({ id: 'a1', text: 'Muy antiguo 1' }), msg({ id: 'a2', text: 'Muy antiguo 2' }), msg({ id: 'a3', text: 'Reciente' })];
    const w = world({ messages: { c1: all, paged: [] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByText('Reciente')).toBeInTheDocument();
    expect(screen.queryByText('Muy antiguo 1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }));
    expect(await screen.findByText('Muy antiguo 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cargar mensajes anteriores' })).not.toBeInTheDocument();
  });

  it('una conversación que no existe o no se puede ver dice eso y lleva de vuelta a la lista', async () => {
    mockApi(server(world()));
    renderApp('/inbox/c404');
    expect(await screen.findByText('Esa conversación no existe o no tienes acceso a ella.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ver conversaciones' })).toHaveAttribute('href', '/inbox');
  });

  it('al abrir una conversación propia con mensajes sin leer, la marca como leída (una sola vez)', async () => {
    const w = world({ convs: [conv({ unread_count: 2 })] });
    const api = mockApi(server(w));
    renderApp('/inbox/c1');
    await waitFor(() => expect(w.posts.map((p) => p.path)).toEqual(['/conversations/c1/read']));
    await screen.findByRole('log', { name: 'Mensajes' });
    expect(api.count('POST /conversations/c1/read')).toBe(1);
  });

  it('si la conversación es de otra persona, no la marca como leída', async () => {
    const w = world({ convs: [conv({ unread_count: 2, owner: { id: 'u9', name: 'Marta Sol' }, can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } })] });
    const api = mockApi(server(w, ME_ADMIN));
    renderApp('/inbox/c1');
    await screen.findByRole('log', { name: 'Mensajes' });
    expect(api.count('POST /conversations/c1/read')).toBe(0);
  });
});

describe('Inbox · responder y notas', () => {
  it('Enter envía el mensaje y limpia el campo; Mayús+Enter da un salto de línea', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/inbox/c1');
    const box = await screen.findByRole('textbox', { name: 'Mensaje' });
    await userEvent.type(box, 'Hola Ana{Shift>}{Enter}{/Shift}te espero');
    expect(box).toHaveValue('Hola Ana\nte espero');
    await userEvent.type(box, '{Enter}');
    await waitFor(() => expect(w.posts).toEqual([{ path: '/conversations/c1/messages', body: { text: 'Hola Ana\nte espero' } }]));
    await waitFor(() => expect(box).toHaveValue(''));
    expect(await screen.findByText(/Hola Ana\s+te espero/)).toBeInTheDocument();
  });

  it('el botón Enviar está apagado sin texto y no manda espacios en blanco', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/inbox/c1');
    const send = await screen.findByRole('button', { name: 'Enviar' });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Mensaje' }), '   ');
    expect(send).toBeDisabled();
    expect(w.posts).toEqual([]);
  });

  it('un mensaje que el servidor deja fallido se ve fallido, con su explicación', async () => {
    const w = world();
    w.onReply = (text) => {
      const failed = out('m9', text, 'failed', { error: 'WhatsApp no pudo entregar el mensaje a este número', sent_at: new Date().toISOString() });
      w.messages['c1'] = [...(w.messages['c1'] ?? []), failed];
      return { status: 201, body: failed };
    };
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.type(await screen.findByRole('textbox', { name: 'Mensaje' }), 'Hola{Enter}');
    expect(await screen.findByText('WhatsApp no pudo entregar el mensaje a este número')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
  });

  it('si el servidor rechaza el envío (ventana cerrada) muestra su motivo y conserva el texto', async () => {
    const w = world({ onReply: () => err(409, 'WINDOW_CLOSED', 'Pasaron más de 24 horas desde el último mensaje del cliente') });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const box = await screen.findByRole('textbox', { name: 'Mensaje' });
    await userEvent.type(box, 'Hola{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Pasaron más de 24 horas desde el último mensaje del cliente');
    expect(box).toHaveValue('Hola');
  });

  it('la nota interna se escribe aparte: sale por /notes, se ve como nota y nunca como mensaje', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Nota interna' }));
    const box = screen.getByRole('textbox', { name: 'Nota interna' });
    await userEvent.type(box, 'Prefiere la tarde');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar nota' }));
    await waitFor(() => expect(w.posts).toEqual([{ path: '/conversations/c1/notes', body: { text: 'Prefiere la tarde' } }]));
    expect(await screen.findByText(/Nota interna · Luis Navas/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Responder' }));
    expect(screen.getByRole('textbox', { name: 'Mensaje' })).toBeInTheDocument();
  });

  const closedWindow = { open: false, expires_at: ago(HOUR) };
  const cases: Array<[string, Partial<Conversation>, RegExp, boolean]> = [
    ['la ventana de 24 h cerrada', { window: closedWindow }, /Pasaron más de 24 horas/, true],
    ['una conversación finalizada', { status: 'closed', can: { reply: false, note: true, accept: false, take: false, close: false, transfer: false, share: false } }, /está finalizada/, true],
    ['una conversación sin asesor (quien puede tomarla)', { status: 'unassigned', owner: null, can: { reply: false, note: true, accept: false, take: true, close: true, transfer: false, share: false } }, /Asígnatela para poder responder/, true],
    ['una conversación de otra persona', { owner: { id: 'u9', name: 'Marta Sol' }, can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } }, /Solo Marta Sol puede responder/, true],
    ['la conexión desactivada', { channel: { id: 'ch1', name: 'Barbería WhatsApp', state: 'disabled' }, can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } }, /desactivada o desconectada/, true],
  ];
  it.each(cases)('con %s no se puede escribir al cliente, se explica por qué y solo quedan las notas', async (_label, over, reason, noteOnly) => {
    const w = world({ convs: [conv(over)] });
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Mensaje' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Nota interna' })).toBeEnabled();
    expect(noteOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Enviar' })).not.toBeInTheDocument();
  });

  it('quien no puede escribir nada (solo lectura) ve el motivo y ningún redactor', async () => {
    const w = world({ convs: [conv({ can: { reply: false, note: false, accept: false, take: false, close: false, transfer: false, share: false } })] });
    mockApi(server(w, ME_ADMIN));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/Solo Luis Navas puede responder/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});

describe('Inbox · acciones', () => {
  it('«Aceptar» acepta la conversación pendiente y pasa a trabajando', async () => {
    const w = world({ convs: [conv({ status: 'pending', can: { reply: true, note: true, accept: true, take: false, close: true, transfer: false, share: false } })] });
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Aceptar' }));
    await waitFor(() => expect(w.posts.map((p) => p.path)).toContain('/conversations/c1/accept'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Aceptar' })).not.toBeInTheDocument());
    expect(screen.getAllByText('Trabajando').length).toBeGreaterThan(0);
  });

  it('«Asignarme» toma una conversación sin asignar', async () => {
    const w = world({ convs: [conv({ status: 'unassigned', owner: null, can: { reply: false, note: true, accept: false, take: true, close: true, transfer: false, share: false } })] });
    mockApi(server(w, ME_ADMIN));
    renderApp('/inbox/c1');
    expect(screen.queryByRole('button', { name: 'Aceptar' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Asignarme' }));
    await waitFor(() => expect(w.posts.map((p) => p.path)).toContain('/conversations/c1/take'));
    expect(await screen.findByText('Asignada a Ana Pérez')).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: 'Mensaje' })).toBeInTheDocument();
  });

  it('«Finalizar» pide confirmación antes de cerrar; «No» la cancela', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/inbox/c1');
    await pickMore('Finalizar');
    expect(screen.getByText(/Si el cliente escribe de nuevo se abrirá otra conversación/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(w.posts).toEqual([]);
    await pickMore('Finalizar');
    await userEvent.click(screen.getByRole('button', { name: 'Sí, finalizar' }));
    await waitFor(() => expect(w.posts.map((p) => p.path)).toContain('/conversations/c1/close'));
    expect(await screen.findByText(/está finalizada/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Más acciones' })).not.toBeInTheDocument();
  });

  it('si el servidor rechaza una acción (409), muestra su motivo', async () => {
    const w = world({ convs: [conv({ status: 'pending', can: { reply: true, note: true, accept: true, take: false, close: true, transfer: false, share: false } })] });
    const routes = server(w);
    routes['POST /conversations/c1/accept'] = () => err(409, 'CONVERSATION_STATE', 'La conversación no está pendiente de aceptar');
    mockApi(routes);
    renderApp('/inbox/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Aceptar' }));
    expect(await screen.findByText('La conversación no está pendiente de aceptar')).toBeInTheDocument();
  });

  it('el aviso de la ventana de 24 h cuenta cuánto queda o dice que se cerró', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/Puedes escribir libremente: quedan 2\d h/)).toBeInTheDocument();
  });

  it('la ventana cerrada se avisa también en el encabezado', async () => {
    const w = world({ convs: [conv({ window: { open: false, expires_at: ago(HOUR) } })] });
    mockApi(server(w));
    renderApp('/inbox/c1');
    expect(await screen.findByText('Ventana de 24 h cerrada')).toBeInTheDocument();
  });
});

describe('Inbox · mensajes automáticos', () => {
  it('un mensaje automático del departamento (saludo, fuera de horario) se ve como «Mensaje automático», sin nombre de persona, y con su estado de envío', async () => {
    const w = world({ messages: { c1: [msg({ id: 'm1' }), msg({ id: 'm2', direction: 'out', sender_type: 'automation', author: null, text: 'Hola, gracias por escribir a Barbería Norte.', status: 'sent', sent_at: ago(4 * MIN) })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('Hola, gracias por escribir a Barbería Norte.')).toBeInTheDocument();
    expect(log.getByText('Mensaje automático')).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Enviado' })).toBeInTheDocument();
  });

  it('uno que no salió muestra el motivo y se puede reintentar, igual que los demás', async () => {
    const w = world({ messages: { c1: [msg({ id: 'm1' }), msg({ id: 'm3', direction: 'out', sender_type: 'automation', author: null, text: 'Estamos fuera de horario.', status: 'failed', error: 'WhatsApp rechazó el mensaje' })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('WhatsApp rechazó el mensaje')).toBeInTheDocument();
    expect(log.getByText('Mensaje automático')).toBeInTheDocument();
    expect(log.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
  });
});

describe('Inbox · estrella por persona (v10b)', () => {
  it('la cabecera trae la estrella: «Destacar la conversación» la pone (PUT) y «Quitar de destacadas» la quita (DELETE)', async () => {
    const calls: string[] = [];
    let fav = false;
    const w = world({});
    const routes = server(w);
    routes['GET /conversations/c1'] = () => ({ body: conv({ favorite: fav }) });
    routes['PUT /conversations/c1/favorite'] = () => { calls.push('PUT'); fav = true; return { body: conv({ favorite: true }) }; };
    routes['DELETE /conversations/c1/favorite'] = () => { calls.push('DELETE'); fav = false; return { body: conv({ favorite: false }) }; };
    mockApi(routes);
    renderApp('/inbox/c1');
    const star = await screen.findByRole('button', { name: 'Destacar la conversación' });
    expect(star).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(star);
    await waitFor(() => expect(calls).toEqual(['PUT']));
    const off = await screen.findByRole('button', { name: 'Quitar de destacadas' });
    expect(off).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(off);
    await waitFor(() => expect(calls).toEqual(['PUT', 'DELETE']));
  });
});

describe('Inbox · mensajes escritos desde el teléfono (v9)', () => {
  it('el mensaje que se escribió en el teléfono de la línea lleva «Desde el teléfono» (sin nombre de persona); los de la plataforma y los del cliente no', async () => {
    const w = world({
      messages: {
        c1: [
          msg({ id: 'm1', text: 'Hola, ¿hay turno?' }),
          out('m2', 'Respuesta desde la plataforma', 'sent'),
          msg({ id: 'm3', direction: 'out', sender_type: 'human', author: null, text: 'Te confirmo desde el celular', status: 'sent', extra: { origin: 'device' } }),
        ],
      },
    });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('Te confirmo desde el celular')).toBeInTheDocument();
    expect(log.getAllByText(/Desde el teléfono/)).toHaveLength(1);
    expect(log.getByText('Te confirmo desde el celular').closest('div')!.textContent).toMatch(/Desde el teléfono/);
    expect(log.getByText('Respuesta desde la plataforma').closest('div')!.textContent).not.toMatch(/Desde el teléfono/);
  });

  it('la burbuja usa la sombra mínima del chat, no la de los paneles', async () => {
    const w = world({ messages: { c1: [msg({ id: 'm1', text: 'Hola, ¿hay turno?' })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    const bubble = (await log.findByText('Hola, ¿hay turno?')).closest('div.relative')!;
    expect(bubble.className).toContain('[box-shadow:var(--bubble-shadow)]');
    expect(bubble.className).not.toContain('shadow-sm');
  });
});

describe('Inbox · SLA', () => {
  const sla = (state: NonNullable<Conversation['sla']>['state'], dueInMs: number | null, over: Partial<NonNullable<Conversation['sla']>> = {}): NonNullable<Conversation['sla']> => ({
    kind: 'first',
    state,
    started_at: ago(5 * MIN),
    due_at: dueInMs === null ? null : new Date(Date.now() + dueInMs).toISOString(),
    response_seconds: null,
    ...over,
  });

  it('el listado muestra el cronómetro de cada conversación: al día, en riesgo, vencida y en pausa; «respondida» no estorba en el listado', async () => {
    const w = world({
      convs: [
        conv({ id: 'c1', contact: { id: 'k1', name: 'Ana Torres', phone: null }, sla: sla('ok', 9.5 * MIN) }),
        conv({ id: 'c2', contact: { id: 'k2', name: 'Bruno Díaz', phone: null }, sla: sla('risk', 1.5 * MIN) }),
        conv({ id: 'c3', contact: { id: 'k3', name: 'Carla Ruiz', phone: null }, sla: sla('late', -4.5 * MIN) }),
        conv({ id: 'c4', contact: { id: 'k4', name: 'Diego Paz', phone: null }, sla: sla('paused', 10 * MIN) }),
        conv({ id: 'c5', contact: { id: 'k5', name: 'Elena Vega', phone: null }, sla: sla('done', null, { response_seconds: 300 }) }),
        conv({ id: 'c6', contact: { id: 'k6', name: 'Fabio Ríos', phone: null }, sla: null }),
      ],
      counts: { working: 6, pending: 0, closed: 0, unread: 0 },
    });
    mockApi(server(w));
    renderApp('/inbox');
    expect(within(await screen.findByRole('link', { name: 'Ana Torres' })).getByLabelText('SLA al día: responder en 10 min')).toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Bruno Díaz' })).getByLabelText('SLA en riesgo: vence en 2 min')).toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Carla Ruiz' })).getByLabelText('SLA vencido hace 5 min')).toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Diego Paz' })).getByLabelText('SLA en pausa: fuera de horario')).toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Elena Vega' })).queryByLabelText(/Respondió en/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Fabio Ríos' })).queryByLabelText(/SLA/)).not.toBeInTheDocument();
  });

  it('el encabezado del hilo muestra el cronómetro, también el tiempo que tardó en responder, con la explicación al pasar el cursor', async () => {
    const w = world({ convs: [conv({ sla: sla('late', -11.5 * MIN) })] });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const chip = await screen.findByLabelText('SLA vencido hace 12 min');
    expect(chip).toHaveAttribute('title', expect.stringContaining('Primera respuesta'));
    expect(chip).toHaveTextContent('12 min'); // solo el tiempo, sin palabras (v13 S1.4)
    expect(chip).not.toHaveTextContent(/Vencida/);
  });

  it('una respuesta ya dada se ve en el hilo como «Respondió en…» (tiempo abierto)', async () => {
    mockApi(server(world({ convs: [conv({ status: 'waiting', sla: sla('done', null, { response_seconds: 720 }) })] })));
    renderApp('/inbox/c1');
    expect(await screen.findByLabelText('Respondió en 12 min')).toBeInTheDocument();
  });

  it('el cronómetro de una respuesta posterior se explica distinto al de la primera', async () => {
    mockApi(server(world({ convs: [conv({ sla: sla('risk', 2 * MIN, { kind: 'followup' }) })] })));
    renderApp('/inbox/c1');
    const chip = await screen.findByLabelText(/SLA en riesgo: vence en \d+ min/);
    expect(chip).toHaveAttribute('title', expect.stringContaining('Respuesta al último mensaje del cliente'));
  });

  it('el filtro «Tiempo de respuesta» pide al servidor justo eso y cuenta como filtro puesto', async () => {
    const api = mockApi(server(world(), ME_ADMIN));
    renderApp('/inbox');
    await screen.findByRole('link', { name: 'Ana Torres' });
    expect(api.last('GET /conversations')!.query.get('sla')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Filtros/ }));
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Tiempo de respuesta' }), 'late');
    await waitFor(() => expect(api.last('GET /conversations')!.query.get('sla')).toBe('late'));
    expect(screen.getByRole('button', { name: /Filtros\s*1/ })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tiempo de respuesta' }), 'risk');
    await waitFor(() => expect(api.last('GET /conversations')!.query.get('sla')).toBe('risk'));
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
    await waitFor(() => expect(api.last('GET /conversations')!.query.get('sla')).toBeNull());
  });
});

describe('Inbox · plantillas de WhatsApp', () => {
  const tpl = (over: Partial<Template> = {}): Template => ({
    id: 't1',
    channel_id: 'ch1',
    name: 'recordatorio_cita',
    language: 'es',
    category: 'utility',
    status: 'approved',
    parameter_format: 'positional',
    header: null,
    body: 'Hola {{1}}, tu cita es el {{2}}.',
    footer: 'Barbería Norte',
    buttons: [{ type: 'quick_reply', text: 'Confirmar', url: null, phone: null }],
    variables: [{ id: 'body:1', part: 'body', key: '1', buttonIndex: null, example: 'Ana' }, { id: 'body:2', part: 'body', key: '2', buttonIndex: null, example: 'viernes 24' }],
    header_media: null,
    inbox_sendable: true,
    inbox_unsupported_reason: null,
    default_media: null,
    sendable: true,
    unsupported_reason: null,
    rejected_reason: null,
    synced_at: ago(5 * MIN),
    ...over,
  });
  const list = (items: Template[], over: Partial<TemplateList> = {}): TemplateList => ({ items, synced_at: ago(5 * MIN), sync_error: null, ...over });
  const welcome = tpl({ id: 't2', name: 'bienvenida', body: 'Hola, gracias por escribirnos.', variables: [], buttons: [], footer: null });
  const promo = tpl({ id: 't3', name: 'promo_corte', category: 'marketing', body: 'Este mes tu corte tiene 20% de descuento.', variables: [], buttons: [] });
  const blocked = tpl({ id: 't4', name: 'catalogo_imagen', sendable: false, unsupported_reason: 'Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos', inbox_sendable: false, inbox_unsupported_reason: 'Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos', variables: [] });
  const open = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Plantillas' }));
    return within(await screen.findByRole('dialog', { name: 'Enviar una plantilla' }));
  };
  const NO_REPLY: Conversation['can'] = { reply: false, note: true, accept: false, take: false, close: false, transfer: false, share: false };

  it('el botón «Plantillas» está para quien puede responder (también dentro de las 24 h)', async () => {
    mockApi(server(world({ templates: list([tpl()]) })));
    renderApp('/inbox/c1');
    expect(await screen.findByRole('button', { name: 'Plantillas' })).toBeInTheDocument();
  });

  it('quien solo puede mirar y dejar notas no tiene el botón «Plantillas»', async () => {
    mockApi(server(world({ convs: [conv({ can: NO_REPLY })] })));
    renderApp('/inbox/c1');
    await screen.findByRole('heading', { name: 'Ana Torres' });
    await screen.findByRole('textbox', { name: 'Nota interna' });
    expect(screen.queryByRole('button', { name: 'Plantillas' })).not.toBeInTheDocument();
  });

  it('con la ventana de 24 h cerrada, el redactor lo explica y manda a «Plantillas»', async () => {
    mockApi(server(world({ convs: [conv({ window: { open: false, expires_at: null } })], templates: list([tpl()]) })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/solo permite escribirle con una plantilla aprobada: usa el botón «Plantillas»/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Plantillas' })).toBeEnabled();
  });

  it('el selector lista las plantillas de la conexión (enviables) y aparte las que no se pueden enviar, con su motivo; busca, filtra por categoría y avisa del cobro', async () => {
    mockApi(server(world({ templates: list([tpl(), welcome, promo, blocked]) })));
    renderApp('/inbox/c1');
    const d = await open();
    const items = within(await d.findByRole('list', { name: 'Plantillas' }));
    expect(items.getAllByRole('listitem').map((li) => li.querySelector('b')!.textContent)).toEqual(['recordatorio_cita', 'bienvenida', 'promo_corte']);
    expect(d.getByText(/Meta cobra cada plantilla que se envía/)).toBeInTheDocument();
    expect(d.getByText(/Sincronizadas con Meta:/)).toBeInTheDocument();
    // las que no se envían, con su motivo
    await userEvent.click(d.getByText('No se pueden enviar desde aquí (1)'));
    expect(within(d.getByRole('list', { name: 'Plantillas no disponibles' })).getByText('Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos')).toBeInTheDocument();
    // búsqueda y categoría
    await userEvent.type(d.getByRole('searchbox', { name: 'Buscar plantilla' }), 'descuento');
    expect(items.getAllByRole('listitem')).toHaveLength(1);
    await userEvent.clear(d.getByRole('searchbox', { name: 'Buscar plantilla' }));
    await userEvent.selectOptions(d.getByRole('combobox', { name: 'Categoría' }), 'marketing');
    expect(items.getAllByRole('listitem')).toHaveLength(1);
    await userEvent.selectOptions(d.getByRole('combobox', { name: 'Categoría' }), 'authentication');
    expect(d.getByText(/No hay plantillas que coincidan/)).toBeInTheDocument();
  });

  it('sin plantillas lo explica', async () => {
    mockApi(server(world({ templates: list([]) })));
    renderApp('/inbox/c1');
    expect(await (await open()).findByText(/Esta conexión aún no tiene plantillas/)).toBeInTheDocument();
  });

  it('si Meta no pudo actualizarlas, avisa y muestra las que se tenían', async () => {
    mockApi(server(world({ templates: list([welcome], { sync_error: 'Meta no respondió' }) })));
    renderApp('/inbox/c1');
    const d = await open();
    expect(await d.findByText(/No se pudieron actualizar las plantillas con Meta \(Meta no respondió\)/)).toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Usar la plantilla bienvenida (es)' })).toBeInTheDocument();
  });

  it('con variables: la vista previa se llena al escribir, los atajos insertan datos del contacto y de quien escribe, y se envía con los valores recortados', async () => {
    const w = world({ templates: list([tpl()]) });
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla recordatorio_cita (es)' }));
    const form = within(await screen.findByRole('dialog', { name: 'Plantilla recordatorio_cita' }));
    const preview = form.getByRole('group', { name: 'Vista previa' });
    expect(preview).toHaveTextContent('Hola {{1}}, tu cita es el {{2}}.');
    expect(preview).toHaveTextContent('Barbería Norte');
    expect(preview).toHaveTextContent('Confirmar');
    expect(form.getByText('Ejemplo: Ana')).toBeInTheDocument();
    await userEvent.click(form.getByRole('button', { name: 'Usar primer nombre en Variable 1' }));
    expect(form.getByLabelText('Variable 1')).toHaveValue('Ana');
    await userEvent.type(form.getByLabelText('Variable 2'), '  viernes 24 ');
    expect(preview).toHaveTextContent('Hola Ana, tu cita es el viernes 24.');
    await userEvent.click(form.getByRole('button', { name: 'Usar mi nombre en Variable 2' }));
    expect(form.getByLabelText('Variable 2')).toHaveValue('Luis Navas');
    await userEvent.clear(form.getByLabelText('Variable 2'));
    await userEvent.type(form.getByLabelText('Variable 2'), '  viernes 24 ');
    await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
    await waitFor(() => expect(w.posts.at(-1)).toEqual({ path: '/conversations/c1/template', body: { template_id: 't1', params: { 'body:1': 'Ana', 'body:2': 'viernes 24' } } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // y aparece en el hilo como plantilla
    expect(await screen.findByText('recordatorio_cita')).toBeInTheDocument();
  });

  it('antes de enviar valida que cada variable tenga valor', async () => {
    const w = world({ templates: list([tpl()]) });
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla recordatorio_cita (es)' }));
    const form = within(await screen.findByRole('dialog', { name: 'Plantilla recordatorio_cita' }));
    await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
    expect(form.getAllByText('Escribe un valor')).toHaveLength(2);
    expect(w.posts.filter((p) => p.path.endsWith('/template'))).toEqual([]);
  });

  it('sin variables se envía directo, y «Volver» regresa a la lista', async () => {
    const w = world({ templates: list([tpl(), welcome]) });
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla recordatorio_cita (es)' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Plantilla recordatorio_cita' })).getByRole('button', { name: 'Volver' }));
    await userEvent.click(await within(await screen.findByRole('dialog', { name: 'Enviar una plantilla' })).findByRole('button', { name: 'Usar la plantilla bienvenida (es)' }));
    const plain = within(await screen.findByRole('dialog', { name: 'Plantilla bienvenida' }));
    expect(plain.getByText(/no tiene variables: se envía tal como está/)).toBeInTheDocument();
    await userEvent.click(plain.getByRole('button', { name: 'Enviar plantilla' }));
    await waitFor(() => expect(w.posts.at(-1)).toEqual({ path: '/conversations/c1/template', body: { template_id: 't2', params: {} } }));
  });

  it('una de marketing avisa del cobro y del permiso del cliente; fuera de las 24 h lo indica', async () => {
    mockApi(server(world({ convs: [conv({ window: { open: false, expires_at: null } })], templates: list([promo]) })));
    renderApp('/inbox/c1');
    await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla promo_corte (es)' }));
    const form = within(await screen.findByRole('dialog', { name: 'Plantilla promo_corte' }));
    expect(form.getByText(/Es una plantilla de marketing: Meta la cobra por mensaje y el cliente debe haber aceptado recibir promociones/)).toBeInTheDocument();
    expect(form.getByText('Fuera de las 24 h')).toBeInTheDocument();
  });

  it('si el servidor dice qué variable no vale, se marca en su campo; si la plantilla ya no está disponible, se explica y no se cierra', async () => {
    const w = world({
      templates: list([tpl()]),
      onTemplate: (b) => (b.params['body:2'] === 'mal' ? { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'Revisa los datos', request_id: 'r1', details: [{ path: 'params.body:2', code: 'invalid_param', message: 'No puede tener más de 3 espacios seguidos' }] } } } : err(409, 'TEMPLATE_NOT_AVAILABLE', 'Meta la pausó (suele ser por baja calidad)')),
    });
    mockApi(server(w));
    renderApp('/inbox/c1');
    await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla recordatorio_cita (es)' }));
    const form = within(await screen.findByRole('dialog', { name: 'Plantilla recordatorio_cita' }));
    await userEvent.type(form.getByLabelText('Variable 1'), 'Ana');
    await userEvent.type(form.getByLabelText('Variable 2'), 'mal');
    await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
    expect(await form.findByText('No puede tener más de 3 espacios seguidos')).toBeInTheDocument();
    await userEvent.clear(form.getByLabelText('Variable 2'));
    await userEvent.type(form.getByLabelText('Variable 2'), 'viernes');
    await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
    expect(await form.findByRole('alert')).toHaveTextContent('Meta la pausó (suele ser por baja calidad)');
    expect(screen.getByRole('dialog', { name: 'Plantilla recordatorio_cita' })).toBeInTheDocument();
  });

  it('en el hilo, una plantilla se ve con su nombre, el texto armado y sus botones', async () => {
    const sent = out('m9', 'Hola Ana, tu cita es el viernes 24.\n\nBarbería Norte', 'sent', { kind: 'template', template: { name: 'recordatorio_cita', language: 'es', category: 'utility', buttons: [{ type: 'quick_reply', text: 'Confirmar', url: null, phone: null }] } });
    mockApi(server(world({ messages: { c1: [msg(), sent] } })));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('recordatorio_cita')).toBeInTheDocument();
    expect(log.getByText(/Hola Ana, tu cita es el viernes 24\./)).toBeInTheDocument();
    expect(within(log.getByLabelText('Botones de la plantilla')).getByText('Confirmar')).toBeInTheDocument();
    expect(log.getByRole('img', { name: 'Enviado' })).toBeInTheDocument();
  });

  describe('con archivo en el encabezado (ADR-86)', () => {
    const photo = tpl({ id: 't9', name: 'catalogo_imagen', body: 'Mira el catálogo.', variables: [], buttons: [], header: { format: 'image', text: null }, header_media: 'image', sendable: false, unsupported_reason: 'Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos' });
    const LIBRARY = { folders: [], items: [{ id: 'x1', name: 'Oferta.jpg', description: null, kind: 'image', mime_type: 'image/jpeg', size_bytes: 2048, folder_id: null, usable_by_advisors: true, usable_by_ai: false, state: 'ready', scan_status: 'clean', created_at: ago(HOUR), archived_at: null }], next_cursor: null, usage: null, access: { manage: false }, storage_available: true };
    const png = () => new File(['png'], 'logo.png', { type: 'image/png' });
    /** Sube a un servidor de mentira: la subida es un fetch directo con el archivo como cuerpo. */
    function stubUpload(uploads: string[]) {
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes('/attachments')) return real(input, init);
        uploads.push(url);
        return new Response(JSON.stringify({ id: 'a9', kind: 'image', mime_type: 'image/png', filename: 'logo.png', size_bytes: 3, scan_status: 'clean' }), { status: 201, headers: { 'content-type': 'application/json' } });
      });
    }
    async function choose(w: World, extra: Record<string, Handler> = {}, uploads?: string[]) {
      mockApi({ ...server(w), ...extra });
      if (uploads) stubUpload(uploads); // después de mockApi, que también sustituye fetch
      renderApp('/inbox/c1');
      await userEvent.click(await (await open()).findByRole('button', { name: 'Usar la plantilla catalogo_imagen (es)' }));
      return within(await screen.findByRole('dialog', { name: 'Plantilla catalogo_imagen' }));
    }

    it('la plantilla con imagen se ofrece en el selector con su marca y pide el archivo antes de enviar', async () => {
      const w = world({ templates: list([welcome, photo]) });
      const form = await choose(w);
      expect(form.getByRole('group', { name: 'Archivo del encabezado' })).toHaveTextContent('Esta plantilla lleva una imagen JPEG o PNG en el encabezado');
      expect(form.getByText('Todavía no elegiste el archivo.')).toBeInTheDocument();
      await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
      expect(await form.findByText('Elige el archivo del encabezado para enviar la plantilla.')).toBeInTheDocument();
      expect(w.posts.filter((p) => p.path.endsWith('/template'))).toEqual([]);
    });

    it('un archivo subido se envía como adjunto del encabezado', async () => {
      const uploads: string[] = [];
      const w = world({ templates: list([photo]) });
      const form = await choose(w, {}, uploads);
      await userEvent.upload(form.getByLabelText('Subir el archivo del encabezado'), png());
      expect(await form.findByText(/Se enviará: logo.png/)).toBeInTheDocument();
      await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
      await waitFor(() => expect(w.posts.at(-1)).toEqual({ path: '/conversations/c1/template', body: { template_id: 't9', params: {}, header_attachment_id: 'a9' } }));
      expect(uploads).toEqual(['/v1/conversations/c1/attachments']);
    });

    it('un archivo del tipo equivocado se rechaza al elegirlo, sin subir nada', async () => {
      const uploads: string[] = [];
      const form = await choose(world({ templates: list([photo]) }), {}, uploads);
      await userEvent.upload(form.getByLabelText('Subir el archivo del encabezado'), new File(['x'], 'precios.pdf', { type: 'application/pdf' }), { applyAccept: false });
      expect(await form.findByText('El encabezado de esta plantilla necesita una imagen JPEG o PNG.')).toBeInTheDocument();
      expect(uploads).toEqual([]);
    });

    it('con archivo por defecto no hay que elegir nada: se envía sin archivo y el servidor usa el de la plantilla', async () => {
      const w = world({ templates: list([{ ...photo, default_media: { asset_id: 'x1', name: 'Oferta.jpg', format: 'image' } }]) });
      const form = await choose(w);
      expect(form.getByText(/Se enviará: Oferta.jpg \(archivo por defecto de la plantilla\)/)).toBeInTheDocument();
      await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
      await waitFor(() => expect(w.posts.at(-1)).toEqual({ path: '/conversations/c1/template', body: { template_id: 't9', params: {} } }));
    });

    it('un archivo de la biblioteca se envía por su id', async () => {
      const w = world({ templates: list([photo]) });
      const form = await choose(w, { 'GET /library': () => ({ body: LIBRARY }), 'GET /library/assets/x1/url': () => ({ body: { url: 'https://storage.test/x1', expires_at: ago(-HOUR), kind: 'image', mime_type: 'image/jpeg', name: 'Oferta.jpg' } }) });
      await userEvent.click(await form.findByRole('button', { name: 'Elegir de la biblioteca' }));
      const picker = within(await screen.findByRole('dialog', { name: 'Archivo del encabezado' }));
      await userEvent.click(await picker.findByText('Oferta.jpg'));
      await userEvent.click(picker.getByRole('button', { name: 'Usar este archivo' }));
      expect(await form.findByText(/Se enviará: Oferta.jpg \(de la biblioteca\)/)).toBeInTheDocument();
      await userEvent.click(form.getByRole('button', { name: 'Enviar plantilla' }));
      await waitFor(() => expect(w.posts.at(-1)).toEqual({ path: '/conversations/c1/template', body: { template_id: 't9', params: {}, header_asset_id: 'x1' } }));
    });

    it('sin acceso a la biblioteca no se ofrece «Elegir de la biblioteca»', async () => {
      const form = await choose(world({ templates: list([photo]) }));
      expect(form.getByRole('button', { name: 'Subir un archivo' })).toBeInTheDocument();
      expect(form.queryByRole('button', { name: 'Elegir de la biblioteca' })).not.toBeInTheDocument();
    });
  });
});

describe('Inbox · cuentas conectadas con Zernio (ADR-82)', () => {
  const social = (network: 'facebook' | 'instagram' | 'whatsapp', over: Partial<Conversation> = {}): Conversation =>
    conv({ channel: { id: 'chz', name: 'Cuenta Norte', state: 'active', kind: 'social', network }, contact: { id: 'k1', name: 'Pedro Gómez', phone: null }, ...over });
  const closed = (hoursAgo: number, humanHours?: number): Partial<Conversation> => ({
    last_inbound_at: ago(hoursAgo * HOUR),
    window: { open: false, expires_at: ago((hoursAgo - 24) * HOUR), ...(humanHours ? { human_until: new Date(Date.now() + humanHours * HOUR).toISOString() } : {}) },
  });

  it('dentro de las 24 h se responde desde aquí: adjuntar y programar sí, plantillas no; lo escrito fuera se rotula', async () => {
    const w = world({ convs: [social('facebook')], messages: { c1: [msg({ text: 'Claro, te cuento', direction: 'out', sender_type: 'human', author: null, extra: { origin: 'external' } })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const log = within(await screen.findByRole('log', { name: 'Mensajes' }));
    expect(await log.findByText('Claro, te cuento')).toBeInTheDocument();
    expect(log.getByText(/Fuera de Sales Smart/)).toBeInTheDocument();
    expect(screen.queryByText(/Desde el teléfono/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjuntar archivo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Programar mensaje' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Plantillas' })).not.toBeInTheDocument();
    expect(screen.queryByText(/solo puede escribirle una persona/)).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Mensaje' }), 'Con gusto');
    await userEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(w.posts).toEqual([{ path: '/conversations/c1/messages', body: { text: 'Con gusto' } }]));
    expect(screen.getAllByText('Messenger').length).toBeGreaterThan(0);
  });

  it('Messenger pasadas las 24 h y antes de 7 días: una persona escribe a mano, con el aviso y sin programar', async () => {
    mockApi(server(world({ convs: [social('facebook', closed(30, 130))] })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/solo puede escribirle una persona, a mano/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Mensaje' })).toBeEnabled();
    expect(screen.getByText(/Solo a mano: quedan 5 días/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Programar mensaje' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Plantillas' })).not.toBeInTheDocument();
  });

  it('Messenger pasados los 7 días: solo queda la nota interna', async () => {
    mockApi(server(world({ convs: [social('facebook', closed(8 * 24))] })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/Pasaron más de 7 días desde el último mensaje del cliente/)).toBeInTheDocument();
    expect(screen.getByText('Plazo de 7 días cerrado')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Nota interna' })).toBeEnabled();
    expect(screen.queryByRole('textbox', { name: 'Mensaje' })).not.toBeInTheDocument();
  });

  it('WhatsApp por Zernio pasadas las 24 h: manda a «Plantillas», como el WhatsApp oficial (82.4a)', async () => {
    mockApi(server(world({ convs: [social('whatsapp', closed(30))] })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/solo permite escribirle con una plantilla aprobada: usa el botón «Plantillas»/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Plantillas' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Nota interna' })).toBeEnabled();
  });

  it('con la cuenta desconectada se explica dónde arreglarlo', async () => {
    mockApi(server(world({ convs: [social('instagram', { channel: { id: 'chz', name: 'Cuenta Norte', state: 'disabled', kind: 'social', network: 'instagram' }, can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } })] })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/La cuenta conectada de esta conversación está desconectada/)).toBeInTheDocument();
  });
});

describe('Inbox · canal de GoHighLevel (M7.4)', () => {
  const ghl = (over: Partial<Conversation> = {}): Conversation =>
    conv({ channel: { id: 'chg', name: 'GoHighLevel', state: 'active', kind: 'ghl' }, window: { open: true, expires_at: null }, last_inbound_at: ago(72 * HOUR), ...over });

  it('no tiene ventana de 24 h: se puede responder pasados varios días, sin avisos de WhatsApp, y el mensaje sale', async () => {
    const w = world({ convs: [ghl()], messages: { c1: [msg({ text: 'Hola por SMS' })] } });
    mockApi(server(w));
    renderApp('/inbox/c1');
    const box = await screen.findByRole('textbox', { name: 'Mensaje' });
    expect(box).toBeEnabled();
    expect(screen.queryByText(/Pasaron más de 24 horas/)).not.toBeInTheDocument();
    await userEvent.type(box, 'Con gusto te ayudo');
    await userEvent.click(screen.getByRole('button', { name: 'Enviar' }));
    await waitFor(() => expect(w.posts).toEqual([{ path: '/conversations/c1/messages', body: { text: 'Con gusto te ayudo' } }]));
  });

  it('por GoHighLevel solo hay texto: no ofrece plantillas, adjuntar ni programar', async () => {
    mockApi(server(world({ convs: [ghl()] })));
    renderApp('/inbox/c1');
    await screen.findByRole('textbox', { name: 'Mensaje' });
    expect(screen.queryByRole('button', { name: 'Plantillas' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Adjuntar archivo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Programar mensaje' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Respuestas rápidas' })).toBeInTheDocument(); // las respuestas rápidas sí sirven
  });

  it('en WhatsApp (o sin tipo de canal) siguen todos los botones', async () => {
    mockApi(server(world({ convs: [conv()] })));
    renderApp('/inbox/c1');
    await screen.findByRole('textbox', { name: 'Mensaje' });
    expect(screen.getByRole('button', { name: 'Plantillas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjuntar archivo' })).toBeInTheDocument();
  });

  it('con la conexión de GoHighLevel rechazada o desconectada explica a quién acudir, sin hablar de WhatsApp', async () => {
    const off = ghl({ channel: { id: 'chg', name: 'GoHighLevel', state: 'disabled', kind: 'ghl' }, can: { reply: false, note: true, accept: false, take: false, close: true, transfer: false, share: false } });
    mockApi(server(world({ convs: [off] })));
    renderApp('/inbox/c1');
    expect(await screen.findByText(/conexión con GoHighLevel está desconectada o su token fue rechazado/)).toBeInTheDocument();
    expect(screen.queryByText(/conexión de WhatsApp/)).not.toBeInTheDocument();
  });

  describe('inscribir en un flujo (M7.5)', () => {
    interface FlowWorld { posts: unknown[]; history: Array<Record<string, unknown>>; workflows: Array<{ id: string; name: string; enrollable: boolean }>; fail?: () => ReturnType<Handler>; listFail?: () => ReturnType<Handler>; refreshes: number }
    const flows = (over: Partial<FlowWorld> = {}): FlowWorld => ({
      posts: [],
      history: [],
      refreshes: 0,
      workflows: [{ id: 'wf000000000001', name: 'Bienvenida', enrollable: true }, { id: 'wf000000000002', name: 'Seguimiento de citas', enrollable: true }, { id: 'wf000000000003', name: 'Borrador interno', enrollable: false }],
      ...over,
    });
    const withFlows = (w: ReturnType<typeof world>, f: FlowWorld): Record<string, Handler> => ({
      ...server(w),
      'GET /ghl/workflows': (c) => {
        if (c.query.get('refresh')) f.refreshes += 1;
        return f.listFail ? f.listFail() : { body: { items: f.workflows, fetched_at: new Date().toISOString() } };
      },
      'GET /ghl/contacts/k1/workflows': () => ({ body: { items: f.history } }),
      'POST /ghl/contacts/k1/workflows': (c) => {
        f.posts.push(c.body);
        if (f.fail) return f.fail();
        const wf = f.workflows.find((x) => x.id === (c.body as { workflow_id: string }).workflow_id)!;
        const row = { id: `en${f.posts.length}`, workflow: { id: wf.id, name: wf.name }, status: 'done', error: null, by: { id: 'u2', name: 'Luis Navas' }, created_at: new Date().toISOString() };
        f.history = [row, ...f.history];
        return { status: 201, body: row };
      },
    });
    const open = async (): Promise<ReturnType<typeof within>> => {
      // v13 S2.2: «Inscribir en un flujo» es un icono de la cabecera del chat (también sigue en la ficha del contacto)
      await userEvent.click(await screen.findByRole('button', { name: 'Inscribir en un flujo' }));
      return within(await screen.findByRole('dialog', { name: 'Inscribir a Ana Torres en un flujo' }));
    };

    it('solo se ofrece en conversaciones de GoHighLevel a quien las lleva; elige un flujo publicado, lo inscribe y el resultado queda en el historial', async () => {
      const w = world({ convs: [ghl()] });
      const f = flows();
      mockApi(withFlows(w, f));
      renderApp('/inbox/c1');
      const dlg = await open();
      const select = await dlg.findByLabelText('Flujo');
      expect(within(select).queryByRole('option', { name: 'Borrador interno' })).toBeNull(); // solo los publicados
      expect(dlg.getByRole('button', { name: 'Inscribir en el flujo' })).toBeDisabled();
      expect(dlg.getByText('Aún no se ha inscrito en ningún flujo.')).toBeInTheDocument();
      await userEvent.selectOptions(select, 'wf000000000002');
      await userEvent.click(dlg.getByRole('button', { name: 'Inscribir en el flujo' }));
      await waitFor(() => expect(f.posts).toEqual([{ workflow_id: 'wf000000000002' }]));
      expect(await dlg.findByText('Inscrito en «Seguimiento de citas».')).toBeInTheDocument();
      const list = within(await dlg.findByRole('list'));
      expect(await list.findByText('Seguimiento de citas')).toBeInTheDocument();
      expect(list.getByText(/Luis Navas/)).toBeInTheDocument();
    });

    it('en una conversación de WhatsApp no aparece el botón', async () => {
      mockApi(withFlows(world({ convs: [conv()] }), flows()));
      renderApp('/inbox/c1');
      await userEvent.click(await screen.findByRole('button', { name: 'Datos del contacto' }));
      await screen.findByRole('complementary', { name: 'Datos del contacto' });
      expect(screen.queryByRole('button', { name: 'Inscribir en un flujo' })).not.toBeInTheDocument();
    });

    it('si GHL rechazó la inscripción se ve el motivo; si el servidor falla se muestra el error sin perder la elección', async () => {
      const f = flows({ fail: () => ({ status: 409, body: { error: { code: 'GHL_ALREADY_ENROLLED', message: 'Este contacto ya se inscribió en ese flujo hace menos de un minuto', request_id: 'r', details: [] } } }) });
      mockApi(withFlows(world({ convs: [ghl()] }), f));
      renderApp('/inbox/c1');
      const dlg = await open();
      await userEvent.selectOptions(await dlg.findByLabelText('Flujo'), 'wf000000000001');
      await userEvent.click(dlg.getByRole('button', { name: 'Inscribir en el flujo' }));
      expect(await dlg.findByRole('alert')).toHaveTextContent(/hace menos de un minuto/);
      expect(dlg.getByLabelText('Flujo')).toHaveValue('wf000000000001');
      f.fail = () => ({ status: 201, body: { id: 'en9', workflow: { id: 'wf000000000001', name: 'Bienvenida' }, status: 'failed', error: 'GoHighLevel rechazó la solicitud: el contacto ya está en el flujo', by: null, created_at: new Date().toISOString() } });
      await userEvent.click(dlg.getByRole('button', { name: 'Inscribir en el flujo' }));
      expect(await dlg.findByText(/GoHighLevel no lo inscribió en «Bienvenida»: GoHighLevel rechazó la solicitud/)).toBeInTheDocument();
    });

    it('sin conexión con GoHighLevel muestra el motivo del servidor y no ofrece inscribir', async () => {
      const f = flows({ listFail: () => ({ status: 409, body: { error: { code: 'GHL_NOT_CONNECTED', message: 'GoHighLevel no está conectado: el administrador debe revisar Configuración › GoHighLevel', request_id: 'r', details: [] } } }) });
      mockApi(withFlows(world({ convs: [ghl()] }), f));
      renderApp('/inbox/c1');
      const dlg = await open();
      expect(await dlg.findByRole('alert')).toHaveTextContent(/no está conectado/);
      expect(dlg.queryByRole('button', { name: 'Inscribir en el flujo' })).toBeNull();
    });

    it('«Actualizar lista» salta la memoria del servidor', async () => {
      const f = flows();
      mockApi(withFlows(world({ convs: [ghl()] }), f));
      renderApp('/inbox/c1');
      const dlg = await open();
      await dlg.findByLabelText('Flujo');
      await userEvent.click(dlg.getByRole('button', { name: 'Actualizar lista' }));
      await waitFor(() => expect(f.refreshes).toBe(1));
    });
  });
});
