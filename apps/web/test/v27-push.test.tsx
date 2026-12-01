// V27 — el service worker avisa a las pestañas sin textos; este navegador se da de baja al cerrar sesión o al entrar otra persona; los sonidos de la campana y del push; la tarjeta de estado.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testOutcome, unblockHelp } from '../src/features/settings/PushCard';
import { claimBrowserPush, dropBrowserPush, enablePush, PUSH_OWNER_KEY } from '../src/lib/push';
import { resetSoundLedger } from '../src/lib/soundDedupe';
import { lastSocket, sockets } from './fake-socket';
import { authed, ME_ADVISOR, mockApi, renderApp, resetWorld, type Handler } from './helpers';

const audio = vi.hoisted(() => ({ ready: true, play: vi.fn(() => true) }));
vi.mock('../src/lib/notifySound', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/lib/notifySound')>()), playIncomingSound: audio.play, soundReady: () => audio.ready, useSoundReady: () => audio.ready, unlockSound: () => { audio.ready = true; } }));

/** Un navegador con push: la suscripción que tiene (o no) y quién le manda mensajes desde el service worker. */
function fakeBrowser(subscribed = true) {
  const log: string[] = [];
  const handlers: Array<(e: MessageEvent) => void> = [];
  let sub: { endpoint: string; unsubscribe: () => Promise<boolean>; toJSON: () => unknown } | null = null;
  let made = 0;
  const make = () => {
    made += 1;
    const endpoint = `https://fcm.googleapis.com/fcm/send/n${made}`;
    return { endpoint, unsubscribe: () => { log.push(`unsubscribe ${endpoint}`); sub = null; return Promise.resolve(true); }, toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }) };
  };
  if (subscribed) sub = make();
  const registration = { pushManager: { getSubscription: () => Promise.resolve(sub), subscribe: () => { sub = make(); return Promise.resolve(sub); } } };
  const worker = {
    getRegistration: () => Promise.resolve(registration),
    register: () => Promise.resolve(registration),
    ready: Promise.resolve(registration),
    addEventListener: (_: string, fn: (e: MessageEvent) => void) => { handlers.push(fn); },
    removeEventListener: (_: string, fn: (e: MessageEvent) => void) => { handlers.splice(handlers.indexOf(fn), 1); },
    startMessages: () => undefined,
  };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: worker });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: () => Promise.resolve('granted') });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  return { log, endpoint: () => sub?.endpoint ?? null, say: (data: unknown) => { for (const h of handlers) h({ data } as MessageEvent); } };
}

beforeEach(() => {
  vi.unstubAllGlobals();
  resetWorld();
  resetSoundLedger();
  sockets.length = 0;
  audio.play.mockClear();
  audio.ready = true;
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker');
  Reflect.deleteProperty(window, 'isSecureContext');
});

describe('service worker (public/sw.js)', () => {
  async function pushIt(payload: Record<string, unknown>) {
    const posted: unknown[] = [];
    const shown: Array<[string, Record<string, unknown>]> = [];
    const handlers: Record<string, (e: unknown) => void> = {};
    const self = {
      addEventListener: (name: string, fn: (e: unknown) => void) => { handlers[name] = fn; },
      skipWaiting: () => undefined,
      clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve([{ postMessage: (m: unknown) => posted.push(m) }, { postMessage: (m: unknown) => posted.push(m) }]) },
      registration: { showNotification: (t: string, o: Record<string, unknown>) => { shown.push([t, o]); return Promise.resolve(); } },
      location: { origin: 'https://app.test' },
    };
    new Function('self', 'fetch', readFileSync('public/sw.js', 'utf8'))(self, () => Promise.reject(new Error('sin red')));
    const waits: Array<Promise<unknown>> = [];
    handlers['push']!({ data: { json: () => payload }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    return { posted, shown };
  }

  it('avisa a las pestañas SOLO con identificadores (ni título ni texto) y sigue mostrando la notificación sin silenciarla', async () => {
    const r = await pushIt({ title: 'Ana Torres', body: 'Mi cédula es 0912345678', message_id: 'm1', conversation_id: 'c1', tag: 'msg-m1', kind: 'msg', organization_id: 'o1', url: '/inbox/c1' });
    expect(r.posted).toHaveLength(2);
    expect(r.posted[0]).toEqual({ type: 'push-received', id: 'm1', tag: 'msg-m1', kind: 'msg', organization_id: 'o1', own: false });
    expect(JSON.stringify(r.posted)).not.toMatch(/Ana|0912345678|inbox/);
    expect(r.shown).toHaveLength(1);
    expect(r.shown[0]![1]).not.toHaveProperty('silent');
    expect(r.shown[0]![1]).not.toHaveProperty('renotify');
  });

  it('una venta lleva el id del aviso y si es propia; la prueba no manda nada a las pestañas', async () => {
    expect((await pushIt({ title: 'Nueva venta', notification_id: 'n1', kind: 'sale', organization_id: 'o1', own: true })).posted[0]).toMatchObject({ id: 'n1', own: true });
    const test = await pushIt({ title: 'Notificación de prueba', kind: 'test', force: true, organization_id: 'o1' });
    expect(test.posted).toEqual([]);
    expect(test.shown).toHaveLength(1);
  });
});

describe('este navegador y quién lo usa', () => {
  const routes = (subscribed = true): Record<string, Handler> => ({
    'POST /push/unsubscribe': () => ({ body: { subscribed: false, show_text: false } }),
    'POST /push/status': () => ({ body: { subscribed, show_text: false } }),
    'POST /push/subscribe': () => ({ body: { subscribed: true, show_text: false } }),
  });

  it('darse de baja avisa al servidor y cancela la suscripción; si el servidor falla, igual la cancela', async () => {
    const b = fakeBrowser();
    const api = mockApi({ ...routes(), 'POST /push/unsubscribe': () => ({ status: 500, body: {} }) });
    window.localStorage.setItem(PUSH_OWNER_KEY, 'u2');
    await dropBrowserPush();
    expect(api.count('POST /push/unsubscribe')).toBe(1);
    expect(b.log).toEqual(['unsubscribe https://fcm.googleapis.com/fcm/send/n1']);
    expect(window.localStorage.getItem(PUSH_OWNER_KEY)).toBeNull();
  });

  it('al entrar otra persona se cancela; la misma se conserva; sin dueño anotado se anota si es suya', async () => {
    const b = fakeBrowser();
    mockApi(routes());
    await claimBrowserPush('u2');
    expect(window.localStorage.getItem(PUSH_OWNER_KEY)).toBe('u2');
    await claimBrowserPush('u2');
    expect(b.log).toEqual([]);
    await claimBrowserPush('u9');
    expect(b.log).toHaveLength(1);
    expect(b.endpoint()).toBeNull();
  });

  it('activar siendo otra persona crea una suscripción NUEVA; la misma persona reutiliza la suya', async () => {
    const b = fakeBrowser();
    const api = mockApi(routes());
    window.localStorage.setItem(PUSH_OWNER_KEY, 'u1');
    await enablePush('A'.repeat(87), false, 'u2');
    expect(b.log).toEqual(['unsubscribe https://fcm.googleapis.com/fcm/send/n1']);
    expect(api.last('POST /push/subscribe')!.body).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/n2' });
    await enablePush('A'.repeat(87), false, 'u2');
    expect(b.log).toHaveLength(1);
  });

  const shell = (): Record<string, Handler> => ({
    ...authed(ME_ADVISOR),
    'GET /conversations': () => ({ body: { items: [], next_cursor: null, counts: { working: 0, pending: 0, closed: 0, unread: 0 } } }),
    'GET /conversations/options': () => ({ body: { queues: [], channels: [], owners: [], tags: [] } }),
    ...routes(),
  });

  it('cerrar sesión da de baja el navegador ANTES de salir', async () => {
    const b = fakeBrowser();
    const api = mockApi({ ...shell(), 'POST /auth/logout': () => ({ status: 204 }) });
    renderApp('/inbox');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Cerrar sesión' }))[0]!);
    await waitFor(() => expect(api.count('POST /auth/logout')).toBe(1));
    const order = api.calls.map((c) => c.path).filter((p) => p === '/push/unsubscribe' || p === '/auth/logout');
    expect(order).toEqual(['/push/unsubscribe', '/auth/logout']);
    expect(b.log).toHaveLength(1);
  });

  it('un aviso de la campana y un push suenan UNA vez por suceso; lo propio, otra empresa o el sonido apagado no suenan', async () => {
    const b = fakeBrowser();
    mockApi(shell());
    renderApp('/inbox');
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    lastSocket().fire('connect');
    lastSocket().fire('notification.created', { data: { notification_id: 'n1', type: 'task_assigned' } });
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    b.say({ type: 'push-received', id: 'n1', organization_id: 'o1', own: false }); // el mismo, por push
    await new Promise((r) => setTimeout(r, 1_700));
    expect(audio.play).toHaveBeenCalledTimes(1);
    b.say({ type: 'push-received', id: 'm7', organization_id: 'otra-empresa', own: false });
    b.say({ type: 'push-received', id: 'n8', organization_id: 'o1', own: true });
    lastSocket().fire('notification.created', { data: { notification_id: 'n9', type: 'sale_created', own: true } });
    await new Promise((r) => setTimeout(r, 200));
    expect(audio.play).toHaveBeenCalledTimes(1);
    b.say({ type: 'push-received', id: 'm2', organization_id: 'o1', own: false });
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
    window.localStorage.setItem('ss.sound.v1:u2:o1', 'off');
    await new Promise((r) => setTimeout(r, 1_600));
    lastSocket().fire('notification.created', { data: { notification_id: 'n10', type: 'mention' } });
    await new Promise((r) => setTimeout(r, 200));
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it('tarjeta de sonido: volumen recordado y, si está bloqueado, «Activar sonido»', async () => {
    audio.ready = false;
    mockApi({ ...shell(), 'GET /push/config': () => ({ body: { enabled: false, public_key: null } }) });
    renderApp('/settings/notifications');
    expect(await screen.findByText('El sonido está bloqueado hasta que toques la pantalla.')).toBeInTheDocument();
    const slider = screen.getByRole('slider', { name: /Volumen/ });
    expect(slider).toHaveValue('100');
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.change(slider, { target: { value: '40' } });
    expect(window.localStorage.getItem('ss.soundvol.v1:u2:o1')).toBe('40');
    expect(screen.getByText('40 %')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Probar el sonido' }));
    expect(audio.play).toHaveBeenLastCalledWith(40);
    expect(screen.getByText(/Las que no tienen responsable avisan a los administradores/)).toBeInTheDocument();
  });
});

describe('textos de la tarjeta de avisos', () => {
  it('dice qué probó y qué pasó', () => {
    expect(testOutcome({ sent: 2, gone: 0, failed: 0 })).toMatch(/^Aviso enviado a 2 navegadores\./);
    expect(testOutcome({ sent: 1, gone: 1, failed: 0 })).toMatch(/Otro navegador no lo recibió./);
    expect(testOutcome({ sent: 0, gone: 2, failed: 0 })).toMatch(/2 navegadores ya no estaban suscritos/);
    expect(testOutcome({ sent: 0, gone: 0, failed: 1 })).toMatch(/no aceptó el aviso/);
    expect(testOutcome({ sent: 0, gone: 0, failed: 0 })).toBe('No tienes ningún navegador activado.');
  });

  it('explica cómo desbloquear según el navegador', () => {
    expect(unblockHelp('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1')).toMatch(/Ajustes del iPhone/);
    expect(unblockHelp('Mozilla/5.0 Gecko/20100101 Firefox/140.0')).toMatch(/candado/);
    expect(unblockHelp('Mozilla/5.0 Chrome/140.0 Safari/537.36 Edg/140.0')).toMatch(/Permisos para este sitio/);
    expect(unblockHelp('Mozilla/5.0 Chrome/140.0 Safari/537.36')).toMatch(/icono junto a la dirección/);
    expect(unblockHelp('Mozilla/5.0 (Macintosh) Version/18.0 Safari/605.1.15')).toMatch(/En Safari/);
  });
});
