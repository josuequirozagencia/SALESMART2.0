import type { DateFilter } from '../contacts/contactDates';
import { todayIn, zonedToIso } from '../../lib/zone';

/** El servidor de analítica admite como máximo este número de días por consulta. */
export const MAX_PERIOD_DAYS = 366;

const shift = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const monthStart = (day: string, delta: number): string => {
  const [y, m] = day.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 10);
};

/**
 * El periodo elegido en el selector de fechas como instantes `[from, to)`, contando los días de la zona de la empresa (igual que los filtros del servidor).
 * Sin nada elegido, los últimos 30 días. Un rango abierto se completa (hasta hoy, o hasta un año antes del final) y uno de más de un año se recorta: `cut` lo avisa.
 */
export function periodRange(f: DateFilter, timeZone: string, now = Date.now()): { from: string; to: string; cut: boolean } {
  const today = todayIn(timeZone, now);
  const tomorrow = shift(today, 1);
  const [first, end] = ((): [string, string] => {
    switch (f.preset) {
      case 'today': return [today, tomorrow];
      case 'yesterday': return [shift(today, -1), today];
      case 'last_7d': return [shift(today, -6), tomorrow];
      case 'last_90d': return [shift(today, -89), tomorrow];
      case 'this_month': return [monthStart(today, 0), tomorrow];
      case 'last_month': return [monthStart(today, -1), monthStart(today, 0)];
      case 'last_30d': return [shift(today, -29), tomorrow];
      default: {
        if (!f.from && !f.to) return [shift(today, -29), tomorrow];
        const last = f.to || (f.from > today ? f.from : today);
        return [f.from || shift(last, 1 - MAX_PERIOD_DAYS), shift(last, 1)];
      }
    }
  })();
  const limit = shift(end, -MAX_PERIOD_DAYS);
  const start = first < limit ? limit : first;
  const iso = (day: string): string => zonedToIso(day, '00:00', timeZone) ?? `${day}T00:00:00.000Z`;
  return { from: iso(start), to: iso(end), cut: start !== first };
}
