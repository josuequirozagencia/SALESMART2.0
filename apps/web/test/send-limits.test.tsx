import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authed, ME_ADMIN, mockApi, noSocial, renderApp, resetWorld, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); });

function server() {
  const s = { limits: { per_day: null as number | null, per_week: null as number | null }, bodies: [] as unknown[], routes: {} as Record<string, Handler> };
  s.routes = {
    ...authed(ME_ADMIN),
    ...noSocial(),
    'GET /channels': () => ({ body: { items: [], vault: { available: true } } }),
    'GET /queues': () => ({ body: { items: [], limits: { max_queues: 20 } } }),
    'GET /qr-channels': () => ({ body: { items: [], available: true, limits: { max_channels: 5 } } }),
    'GET /send-limits': () => ({ body: s.limits }),
    'PUT /send-limits': ({ body }) => { s.bodies.push(body); s.limits = body as typeof s.limits; return { body: s.limits }; },
  };
  return s;
}

describe('Configuración › Conexiones › tope de mensajes automáticos (ADR-100)', () => {
  it('nace sin tope, no manda un número fuera de rango y guarda el que se escribe', async () => {
    const user = userEvent.setup();
    const s = server();
    const api = mockApi(s.routes);
    renderApp('/settings/connections');
    const card = within(await screen.findByRole('region', { name: 'Tope de mensajes automáticos' }));
    const day = card.getByLabelText(/^En 24 horas/);
    const week = card.getByLabelText(/^En 7 días/);
    expect(day).toHaveValue('');

    await user.type(day, '50');
    expect(card.getByRole('button', { name: 'Guardar tope' })).toBeDisabled();
    expect(api.count('PUT /send-limits')).toBe(0);

    await user.clear(day);
    await user.type(day, '2');
    await user.type(week, '5');
    await user.click(card.getByRole('button', { name: 'Guardar tope' }));
    expect(await card.findByText('Tope guardado.')).toBeInTheDocument();
    expect(s.bodies).toEqual([{ per_day: 2, per_week: 5 }]);
  });
});
