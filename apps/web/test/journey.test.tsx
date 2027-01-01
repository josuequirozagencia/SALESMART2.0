// ADR-107 — El recorrido del cliente: orden, primer y último clic, miniatura y nombres del anuncio, tiempo hasta la venta, listas largas, vacío y error.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gapLabel, JourneyPanel, type JourneyStep } from '../src/features/contacts/JourneyPanel';
import { createQueryClient } from '../src/lib/query';
import { err, mockApi, type Handler } from './helpers';

beforeEach(() => vi.unstubAllGlobals());
const step = (over: Partial<JourneyStep>): JourneyStep => ({ type: 'click', at: '2026-12-10T15:00:00.000Z', first: false, last: false, source: null, campaign: null, adset: null, ad: null, ad_id: null, detail: null, starts_at: null, amount: null, currency: null, ...over });
const show = (reply: Handler, ads: Record<string, unknown> = {}) => {
  const api = mockApi({ 'GET /contacts/c1/journey': reply, 'GET /ads/creatives': () => ({ body: { items: ads } }) });
  render(<QueryClientProvider client={createQueryClient()}><JourneyPanel contactId="c1" /></QueryClientProvider>);
  return api;
};

describe('Recorrido del cliente', () => {
  it('del primer clic a la venta: miniatura, campaña, citas, monto y cuánto tardó', async () => {
    show(() => ({ body: { steps: [
      step({ first: true, ad_id: '120001', campaign: 'de la dirección' }),
      step({ at: '2026-12-12T15:00:00.000Z', last: true, campaign: 'Remarketing', ad: 'Imagen 3' }),
      step({ type: 'registration', at: '2026-12-12T15:01:00.000Z' }),
      step({ type: 'appointment_scheduled', at: '2026-12-12T15:02:00.000Z', detail: 'Diagnóstico', starts_at: '2026-12-14T15:00:00.000Z' }),
      step({ type: 'appointment_completed', at: '2026-12-14T15:40:00.000Z', detail: 'Diagnóstico' }),
      step({ type: 'sale', at: '2026-12-19T16:00:00.000Z', detail: 'Plan academia', amount: '4500.00', currency: 'USD' }),
    ] } }), { 120001: { source_id: '120001', headline: null, body: null, source_url: null, platform: null, ad_name: 'Video 1', campaign_name: 'Academias', thumbnail_url: 'https://files.test/1.jpg' } });
    const region = within(await screen.findByRole('region', { name: 'Recorrido del cliente' }));
    const items = region.getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(within(items[0]!).getByText('Primer clic')).toBeInTheDocument();
    expect(await within(items[0]!).findByRole('img', { name: 'Miniatura del anuncio «Video 1»' })).toHaveAttribute('src', 'https://files.test/1.jpg');
    expect(within(items[0]!).getByText('Campaña: Academias')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Último clic')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Imagen 3')).toBeInTheDocument();
    expect(within(items[1]!).queryByRole('img')).not.toBeInTheDocument();
    expect(items[2]).toHaveTextContent('Registro completado');
    expect(items[3]).toHaveTextContent(/Cita agendada.*Diagnóstico, para el/);
    expect(items[4]).toHaveTextContent(/Asistió a la cita.*2 días después/);
    expect(items[5]).toHaveTextContent(/Venta cerrada.*4[.,]500[.,]00.*Plan academia/);
    expect(region.getByText('Del primer clic a la venta: 9 días')).toBeInTheDocument();
  });

  it('un anuncio que mandó sus ids cruzados: se ve el que Meta confirma; si falta el permiso o aún se busca, lo dice en vez de mostrar números', async () => {
    const ids = { campaign: '120255212066100782', ad: '120255225487370782', adset: '120255225525600782' };
    const steps = () => ({ body: { steps: [step({ ...ids, first: true, last: true })] } });
    const base = { headline: null, body: null, source_url: null, platform: null, thumbnail_url: null };
    show(steps, {
      [ids.ad]: { ...base, source_id: ids.ad, names_status: 'not_found' },
      [ids.adset]: { ...base, source_id: ids.adset, names_status: 'ok', ad_name: 'OCUPACION#1', adset_name: 'Ocupación', campaign_name: 'Dueños', thumbnail_url: 'https://files.test/o.jpg' },
    });
    expect(await screen.findByRole('img', { name: 'Miniatura del anuncio «OCUPACION#1»' })).toBeInTheDocument();
    expect(screen.getByText('Campaña: Dueños')).toBeInTheDocument();
    expect(screen.queryByText(/1202552/)).not.toBeInTheDocument();
    cleanup();
    vi.unstubAllGlobals();
    show(steps, { [ids.ad]: { ...base, source_id: ids.ad, names_status: 'no_access' } });
    expect(await screen.findByText(/necesita el permiso «ads_read»/)).toBeInTheDocument();
    cleanup();
    vi.unstubAllGlobals();
    show(steps);
    expect(await screen.findByText(/Estamos pidiendo a Meta/)).toBeInTheDocument();
  });

  it('una lista larga muestra el principio y el final, y se abre entera', async () => {
    show(() => ({ body: { steps: Array.from({ length: 12 }, (_, i) => step({ type: 'form', at: new Date(Date.UTC(2026, 11, 1 + i)).toISOString(), detail: `Formulario ${i}` })) } }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(8);
    await userEvent.click(screen.getByRole('button', { name: 'Ver los 12 pasos' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
  });

  it('una llegada que no es de un anuncio se dice así; sin pasos y con error se explica', async () => {
    show(() => ({ body: { steps: [step({ source: 'landing', first: true, last: true })] } }));
    expect(await screen.findByText('Llegó a la página')).toBeInTheDocument();
    expect(screen.queryByText('Último clic')).not.toBeInTheDocument();
    vi.unstubAllGlobals();
    show(() => ({ body: { steps: [] } }));
    expect(await screen.findByText(/Todavía no hay pasos/)).toBeInTheDocument();
    vi.unstubAllGlobals();
    show(() => err(500, 'INTERNAL'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('gapLabel', () => {
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    expect([gapLabel(t(0), t(59)), gapLabel(t(0), t(60)), gapLabel(t(0), t(150)), gapLabel(t(0), t(1440)), gapLabel(t(0), t(4500))]).toEqual([null, '1 hora', '2 horas', '1 día', '3 días']);
  });
});
