// ADR-97 — la tarjeta «La IA y tu equipo» de Analítica.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiTeamCard, duration, type AiTeamSummary } from '../src/features/analytics/AiTeamCard';

const P = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' };
const BASE: AiTeamSummary = {
  period: P,
  scope: 'all',
  currency: 'USD',
  conversations: { total: 40, only_ai: 22, only_team: 8, both: 9, unanswered: 1 },
  messages: { ai: 210, team: 95, automatic: 12 },
  response: { ai: { count: 100, median_seconds: 25 }, team: { count: 40, median_seconds: 7500 } },
  handoffs: { total: 7, reasons: [{ reason: 'requested', count: 5 }, { reason: 'algo_nuevo', count: 2 }], taken_by_team: 3 },
  appointments: { ai: 4, team: 6, other: 0 },
  sales: { with_ai: { count: 3, revenue: '450.00' }, without_ai: { count: 2, revenue: '120.00' } },
  credits: 320,
};

function show(data: AiTeamSummary | 'error') {
  vi.stubGlobal('fetch', vi.fn(async () => (data === 'error' ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }))));
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AiTeamCard period={P} /></QueryClientProvider>);
}
const row = (name: RegExp) => screen.getByRole('rowheader', { name }).closest('tr')!.textContent;
afterEach(() => vi.unstubAllGlobals());

describe('La IA y tu equipo', () => {
  it('compara con palabras sencillas y explica por qué pasó a una persona', async () => {
    show(BASE);
    const card = await screen.findByRole('region', { name: 'La IA y tu equipo' });
    expect(card.textContent).toContain('Toda la empresa');
    expect(row(/Conversaciones atendidas/)).toContain('228');
    expect(row(/Mensajes enviados/)).toContain('21095');
    expect(row(/Espera típica/)).toContain('25 s2 h 5 min');
    expect(row(/Citas agendadas/)).toContain('46');
    expect(card.textContent).toContain('Créditos de IA gastados320');
    expect(card.textContent).toContain('La IA pasó a una persona 7 veces');
    expect(within(card).getByText('El cliente pidió hablar con una persona')).toBeTruthy();
    expect(within(card).getByText('Otro motivo')).toBeTruthy();
    expect(card.textContent).not.toContain('algo_nuevo');
  });

  it('el asesor la ve acotada, sin créditos; sin respuestas medidas sale una raya', async () => {
    show({ ...BASE, scope: 'own', credits: null, response: { ai: { count: 0, median_seconds: 0 }, team: BASE.response.team }, handoffs: { total: 0, reasons: [], taken_by_team: 0 } });
    const card = await screen.findByRole('region', { name: 'La IA y tu equipo' });
    expect(card.textContent).toContain('Solo tus conversaciones');
    expect(card.textContent).not.toContain('Créditos de IA gastados');
    expect(card.textContent).not.toContain('La IA pasó a una persona');
    expect(row(/Espera típica/)).toContain('—');
  });

  it('si la IA no hizo nada en el periodo, o si falla, no aparece', async () => {
    const empty = show({ ...BASE, messages: { ...BASE.messages, ai: 0 }, appointments: { ...BASE.appointments, ai: 0 } });
    await waitFor(() => expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('region', { name: 'La IA y tu equipo' })).toBeNull();
    empty.unmount();
    show('error');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('region', { name: 'La IA y tu equipo' })).toBeNull();
  });

  it('escribe la espera en la unidad que se entiende', () => {
    expect([45, 60, 360, 3600, 7500, 86400, 97200].map(duration)).toEqual(['45 s', '1 min', '6 min', '1 h', '2 h 5 min', '1 d', '1 d 3 h']);
  });
});
