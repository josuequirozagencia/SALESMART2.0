import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, MetaApp } from '../src/lib/types';
import { authed, err, ME_ADMIN, mockApi, noSocial, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

const SECRET = 'abcdef0123456789abcdef0123456789';
const PATH = '/v1/channels/meta/webhook/9b7c0d4e-1111-4222-8333-444455556666';
const app = (over: Partial<MetaApp> = {}): MetaApp => ({
  app_id: '1860900395067844', app_name: 'Jakilu Academy', app_secret_last4: '6789', verify_token: 'ssv_token-de-verificacion-uno', webhook_path: PATH,
  webhook_url: `https://app.ejemplo.test${PATH}`, verified_at: null, created_at: '2026-12-03T15:00:00.000Z', updated_at: '2026-12-03T15:00:00.000Z', ...over,
});
const channel = (id: string, name: string, waba: string): Channel => ({
  id, provider: 'meta_cloud', is_official: true, name, status: 'active', waba_id: waba, phone_number_id: `10901234567${id.slice(-1)}0`,
  display_phone: '+593 98 421 7730', verified_name: 'Jakilu', token_last4: '0042', last_check_at: null, last_error: null, last_event_at: null, queue_id: null,
  created_at: '2026-12-03T15:00:00.000Z', updated_at: '2026-12-03T15:00:00.000Z',
});

function server(initial: MetaApp | null, opts: { vault?: boolean } = {}) {
  const s = { app: initial, bodies: [] as unknown[], routes: {} as Record<string, Handler> };
  s.routes = {
    ...authed(ME_ADMIN),
    ...noSocial(),
    'GET /channels': () => ({ body: { items: [channel('ch1', 'Ventas', '1234567890123'), channel('ch2', 'Admisiones', '1234567890123')], vault: { available: true } } }),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
    'GET /qr-channels': () => ({ body: { items: [], available: true, limits: { max_channels: 5 } } }),
    'GET /channels/meta/app': () => ({ body: { app: s.app, vault: { available: opts.vault ?? true } } }),
    'PUT /channels/meta/app': ({ body }) => { s.bodies.push(body); s.app = app({ app_id: (body as { app_id: string }).app_id }); return { body: s.app }; },
    'POST /channels/meta/app/verify-token': () => { s.app = app({ ...s.app, verify_token: 'ssv_token-de-verificacion-dos', verified_at: null }); return { body: s.app }; },
    'DELETE /channels/meta/app': () => { s.app = null; return { body: { removed: true } }; },
  };
  return s;
}

const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'App de Meta' }));
  const d = within(await screen.findByRole('dialog', { name: 'App de Meta de tu empresa' }));
  await d.findByRole('form', { name: 'Credenciales de la app de Meta' });
  return d;
};

describe('Configuración › Conexiones › App de Meta de la empresa (ADR-80)', () => {
  it('configura la app: valida en pantalla, manda las credenciales, el secreto no vuelve a verse y aparecen la dirección y el token para copiar', async () => {
    const user = userEvent.setup();
    const s = server(null);
    const api = mockApi(s.routes);
    renderApp('/settings/connections');
    const d = await open(user);
    expect(d.queryByRole('region', { name: 'Datos para pegar en Meta' })).not.toBeInTheDocument();

    await user.click(d.getByRole('button', { name: 'Guardar app' }));
    expect(d.getByText('Son solo dígitos. Cópialo del panel de tu app')).toBeInTheDocument();
    expect(d.getByText('Pega el App Secret completo, sin espacios')).toBeInTheDocument();
    expect(api.count('PUT /channels/meta/app')).toBe(0);

    await user.type(d.getByLabelText(/^App ID/), ' 1860900395067844 ');
    const secretInput = d.getByLabelText(/^App Secret/);
    expect(secretInput).toHaveAttribute('type', 'password');
    await user.type(secretInput, SECRET);
    await user.click(d.getByRole('button', { name: 'Guardar app' }));

    const data = within(await d.findByRole('region', { name: 'Datos para pegar en Meta' }));
    expect(s.bodies).toEqual([{ app_id: '1860900395067844', app_secret: SECRET }]);
    expect(d.getByText('App guardada. Meta aceptó el App ID y el App Secret.')).toBeInTheDocument();
    expect(d.getByLabelText(/^App Secret/)).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(d.getByText('Meta aún no la verifica')).toBeInTheDocument();

    await user.click(data.getByRole('button', { name: 'Copiar URL de devolución de llamada' }));
    expect(await navigator.clipboard.readText()).toBe(`https://app.ejemplo.test${PATH}`);
    await user.click(data.getByRole('button', { name: 'Copiar Token de verificación' }));
    expect(await navigator.clipboard.readText()).toBe('ssv_token-de-verificacion-uno');
  });

  it('si Meta no acepta las credenciales, explica el motivo y deja corregir sin volver a escribir', async () => {
    const user = userEvent.setup();
    const s = server(null);
    s.routes['PUT /channels/meta/app'] = () => err(400, 'META_APP_INVALID', 'Meta no aceptó ese App ID con ese App Secret. Cópialos de nuevo del panel de tu app');
    mockApi(s.routes);
    renderApp('/settings/connections');
    const d = await open(user);
    await user.type(d.getByLabelText(/^App ID/), '1860900395067844');
    await user.type(d.getByLabelText(/^App Secret/), SECRET);
    await user.click(d.getByRole('button', { name: 'Guardar app' }));
    expect(await d.findByText(/Meta no aceptó ese App ID/)).toBeInTheDocument();
    expect(d.getByLabelText(/^App Secret/)).toHaveValue(SECRET);
  });

  it('con la app verificada: estado, guía con la ruta para suscribir cada cuenta (una vez) y regenerar el token con confirmación', async () => {
    const user = userEvent.setup();
    const s = server(app({ verified_at: '2026-12-03T16:00:00.000Z' }));
    const api = mockApi(s.routes);
    renderApp('/settings/connections');
    expect(await screen.findByText('Con la app de Meta de tu empresa.')).toBeInTheDocument();
    const d = await open(user);
    expect(d.getByText(/Verificada por Meta el/)).toBeInTheDocument();
    expect(d.getByText(/••••6789/)).toBeInTheDocument();
    const steps = within(d.getByRole('list', { name: 'Pasos en Meta' }));
    expect(steps.getByText('messages')).toBeInTheDocument();
    expect(steps.getByLabelText('Ruta para la cuenta 1234567890123')).toHaveValue('1234567890123/subscribed_apps');
    expect(steps.getAllByRole('textbox')).toHaveLength(1);

    await user.click(d.getByRole('button', { name: 'Generar otro token' }));
    expect(api.count('POST /channels/meta/app/verify-token')).toBe(0);
    await user.click(d.getByRole('button', { name: 'Sí, generar otro token' }));
    await waitFor(() => expect(d.getByLabelText('Token de verificación')).toHaveValue('ssv_token-de-verificacion-dos'));
    expect(d.getByText('Token nuevo generado. Actualízalo en Meta.')).toBeInTheDocument();
    expect(d.getByText('Meta aún no la verifica')).toBeInTheDocument();
  });

  it('quitar la app pide confirmación y deja la pantalla como al principio', async () => {
    const user = userEvent.setup();
    const s = server(app());
    const api = mockApi(s.routes);
    renderApp('/settings/connections');
    expect(await screen.findByText(/aún no está verificada/)).toBeInTheDocument();
    const d = await open(user);
    await user.click(d.getByRole('button', { name: 'Quitar la app' }));
    expect(api.count('DELETE /channels/meta/app')).toBe(0);
    await user.click(d.getByRole('button', { name: 'Sí, quitar la app' }));
    await waitFor(() => expect(d.queryByRole('region', { name: 'Datos para pegar en Meta' })).not.toBeInTheDocument());
    expect(d.getByRole('button', { name: 'Guardar app' })).toBeInTheDocument();
    expect(d.getByLabelText(/^App ID/)).toHaveValue('');
    expect(screen.queryByText(/aún no está verificada/)).not.toBeInTheDocument();
  });

  it('sin dirección pública en el servidor usa la de esta página; si lo guardado no se puede abrir, pide volver a pegar el secreto', async () => {
    const user = userEvent.setup();
    mockApi(server(app({ webhook_url: null, verify_token: null })).routes);
    renderApp('/settings/connections');
    const d = await open(user);
    expect(d.getByLabelText('URL de devolución de llamada')).toHaveValue(`${window.location.origin}${PATH}`);
    expect(d.getByText('No se pueden leer las credenciales guardadas. Vuelve a pegar el App Secret.')).toBeInTheDocument();
    expect(d.queryByLabelText('Token de verificación')).not.toBeInTheDocument();
  });

  it('sin cifrado en la plataforma no se puede guardar; sin permiso no aparece el botón', async () => {
    const user = userEvent.setup();
    mockApi(server(null, { vault: false }).routes);
    const first = renderApp('/settings/connections');
    const d = await open(user);
    expect(d.getByRole('button', { name: 'Guardar app' })).toBeDisabled();
    first.unmount();

    vi.unstubAllGlobals();
    resetWorld();
    const s = server(null);
    s.routes['GET /channels/meta/app'] = () => err(403, 'FORBIDDEN');
    const api = mockApi(s.routes);
    renderApp('/settings/connections');
    expect(await screen.findByRole('listitem', { name: 'Ventas' })).toBeInTheDocument();
    await waitFor(() => expect(api.count('GET /channels/meta/app')).toBe(1));
    expect(screen.queryByRole('button', { name: 'App de Meta' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Conectar un número' })).toBeInTheDocument();
  });
});
