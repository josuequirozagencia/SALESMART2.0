import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { App } from '../src/App';
import { tokens } from '../src/lib/api';
import { pendingSignup } from '../src/lib/pending';
import { createQueryClient } from '../src/lib/query';
import { resetBootstrapForTests, SessionProvider } from '../src/lib/session';
import type { Me, Trial, ViewAsRole } from '../src/lib/types';

export interface Call { method: string; path: string; query: URLSearchParams; body: unknown; headers: Record<string, string> }
export interface Reply { status?: number; body?: unknown; /** Cuerpo de texto tal cual (descargas CSV): en vez de `body`, no se serializa como JSON. */ text?: string; headers?: Record<string, string> }
export type Handler = (call: Call) => Reply | Promise<Reply>;

/** Sustituye `fetch` por un servidor simulado. Una ruta sin manejador FALLA la prueba (no se silencia). */
export function mockApi(routes: Record<string, Handler>): { calls: Call[]; count: (key: string) => number; last: (key: string) => Call | undefined } {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const [path = '', qs = ''] = String(input).replace(/^https?:\/\/[^/]+/, '').replace(/^\/v1/, '').split('?');
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    // Un cuerpo que no es JSON (la subida de un archivo es el archivo tal cual) llega como { raw_bytes } para que la prueba compruebe cuánto se envió
    const raw = init?.body && typeof init.body !== 'string' ? { raw_bytes: (init.body as ArrayBuffer).byteLength ?? 0 } : undefined;
    const call: Call = { method, path, query: new URLSearchParams(qs), body: raw ?? (init?.body ? JSON.parse(String(init.body)) : undefined), headers };
    calls.push(call);
    const h = routes[`${method} ${path}`];
    if (!h) throw new Error(`Ruta sin manejador en la prueba: ${method} ${path}`);
    const r = await h(call);
    const status = r.status ?? 200;
    return new Response(status === 204 ? null : r.text !== undefined ? r.text : JSON.stringify(r.body ?? {}), { status, headers: { 'content-type': r.text !== undefined ? 'text/csv; charset=utf-8' : 'application/json', ...r.headers } });
  });
  const key = (c: Call) => `${c.method} ${c.path}`;
  return { calls, count: (k) => calls.filter((c) => key(c) === k).length, last: (k) => [...calls].reverse().find((c) => key(c) === k) };
}

export const err = (status: number, code: string, message = 'x', extra: Partial<Reply> = {}): Reply => ({ status, body: { error: { code, message, request_id: 'req_1', details: [] } }, ...extra });

const NOT_ACTING = { acting_as: null, read_only: false, access_level: null, viewing_as: null, view_as_options: [] as ViewAsRole[] } as const;
export const ME_ADMIN: Me = { user: { id: 'u1', email: 'ana@empresa.test', full_name: 'Ana Pérez' }, organization: { id: 'o1', name: 'Mi Empresa SA', kind: 'client' }, role: 'client_admin', home: { id: 'o1', name: 'Mi Empresa SA', kind: 'client' }, ...NOT_ACTING };
export const ME_ADVISOR: Me = { ...ME_ADMIN, user: { id: 'u2', email: 'luis@empresa.test', full_name: 'Luis Navas' }, role: 'advisor' };
export const ME_ROOT: Me = { user: { id: 'u0', email: 'root@plataforma.test', full_name: null }, organization: { id: 'p1', name: 'Plataforma', kind: 'platform' }, role: 'super_admin', home: { id: 'p1', name: 'Plataforma', kind: 'platform' }, ...NOT_ACTING };

/** Persona de una agencia en su propia agencia. */
export const ME_AGENCY: Me = { user: { id: 'u5', email: 'dave@agencia.test', full_name: 'Dave Agencia' }, organization: { id: 'ag1', name: 'Agencia Uno', kind: 'agency' }, role: 'agency', home: { id: 'ag1', name: 'Agencia Uno', kind: 'agency' }, ...NOT_ACTING };
/** La misma persona DENTRO de un cliente de su cartera. */
export const ME_AGENCY_IN_CLIENT: Me = { ...ME_AGENCY, organization: { id: 'c1', name: 'Barbería Norte', kind: 'client' }, acting_as: 'agency', access_level: 'admin' };
/** El Súper Admin dentro de una empresa (soporte). */
export const ME_ROOT_IN_CLIENT: Me = { ...ME_ROOT, organization: { id: 'c1', name: 'Barbería Norte', kind: 'client' }, acting_as: 'super_admin' };

export const trial = (over: Partial<Trial> = {}, ext: Partial<Trial['extension']> = {}): Trial => ({
  status: 'active',
  started_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  ends_at: new Date(Date.now() + 5 * 86_400_000 + 3_600_000).toISOString(),
  retention_days: 30,
  extension_days: 3,
  extension: { status: 'none', can_request: true, requested_at: null, decided_at: null, days_granted: null, ...ext },
  ...over,
});

export const loginReply = (me: Me): Reply => ({ body: { ...me, access_token: 'acc-1', token_type: 'Bearer', expires_in: 900 } });

/** Estado limpio entre pruebas (el token y el registro en curso viven en memoria del módulo). */
export function resetWorld(): void {
  tokens.set(null);
  pendingSignup.clear();
  resetBootstrapForTests();
  window.history.replaceState(null, '', '/');
}

export function renderApp(path = '/', opts: { strict?: boolean } = {}) {
  const qc = createQueryClient();
  const tree = (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <SessionProvider>
          <App />
        </SessionProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { qc, ...render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree) };
}

/** Conexiones pide las cuentas sociales (ADR-82): sin la clave de la plataforma no se ofrece nada nuevo. */
export const noSocial = (): Record<string, Handler> => ({ 'GET /social/accounts': () => ({ body: { available: false, unavailable_reason: 'platform_credentials', limit: 3, used: 0, accounts: [] } }) });

/** Rutas base de una persona SIN sesión (el arranque intenta refrescar y el servidor responde 401). */
export const anon = (): Record<string, Handler> => ({ 'POST /auth/refresh': () => err(401, 'UNAUTHORIZED') });

/** Rutas base de una persona CON sesión recuperable por la cookie. */
export const authed = (me: Me, t: Trial | null = trial()): Record<string, Handler> => ({
  'POST /auth/refresh': () => ({ body: { access_token: 'acc-2', token_type: 'Bearer', expires_in: 900 } }),
  'GET /auth/me': () => ({ body: me }),
  'GET /trials/me': () => (t ? { body: t } : err(404, 'NOT_FOUND')),
  // El marco de la empresa pregunta si hay que mostrar «Configuración» (campos personalizados)
  'GET /custom-fields': () => ({ body: { items: [], access: { manage: false } } }),
  // La pantalla de contactos pide además las etiquetas y las listas guardadas
  'GET /tags': () => ({ body: { items: [], access: { manage: false } } }),
  'GET /contact-lists': () => ({ body: { items: [] } }),
  // El Inicio muestra el tablero del periodo (vacío por omisión en las pruebas que solo pasan por ahí)
  'GET /analytics/summary': () => ({ body: EMPTY_SUMMARY }),
  // La campana de avisos del menú lateral (F1, ADR-57): sin avisos por omisión
  'GET /notifications': () => ({ body: { items: [], next_cursor: null, unread: 0 } }),
  // Fotos de perfil (v5): sin fotos por omisión
  'GET /photos': () => ({ body: { contacts: {}, users: {} } }),
  'GET /me/photo': () => ({ body: { photo_url: null } }),
  // Campañas masivas (v17): el menú pregunta qué puede hacer la persona; sin acceso por omisión (no aparece la sección)
  'GET /campaigns/access': () => ({ body: { plan_enabled: true, read: false, send: false, view_all: false, manage_limits: false } }),
  // Biblioteca de archivos (V21): el menú y el redactor preguntan si hay acceso; sin acceso por omisión (no aparece la sección ni el botón)
  'GET /library': () => err(403, 'FORBIDDEN', 'sin permiso'),
  'GET /ads/creatives': () => ({ body: { items: {} } }),
  'GET /connection-health': () => ({ body: { generated_at: '2026-11-17T00:00:00.000Z', connections: [] } }),
});

export const EMPTY_SUMMARY = {
  period: { from: '2026-09-24T00:00:00.000Z', to: '2026-10-24T00:00:00.000Z' }, timezone: 'America/Guayaquil', currency: 'USD', scope: 'all' as const,
  leads: 0, appointments: { total: 0, scheduled: 0, completed: 0, cancelled: 0 }, sales: { count: 0, cancelled: 0, revenue: '0.00', paid: '0.00', balance: '0.00' },
  funnel: [], response: { count: 0, avg_seconds: 0, median_seconds: 0 }, series: [], access: { export: false, manage: false },
};

/**
 * Elige una acción de la conversación en la cabecera del chat de escritorio. Desde v13 S2.2 son iconos con su nombre (antes vivían en el menú «⋯ Más»): «Transferir» es el icono «Transferir o
 * compartir»; si el ancho no alcanzara, irían al «⋮ Más acciones», pero en las pruebas (sin medidas reales) caben todos.
 */
export async function pickMore(item: string): Promise<void> {
  const names: Record<string, string> = { Transferir: 'Transferir o compartir' };
  await userEvent.click(await screen.findByRole('button', { name: names[item] ?? item }));
}
