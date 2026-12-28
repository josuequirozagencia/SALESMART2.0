import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExportRecord, Report, Summary } from '../src/features/analytics/useAnalytics';
import { authed, EMPTY_SUMMARY, err, ME_ADMIN, ME_ADVISOR, mockApi, renderApp, resetWorld, type Call, type Handler } from './helpers';

beforeEach(() => { vi.unstubAllGlobals(); resetWorld(); stubDownloads(); });

const downloads: string[] = [];
function stubDownloads() {
  downloads.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:fake');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
}

const SUMMARY: Summary = {
  ...EMPTY_SUMMARY,
  leads: 12, appointments: { total: 5, scheduled: 2, completed: 2, cancelled: 1 },
  sales: { count: 3, cancelled: 1, revenue: '350.00', paid: '90.00', balance: '260.00' },
  funnel: [
    { pipeline_id: 'pl1', pipeline: 'Ventas', stage_id: 's1', stage: 'Nuevo', kind: 'open', count: 4, amount: '200.00' },
    { pipeline_id: 'pl1', pipeline: 'Ventas', stage_id: 's2', stage: 'Ganada', kind: 'won', count: 2, amount: '350.00' },
  ],
  response: { count: 3, avg_seconds: 280, median_seconds: 180 },
  series: [{ day: '2026-10-20', leads: 3, sales: 2, revenue: '300.00' }, { day: '2026-10-21', leads: 1, sales: 0, revenue: '0.00' }],
  access: { export: true, manage: true },
};
const REPORT: Report = {
  report: 'sales', title: 'Ventas', period: SUMMARY.period, timezone: 'America/Guayaquil', currency: 'USD', truncated: false, access: { export: true, manage: true },
  columns: [{ key: 'contact', label: 'Contacto', type: 'text' }, { key: 'amount', label: 'Total', type: 'money' }, { key: 'seller', label: 'Vendedor', type: 'person' }],
  rows: [{ contact: 'Ana Torres', amount: '150.00', seller: { id: 'u2', name: 'Luis Navas' } }, { contact: 'Mario Paz', amount: '200.00', seller: { id: 'u3', name: 'Carolina Vera' } }],
  totals: { amount: '350.00' },
};

const REC = (over: Partial<ExportRecord> = {}): ExportRecord => ({ id: 'x1', by: { id: 'u2', name: 'Luis Navas' }, report: 'sales', from: '2026-09-24T05:00:00.000Z', to: '2026-10-24T05:00:00.000Z', rows: 7, scope: 'own', at: '2026-10-24T15:30:00.000Z', ...over });
const WINNING = (conversion: boolean): Report => ({
  report: 'winning_ads', title: conversion ? 'Escalamiento (por fecha de conversión)' : 'Escalamiento (por fecha de llegada)', period: SUMMARY.period, timezone: 'America/Guayaquil', currency: 'USD', truncated: false, access: { export: true, manage: true },
  columns: [{ key: 'ad', label: 'Anuncio', type: 'text' }, { key: 'chats', label: 'Chats nuevos', type: 'number' }, { key: 'sales', label: 'Ventas', type: 'number' }, { key: 'revenue', label: 'Ingresos', type: 'money' }, { key: 'close_rate', label: 'Cierre', type: 'text' }],
  rows: [{ ad: 'Corte promo', chats: 3, sales: conversion ? 2 : 1, revenue: conversion ? '100.00' : '30.00', close_rate: '33.3 %' }, { ad: 'Sin datos del anuncio', chats: 2, sales: 0, revenue: '0.00', close_rate: '0.0 %' }],
  totals: { chats: 5, sales: conversion ? 2 : 1, revenue: conversion ? '100.00' : '30.00' },
});
interface World { summaryCalls: Call[]; reportCalls: Call[]; exports: Call[]; summary: Summary; report: Report; log: ExportRecord[]; advisorExport: boolean; puts: unknown[] }
const world = (over: Partial<World> = {}): World => ({ summaryCalls: [], reportCalls: [], exports: [], summary: SUMMARY, report: REPORT, log: [], advisorExport: true, puts: [], ...over });
function server(w: World, me = ME_ADMIN): Record<string, Handler> {
  return {
    ...authed(me),
    'GET /analytics/summary': (c) => { w.summaryCalls.push(c); return { body: w.summary }; },
    'GET /analytics/reports/sales': (c) => { w.reportCalls.push(c); return { body: w.report }; },
    'GET /analytics/reports/winning_ads': (c) => { w.reportCalls.push(c); return { body: WINNING(c.query.get('mode') === 'conversion') }; },
    'GET /analytics/reports/funnel': (c) => { w.reportCalls.push(c); return { body: { ...w.report, report: 'funnel', title: 'Embudo', rows: [], totals: null } }; },
    'GET /analytics/exports': () => ({ body: { items: w.log, next_cursor: null } }),
    'GET /analytics/settings': () => ({ body: { advisor_export: w.advisorExport } }),
    'PUT /analytics/settings': (c) => { w.puts.push(c.body); w.advisorExport = (c.body as { advisor_export: boolean }).advisor_export; return { body: { advisor_export: w.advisorExport } }; },
    'POST /analytics/export': (c) => { w.exports.push(c); return { text: '﻿Contacto\r\n', headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="sales-2026-10-24.csv"' } }; },
  };
}

describe('Tablero de Inicio', () => {
  it('muestra las cifras del periodo, el embudo y el aviso de alcance', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/');
    expect(await screen.findByText('De toda la empresa · hora de America/Guayaquil')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument(); // contactos nuevos
    const card = (label: string) => screen.getByText(label).parentElement!;
    expect(within(card('Ingresos')).getByText(/350,00/)).toBeInTheDocument();
    expect(within(card('Ingresos')).getByText(/Cobrado .*90,00/)).toBeInTheDocument();
    expect(within(card('Saldo por cobrar')).getByText(/260,00/)).toBeInTheDocument();
    expect(screen.getByText(/1 anulada\(s\)/)).toBeInTheDocument();
    const funnel = screen.getByRole('list', { name: 'Embudo Ventas' });
    expect(within(funnel).getByText('Nuevo')).toBeInTheDocument();
    expect(within(funnel).getByText('Ganada ✓')).toBeInTheDocument();
    expect(screen.getByText(/Mediana/)).toBeInTheDocument();
  });

  it('pide los últimos 30 días y, al elegir otro periodo, vuelve a consultar con otro rango', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/');
    await screen.findByText('De toda la empresa · hora de America/Guayaquil');
    const days = (c: Call) => Math.round((Date.parse(c.query.get('to')!) - Date.parse(c.query.get('from')!)) / 86_400_000);
    expect(days(w.summaryCalls[0]!)).toBe(30);
    await userEvent.selectOptions(screen.getByLabelText('Periodo'), '7');
    await waitFor(() => expect(w.summaryCalls.some((c) => days(c) === 7)).toBe(true));
  });

  it('a un asesor se le avisa de que solo ve lo suyo', async () => {
    const w = world({ summary: { ...SUMMARY, scope: 'own' } });
    mockApi(server(w, ME_ADVISOR));
    renderApp('/');
    expect(await screen.findByText('Solo lo tuyo · hora de America/Guayaquil')).toBeInTheDocument();
  });

  it('sin ventas ni pipelines lo dice en vez de dejar un hueco', async () => {
    mockApi(server(world({ summary: EMPTY_SUMMARY })));
    renderApp('/');
    expect(await screen.findByText('Sin ventas en el periodo.')).toBeInTheDocument();
    expect(screen.getByText(/Todavía no hay pipelines/)).toBeInTheDocument();
    expect(screen.getByText('Sin respuestas en el periodo')).toBeInTheDocument();
  });

  it('si el servidor falla muestra el error y no cifras', async () => {
    mockApi({ ...server(world()), 'GET /analytics/summary': () => err(500, 'INTERNAL_ERROR', 'Error interno') });
    renderApp('/');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/De toda la empresa/)).not.toBeInTheDocument();
  });
});

describe('Analítica', () => {
  it('muestra la tabla del reporte con dinero, personas y totales', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    const table = await screen.findByRole('table', { name: 'Ventas' });
    expect(within(table).getByText('Ana Torres')).toBeInTheDocument();
    expect(within(table).getByText('Luis Navas')).toBeInTheDocument();
    expect(within(table).getByText(/150,00/)).toBeInTheDocument();
    const foot = within(table.querySelector('tfoot')!);
    expect(foot.getByText('Total')).toBeInTheDocument();
    expect(foot.getByText(/350,00/)).toBeInTheDocument();
  });

  it('en «Asesores» muestra al agente de IA, deja un guion donde no aplica y explica cómo se cuenta', async () => {
    const report: Report = {
      ...REPORT, report: 'advisors', title: 'Asesores', note: 'Las citas, ventas e ingresos de la IA no se suman en el total.',
      columns: [{ key: 'advisor', label: 'Asesor', type: 'person' }, { key: 'sales', label: 'Ventas (IA: en las que participó)', type: 'number' }, { key: 'attended', label: 'Clientes que atendió la IA', type: 'number' }],
      rows: [{ advisor: { id: 'u3', name: 'Carolina Vera' }, sales: 2, attended: null }, { advisor: { id: 'a1', name: 'Sofía (IA)' }, sales: 1, attended: 7 }],
      totals: { sales: 2, attended: 7 },
    };
    mockApi({ ...server(world()), 'GET /analytics/reports/advisors': () => ({ body: report }) });
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Asesores' }));
    const table = await screen.findByRole('table', { name: 'Asesores' });
    expect(within(within(table).getByText('Carolina Vera').closest('tr')!).getByText('—')).toBeInTheDocument();
    expect(within(within(table).getByText('Sofía (IA)').closest('tr')!).getByText('7')).toBeInTheDocument();
    expect(screen.getByText('Las citas, ventas e ingresos de la IA no se suman en el total.')).toBeInTheDocument();
  });

  it('el periodo admite un rango libre y «Últimos 90 días», con el mismo selector que Contactos', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    const select = await screen.findByLabelText('Periodo: periodo');
    expect(within(select).queryByRole('option', { name: 'Cualquier fecha' })).toBeNull();
    const last = () => w.reportCalls.at(-1)!.query;
    const days = () => (Date.parse(last().get('to')!) - Date.parse(last().get('from')!)) / 86_400_000;
    await userEvent.selectOptions(select, 'last_90d');
    await waitFor(() => expect(days()).toBe(90));
    await userEvent.selectOptions(select, 'custom');
    await userEvent.type(screen.getByLabelText('Periodo: desde'), '2026-03-01');
    await userEvent.type(screen.getByLabelText('Periodo: hasta'), '2026-03-10');
    await waitFor(() => expect(days()).toBe(10));
    expect(last().get('from')!.startsWith('2026-03-01')).toBe(true);
  });

  it('cambiar de pestaña pide ese reporte', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Embudo' }));
    expect(await screen.findByText('No hay datos en este periodo.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Embudo' })).toHaveAttribute('aria-selected', 'true');
  });

  it('descarga el CSV del reporte y periodo elegidos', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('button', { name: 'Descargar CSV' }));
    await waitFor(() => expect(downloads).toEqual(['sales-2026-10-24.csv']));
    expect(w.exports[0]!.body).toMatchObject({ report: 'sales' });
    expect(Object.keys(w.exports[0]!.body as object).sort()).toEqual(['from', 'report', 'to']);
  });

  it('sin permiso de exportar no aparece el botón', async () => {
    const w = world({ report: { ...REPORT, access: { export: false, manage: false } } });
    mockApi(server(w, ME_ADVISOR));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    expect(screen.queryByRole('button', { name: 'Descargar CSV' })).not.toBeInTheDocument();
  });

  it('avisa cuando el reporte está truncado', async () => {
    mockApi(server(world({ report: { ...REPORT, truncated: true } })));
    renderApp('/analytics');
    expect(await screen.findByText(/más filas de las que se muestran/)).toBeInTheDocument();
  });

  it('si la descarga falla lo dice', async () => {
    mockApi({ ...server(world()), 'POST /analytics/export': () => err(403, 'FORBIDDEN', 'Sin permiso') });
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('button', { name: 'Descargar CSV' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(downloads).toEqual([]);
  });
});

describe('Analítica · Escalamiento', () => {
  it('muestra los anuncios con chats, ventas y cierre; por omisión cuenta por llegada y cambiar a «Por conversión» vuelve a pedir ese modo', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Escalamiento' }));
    const table = await screen.findByRole('table', { name: /fecha de llegada/ });
    expect(within(table).getByText('Corte promo')).toBeInTheDocument();
    expect(within(table).getByText('Sin datos del anuncio')).toBeInTheDocument();
    expect(within(table).getByText('33.3 %')).toBeInTheDocument();
    expect(screen.getByLabelText('Por llegada')).toBeChecked();
    expect(w.reportCalls.at(-1)!.query.get('mode')).toBe('cohort');
    await userEvent.click(screen.getByLabelText('Por conversión'));
    expect(await screen.findByRole('table', { name: /fecha de conversión/ })).toBeInTheDocument();
    expect(w.reportCalls.at(-1)!.query.get('mode')).toBe('conversion');
    expect(screen.getByText(/sin importar cuándo llegó el contacto/)).toBeInTheDocument();
  });

  it('los demás reportes no mandan el modo y el CSV de este lleva el modo que se ve', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    expect(w.reportCalls[0]!.query.has('mode')).toBe(false);
    await userEvent.click(screen.getByRole('tab', { name: 'Escalamiento' }));
    await screen.findByRole('table', { name: /fecha de llegada/ });
    await userEvent.click(screen.getByLabelText('Por conversión'));
    await screen.findByRole('table', { name: /fecha de conversión/ });
    await userEvent.click(screen.getByRole('button', { name: 'Descargar CSV' }));
    await waitFor(() => expect(w.exports).toHaveLength(1));
    expect(w.exports[0]!.body).toMatchObject({ report: 'winning_ads', mode: 'conversion' });
  });
});

describe('Analítica · Escalamiento con más de 50 anuncios', () => {
  it('pide los anuncios en tandas de 50 y muestra la miniatura y la campaña también después del anuncio 50', async () => {
    // 60 anuncios: los 55 primeros (en el orden del reporte) con ids «5…» que ordenados como texto quedan DESPUÉS de los «1…»; antes solo se pedían los 50 primeros ordenados
    const ids = [...Array.from({ length: 55 }, (_, i) => `52596104${String(i).padStart(6, '0')}`), ...Array.from({ length: 5 }, (_, i) => `120250000000000${i}`)];
    const late = ids[54]!;
    const report: Report = { ...WINNING(false), rows: ids.map((id, i) => ({ ad: `Anuncio ${i}`, ad_id: id, chats: 1, sales: 0, revenue: '0.00', close_rate: '0.0 %' })) };
    const asked: string[][] = [];
    mockApi({
      ...server(world()),
      'GET /analytics/reports/winning_ads': () => ({ body: report }),
      'GET /ads/creatives': (c) => {
        const batch = (c.query.get('ids') ?? '').split(',');
        asked.push(batch);
        const items = Object.fromEntries(batch.filter((id) => id === late).map((id) => [id, { source_id: id, headline: 'Conviértete en Maquilladora Profesional', body: null, source_url: null, platform: 'facebook', ad_name: 'Maquillaje video1 WINNER', adset_name: 'Interesadas en belleza', campaign_name: 'Maquillaje', names_status: 'ok', thumbnail_url: 'https://cdn.example/t.jpg' }]));
        return { body: { items } };
      },
    });
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Escalamiento' }));
    await screen.findByRole('table', { name: /fecha de llegada/ });
    expect(await screen.findByRole('img', { name: 'Miniatura del anuncio «Maquillaje video1 WINNER»' })).toBeInTheDocument();
    expect(screen.getByText('Maquillaje · Interesadas en belleza')).toBeInTheDocument();
    expect(asked).toHaveLength(2);
    expect(asked.map((b) => b.length).sort((a, b) => a - b)).toEqual([10, 50]);
    expect(new Set(asked.flat())).toEqual(new Set(ids));
  });
});

describe('Asesores', () => {
  it('muestra la primera respuesta promedio en horas, minutos y segundos', async () => {
    const advisors: Report = {
      ...REPORT, report: 'advisors', title: 'Asesores',
      columns: [{ key: 'advisor', label: 'Asesor', type: 'person' }, { key: 'leads', label: 'Contactos nuevos', type: 'number' }, { key: 'avg_response', label: 'Primera respuesta promedio', type: 'duration' }],
      rows: [17539, 135414, 124, 6, 3600].map((s, i) => ({ advisor: { id: `u${i}`, name: `Asesor ${i}` }, leads: i, avg_response: s })),
      totals: { leads: 10 },
    };
    mockApi({ ...server(world()), 'GET /analytics/reports/advisors': () => ({ body: advisors }) });
    renderApp('/analytics');
    await userEvent.click(await screen.findByRole('tab', { name: 'Asesores' }));
    const table = await screen.findByRole('table', { name: 'Asesores' });
    const last = within(table).getAllByRole('row').slice(1, 6).map((r) => within(r).getAllByRole('cell').at(-1)!.textContent);
    expect(last).toEqual(['4 h 52 min 19 s', '37 h 36 min 54 s', '2 min 4 s', '6 s', '1 h 0 min 0 s']);
  });
});

describe('Descargas', () => {
  it('el administrador ve la pestaña con el registro (quién, qué, cuándo) y el interruptor activado', async () => {
    const w = world({ log: [REC(), REC({ id: 'x2', by: { id: 'u1', name: 'Ana Pérez' }, report: 'advisors', scope: 'all', rows: 3 })] });
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Descargas' }));
    const table = await screen.findByRole('table', { name: 'Descargas de reportes' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3); // encabezado + 2
    expect(within(rows[1]!).getByText('Luis Navas')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Ventas')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Solo lo suyo')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Ana Pérez')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Toda la empresa')).toBeInTheDocument();
    expect(await screen.findByRole('switch', { name: 'Permitir que los asesores descarguen reportes' })).toBeChecked();
  });

  it('sin descargas lo dice', async () => {
    mockApi(server(world()));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Descargas' }));
    expect(await screen.findByText('Todavía nadie ha descargado un reporte.')).toBeInTheDocument();
  });

  it('apagar el interruptor manda el cambio al servidor y avisa que los asesores no podrán descargar', async () => {
    const w = world();
    mockApi(server(w));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('tab', { name: 'Descargas' }));
    const sw = await screen.findByRole('switch', { name: 'Permitir que los asesores descarguen reportes' });
    await userEvent.click(sw);
    await waitFor(() => expect(w.puts).toEqual([{ advisor_export: false }]));
    expect(await screen.findByText(/Desactivado: los asesores siguen viendo su tablero/)).toBeInTheDocument();
    expect(sw).not.toBeChecked();
  });

  it('el asesor no ve la pestaña ni pide el registro o el interruptor', async () => {
    const w = world({ report: { ...REPORT, access: { export: true, manage: false } } });
    const routes = server(w, ME_ADVISOR);
    const m = mockApi(routes);
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    expect(screen.queryByRole('tab', { name: 'Descargas' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Descargar CSV' })).toBeInTheDocument();
    expect(m.count('GET /analytics/exports')).toBe(0);
    expect(m.count('GET /analytics/settings')).toBe(0);
  });

  it('con la descarga desactivada para el asesor, no aparece el botón', async () => {
    mockApi(server(world({ report: { ...REPORT, access: { export: false, manage: false } } }), ME_ADVISOR));
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    expect(screen.queryByRole('button', { name: 'Descargar CSV' })).not.toBeInTheDocument();
  });

  it('si el servidor niega la descarga (403 EXPORT_DISABLED) muestra el motivo', async () => {
    mockApi({ ...server(world()), 'POST /analytics/export': () => err(403, 'EXPORT_DISABLED', 'La descarga de reportes no está habilitada para tu usuario. Pídele al administrador que la active') });
    renderApp('/analytics');
    await screen.findByRole('table', { name: 'Ventas' });
    await userEvent.click(screen.getByRole('button', { name: 'Descargar CSV' }));
    expect(await screen.findByText(/no está habilitada para tu usuario/)).toBeInTheDocument();
    expect(downloads).toEqual([]);
  });
});

describe('Escalamiento · miniatura y titular (v20)', () => {
  it('cada anuncio del reporte se ve con su miniatura, su titular y su id; lo que no tiene id sigue como texto', async () => {
    const w = world();
    const calls: string[] = [];
    mockApi({
      ...server(w),
      'GET /analytics/reports/winning_ads': () => ({ body: { ...WINNING(false), rows: [{ ad: 'Define Tu Abdomen', ad_id: '120210000000000011', chats: 33, sales: 4, revenue: '400.00', close_rate: '12.1 %' }, { ad: 'Sin datos del anuncio', ad_id: null, chats: 2, sales: 0, revenue: '0.00', close_rate: '0.0 %' }] } }),
      'GET /ads/creatives': (c) => { calls.push(c.query.get('ids') ?? ''); return { body: { items: { '120210000000000011': { source_id: '120210000000000011', headline: 'Define Tu Abdomen', body: null, source_url: null, platform: 'instagram', thumbnail_url: 'https://almacen.test/a.jpg' } } } }; },
    });
    renderApp('/analytics');
    await userEvent.click(await screen.findByRole('tab', { name: 'Escalamiento' }));
    const table = within(await screen.findByRole('table', { name: /fecha de llegada/ }));
    expect(await table.findByAltText('Miniatura del anuncio «Define Tu Abdomen»')).toHaveAttribute('src', 'https://almacen.test/a.jpg');
    expect(table.getByText('ID 120210000000000011')).toBeInTheDocument();
    expect(table.getByText('Sin datos del anuncio')).toBeInTheDocument();
    expect(calls).toEqual(['120210000000000011']); // solo pide los anuncios con id
  });
});

describe('Escalamiento · id completo y enlace al anuncio', () => {
  it('dos anuncios distintos con el mismo titular se distinguen por su id completo, y solo un enlace https se ofrece como «Ver anuncio»', async () => {
    const w = world();
    const a = '120251000000110691';
    const b = '120251000000220691';
    mockApi({
      ...server(w),
      'GET /analytics/reports/winning_ads': () => ({ body: { ...WINNING(false), rows: [{ ad: 'Especialízate en Pestañas', ad_id: a, chats: 12, sales: 1, revenue: '50.00', close_rate: '8.3 %' }, { ad: 'Especialízate en Pestañas', ad_id: b, chats: 17, sales: 1, revenue: '50.00', close_rate: '5.9 %' }] } }),
      'GET /ads/creatives': () => ({ body: { items: {
        [a]: { source_id: a, headline: 'Especialízate en Pestañas', body: null, source_url: 'https://fb.me/anuncio-a', platform: 'facebook', thumbnail_url: null },
        [b]: { source_id: b, headline: 'Especialízate en Pestañas', body: null, source_url: 'javascript:alert(1)', platform: 'facebook', thumbnail_url: null },
      } } }),
    });
    renderApp('/analytics');
    await userEvent.click(await screen.findByRole('tab', { name: 'Escalamiento' }));
    const table = within(await screen.findByRole('table', { name: /fecha de llegada/ }));
    expect(await table.findByText(`ID ${a}`)).toBeInTheDocument();
    expect(table.getByText(`ID ${b}`)).toBeInTheDocument();
    const links = await table.findAllByRole('link', { name: 'Ver anuncio' });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://fb.me/anuncio-a');
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

describe('Escalamiento · campaña y conjunto (v20)', () => {
  it('la celda del anuncio muestra su nombre real y debajo la campaña y el conjunto', async () => {
    const w = world();
    mockApi({
      ...server(w),
      'GET /analytics/reports/winning_ads': () => ({ body: { ...WINNING(false), rows: [{ ad: 'Define Tu Abdomen', ad_id: '120210000000000011', chats: 33, sales: 4, revenue: '400.00', close_rate: '12.1 %' }] } }),
      'GET /ads/creatives': () => ({ body: { items: { '120210000000000011': { source_id: '120210000000000011', headline: 'Define Tu Abdomen', body: null, source_url: null, platform: 'instagram', thumbnail_url: null, ad_name: 'Prefiero sufrir así', adset_name: 'RMKT', campaign_name: 'SERVICIOS PASIEL', names_status: 'ok' } } } }),
    });
    renderApp('/analytics');
    await userEvent.click(await screen.findByRole('tab', { name: 'Escalamiento' }));
    const table = within(await screen.findByRole('table', { name: /fecha de llegada/ }));
    expect(await table.findByText('Prefiero sufrir así')).toBeInTheDocument();
    expect(table.getByText('SERVICIOS PASIEL · RMKT')).toBeInTheDocument();
  });
});
