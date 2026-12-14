// ADR-87 · Fase 6 — la tarjeta «Seguimientos del periodo» de Analítica.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FollowUpsSummaryCard, type FollowUpsSummary } from '../src/features/analytics/FollowUpsSummaryCard';

const P = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z' };
const BASE: FollowUpsSummary = {
  period: P,
  scope: 'all',
  chains: { started: 10, auto: 8, manual: 2, active: 2, paused: 1, replied: 4, finished_no_reply: 2, cancelled: 1, recovered: 1 },
  reply_rate: 40,
  steps: [{ step: 1, sent: 9, replied_here: 3 }, { step: 2, sent: 5, replied_here: 1 }],
  by_agent: [{ agent_id: 'a1', agent: 'Sofía', started: 6, replied: 3, finished_no_reply: 1, steps_sent: 8 }, { agent_id: 'a2', agent: 'Luis', started: 4, replied: 1, finished_no_reply: 1, steps_sent: 6 }],
};

function show(data: FollowUpsSummary | 'error', onDownload?: () => void) {
  vi.stubGlobal('fetch', vi.fn(async () => (data === 'error' ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }))));
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FollowUpsSummaryCard period={P} onDownload={onDownload} /></QueryClientProvider>);
}
afterEach(() => vi.unstubAllGlobals());

describe('Seguimientos del periodo', () => {
  it('muestra los totales, la tasa, los pasos y los agentes con texto', async () => {
    show(BASE);
    const card = await screen.findByRole('region', { name: 'Seguimientos del periodo' });
    expect(card.textContent).toContain('Los de toda la empresa');
    expect(card.textContent).toContain('Respuesta 40 %');
    expect(card.textContent).toContain('2 activados a mano');
    expect(card.textContent).toContain('1 en pausa');
    expect(screen.getByRole('table', { name: 'Por paso' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Paso 2' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Por agente' })).toBeTruthy();
  });

  it('el asesor lo ve acotado y con un solo agente no sobra la tabla por agente', async () => {
    show({ ...BASE, scope: 'own', by_agent: [BASE.by_agent[0]!] });
    const card = await screen.findByRole('region', { name: 'Seguimientos del periodo' });
    expect(card.textContent).toContain('Solo los de tus conversaciones');
    expect(screen.queryByRole('table', { name: 'Por agente' })).toBeNull();
  });

  it('sin seguimientos en el periodo, o si falla, no aparece nada', async () => {
    const empty = show({ ...BASE, chains: { ...BASE.chains, started: 0 }, steps: [], by_agent: [] });
    await waitFor(() => expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('region', { name: 'Seguimientos del periodo' })).toBeNull();
    empty.unmount();
    show('error');
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('region', { name: 'Seguimientos del periodo' })).toBeNull();
  });

  it('ofrece descargar el CSV solo a quien puede descargar', async () => {
    const onDownload = vi.fn();
    const first = show(BASE, onDownload);
    (await screen.findByRole('button', { name: 'Descargar CSV de los seguimientos' })).click();
    expect(onDownload).toHaveBeenCalledTimes(1);
    first.unmount();
    show(BASE);
    await screen.findByRole('region', { name: 'Seguimientos del periodo' });
    expect(screen.queryByRole('button', { name: 'Descargar CSV de los seguimientos' })).toBeNull();
  });
});
