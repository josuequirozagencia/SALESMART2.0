// ADR-82 82.1 — Cuentas de Facebook, Instagram y WhatsApp vía Zernio en Configuración › Conexiones, y el tope por empresa en la consola.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Company, SocialAccount, SocialOverview } from '../src/lib/types';
import { authed, err, ME_ADMIN, ME_ROOT, mockApi, renderApp, resetWorld, type Handler } from './helpers';

const AUTH_URL = 'https://zernio.test/autorizar?x=1';
let assign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.unstubAllGlobals();
  resetWorld();
  assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign, origin: window.location.origin, href: window.location.href, pathname: window.location.pathname, search: window.location.search, hash: '' });
});
afterEach(() => { vi.unstubAllGlobals(); });

const account = (over: Partial<SocialAccount> = {}): SocialAccount => ({ id: 'sa1', platform: 'facebook', username: 'barberia.norte', display_name: 'Barbería Norte', status: 'connected', connected_at: '2026-12-03T15:00:00.000Z', last_check_at: null, ...over });
const overview = (over: Partial<SocialOverview> = {}): SocialOverview => ({ available: true, unavailable_reason: null, limit: 3, used: 0, accounts: [], ...over });

function server(initial: SocialOverview, extra: Record<string, Handler> = {}) {
  const w = { o: initial };
  const routes: Record<string, Handler> = {
    ...authed(ME_ADMIN),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
    'GET /qr-channels': () => ({ body: { items: [], available: true, limits: { max_channels: 5 } } }),
    'GET /social/accounts': () => ({ body: w.o }),
    'POST /social/connect': () => ({ body: { url: AUTH_URL } }),
    'POST /social/refresh': () => ({ body: w.o }),
    'DELETE /social/accounts/sa1': () => { w.o = overview({ accounts: [] }); return { body: w.o }; },
    ...extra,
  };
  return { w, routes };
}

describe('Configuración › Conexiones › cuentas sociales (ADR-82)', () => {
  it('con la plataforma lista ofrece las tres conexiones y no existe TikTok', async () => {
    mockApi(server(overview()).routes);
    renderApp('/settings/connections');
    for (const name of ['Messenger', 'Instagram', 'WhatsApp vía Zernio']) expect(await screen.findByRole('button', { name: `Conectar ${name}` })).toBeEnabled();
    expect(screen.queryByText(/TikTok/i)).not.toBeInTheDocument();
  });

  it('antes de salir explica que Zernio procesa los mensajes y que aún no se responde desde aquí; luego lleva a la autorización', async () => {
    const api = mockApi(server(overview()).routes);
    renderApp('/settings/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'Conectar Messenger' }));
    const d = within(await screen.findByRole('dialog', { name: 'Conectar Messenger' }));
    expect(d.getByText(/Zernio procesa y guarda los mensajes/)).toBeInTheDocument();
    expect(d.getByText(/Responder desde Sales Smart llegará en una próxima actualización/)).toBeInTheDocument();
    expect(d.queryByRole('radio')).not.toBeInTheDocument();
    await userEvent.click(d.getByRole('button', { name: 'Continuar a la autorización' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTH_URL));
    expect(api.last('POST /social/connect')?.body).toEqual({ platform: 'facebook' });
  });

  it('en WhatsApp se elige cómo queda el número: por omisión también en el teléfono, o solo en la plataforma', async () => {
    const api = mockApi(server(overview()).routes);
    renderApp('/settings/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'Conectar WhatsApp vía Zernio' }));
    const d = within(await screen.findByRole('dialog', { name: 'Conectar WhatsApp vía Zernio' }));
    expect(d.getByRole('radio', { name: /Seguir usándolo también en la app/ })).toBeChecked();
    expect(d.getByText(/método de pago/)).toBeInTheDocument();
    await userEvent.click(d.getByRole('radio', { name: /Usarlo solo desde la plataforma/ }));
    await userEvent.click(d.getByRole('button', { name: 'Continuar a la autorización' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api.last('POST /social/connect')?.body).toEqual({ platform: 'whatsapp', whatsapp_onboarding: 'api' });
  });

  it('si el servidor no deja empezar, el motivo se ve en el diálogo y no se sale de la aplicación', async () => {
    mockApi(server(overview(), { 'POST /social/connect': () => err(409, 'SOCIAL_ACCOUNT_LIMIT', 'Tu empresa ya tiene el máximo de cuentas conectadas por esta vía (3).') }).routes);
    renderApp('/settings/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'Conectar Instagram' }));
    const d = within(await screen.findByRole('dialog', { name: 'Conectar Instagram' }));
    await userEvent.click(d.getByRole('button', { name: 'Continuar a la autorización' }));
    expect(await d.findByText(/máximo de cuentas conectadas por esta vía \(3\)/)).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it('una cuenta que perdió el permiso se vuelve a autorizar con su identificador', async () => {
    const api = mockApi(server(overview({ used: 1, accounts: [account({ status: 'needs_reconnect' })] })).routes);
    renderApp('/settings/connections');
    const list = within(await screen.findByRole('list', { name: 'Cuentas de Messenger' }));
    expect(list.getByText('Hay que volver a autorizarla.')).toBeInTheDocument();
    await userEvent.click(list.getByRole('button', { name: 'Reconectar Barbería Norte' }));
    const d = within(await screen.findByRole('dialog', { name: 'Reconectar Messenger' }));
    await userEvent.click(d.getByRole('button', { name: 'Continuar a la autorización' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api.last('POST /social/connect')?.body).toEqual({ platform: 'facebook', account_id: 'sa1' });
  });

  it('desconectar pide confirmación; «No» no toca nada y «Sí» quita la cuenta', async () => {
    const api = mockApi(server(overview({ used: 1, accounts: [account()] })).routes);
    renderApp('/settings/connections');
    const list = within(await screen.findByRole('list', { name: 'Cuentas de Messenger' }));
    expect(screen.getByRole('button', { name: 'Conectar Messenger' })).toHaveTextContent('Conectar otra');
    await userEvent.click(list.getByRole('button', { name: 'Desconectar Barbería Norte' }));
    await userEvent.click(list.getByRole('button', { name: 'No' }));
    expect(api.count('DELETE /social/accounts/sa1')).toBe(0);
    await userEvent.click(list.getByRole('button', { name: 'Desconectar Barbería Norte' }));
    await userEvent.click(list.getByRole('button', { name: 'Sí, desconectar' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Cuentas de Messenger' })).not.toBeInTheDocument());
    expect(api.count('DELETE /social/accounts/sa1')).toBe(1);
  });

  it('al llegar al tope no deja conectar otra y lo explica', async () => {
    mockApi(server(overview({ limit: 1, used: 1, accounts: [account()] })).routes);
    renderApp('/settings/connections');
    expect(await screen.findByRole('button', { name: 'Conectar Messenger' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Conectar Instagram' })).toBeDisabled();
    expect(screen.getAllByText(/máximo de 1 cuentas conectadas/).length).toBeGreaterThan(0);
  });

  it('«Actualizar cuentas» vuelve a preguntar al proveedor y muestra el fallo si no responde', async () => {
    const api = mockApi(server(overview(), { 'POST /social/refresh': () => err(503, 'SOCIAL_PROVIDER_ERROR', 'El proveedor no respondió. Inténtalo de nuevo en unos minutos.') }).routes);
    renderApp('/settings/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'Actualizar cuentas de Messenger' }));
    expect(await screen.findByText(/El proveedor no respondió/)).toBeInTheDocument();
    expect(api.count('POST /social/refresh')).toBe(1);
  });

  it.each([
    ['connected', /Cuenta conectada\./],
    ['denied', /se canceló la autorización/],
    ['in_use', /ya está conectada en otra empresa/],
    ['limit', /máximo de cuentas conectadas/],
  ])('al volver con ?social=%s explica el resultado y «Entendido» lo quita', async (outcome, text) => {
    mockApi(server(overview()).routes);
    renderApp(`/settings/connections?social=${outcome}&platform=facebook`);
    expect(await screen.findByText(text)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    await waitFor(() => expect(screen.queryByText(text)).not.toBeInTheDocument());
  });

  it('un resultado desconocido en la dirección no muestra nada', async () => {
    mockApi(server(overview()).routes);
    renderApp('/settings/connections?social=<script>');
    await screen.findByRole('button', { name: 'Conectar Messenger' });
    expect(screen.queryByRole('button', { name: 'Entendido' })).not.toBeInTheDocument();
  });
});

describe('Plataforma › Empresas › cuentas sociales (ADR-82)', () => {
  const company = (over: Partial<Company> = {}): Company => ({ id: 'luna', name: 'Estudio Luna', kind: 'client', state: 'active', plan: null, users: 1, owner_email: 'ana@luna.test', timezone: 'UTC', country: 'EC', storage_quota_bytes: 1073741824, social_account_limit: 3, agency: null, agency_access_level: null, invitation: null, deletion: null, created_at: '2026-12-01T00:00:00.000Z', trial_ends_at: null, ...over });
  const platform = (extra: Record<string, Handler> = {}): Record<string, Handler> => ({
    ...authed(ME_ROOT, null),
    'GET /platform/trials': () => ({ body: { items: [], next_cursor: null, pending_extensions: 0, summary: { active: 0, expiring_soon: 0, pending: 0, extension_days: 3 } } }),
    'GET /platform/companies': () => ({ body: { items: [company()], next_cursor: null } }),
    'GET /platform/plans': () => ({ body: { items: [], feature_catalog: [] } }),
    ...extra,
  });

  it('cambia el máximo de cuentas: valida de 0 a 50, no envía sin cambios y lo manda al guardar', async () => {
    const api = mockApi(platform({ 'PUT /platform/companies/luna/social-limit': () => ({ body: { id: 'luna', social_account_limit: 5 } }) }));
    renderApp('/platform/companies');
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Cambiar las cuentas sociales de Estudio Luna' }));
    const d = within(await screen.findByRole('dialog', { name: 'Cuentas sociales de Estudio Luna' }));
    const input = d.getByLabelText('Máximo de cuentas conectadas');
    expect(input).toHaveValue('3');
    expect(d.getByRole('button', { name: 'Guardar' })).toBeDisabled();
    await u.clear(input);
    await u.type(input, '51');
    expect(d.getByText('Escribe un número de 0 a 50')).toBeInTheDocument();
    expect(d.getByRole('button', { name: 'Guardar' })).toBeDisabled();
    await u.clear(input);
    await u.type(input, '5');
    await u.click(d.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.last('PUT /platform/companies/luna/social-limit')?.body).toEqual({ social_account_limit: 5 });
  });
});
