/**
 * Filtros de fecha de Contactos («Creado» y «Actualizado»). Los días son los de la zona horaria de la EMPRESA: los atajos («Hoy», «Últimos 7 días»…) y el rango
 * «desde–hasta» los resuelve el servidor; aquí solo se arma el filtro, se valida lo que se escribe y se describe en palabras. Sin zona ni `Date`: son
 * fechas de calendario «AAAA-MM-DD».
 */

export const DATE_PRESETS = ['today', 'yesterday', 'last_7d', 'last_30d', 'last_90d', 'this_month', 'last_month'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export const PRESET_LABEL: Record<DatePreset, string> = {
  today: 'Hoy',
  yesterday: 'Ayer',
  last_7d: 'Últimos 7 días',
  last_30d: 'Últimos 30 días',
  last_90d: 'Últimos 90 días',
  this_month: 'Este mes',
  last_month: 'Mes pasado',
};

/** Un filtro de fecha: un atajo o un rango (nunca los dos). Todo vacío = sin filtro. `from` y `to` son «AAAA-MM-DD», ambos inclusivos y opcionales. */
export interface DateFilter {
  preset: '' | DatePreset;
  from: string;
  to: string;
}
export const NO_DATE: DateFilter = { preset: '', from: '', to: '' };

/** Mismos límites que el servidor: años entre 2000 y 2100. */
export const MIN_DAY = '2000-01-01';
export const MAX_DAY = '2100-12-31';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** ¿Es un día de calendario real dentro de los años permitidos? */
export function isValidDay(s: string): boolean {
  const m = DAY.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100) return false;
  const back = new Date(Date.UTC(y, mo - 1, d));
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d;
}

export const isDatePreset = (s: string): s is DatePreset => (DATE_PRESETS as readonly string[]).includes(s);

export const isActiveDate = (f: DateFilter): boolean => f.preset !== '' || f.from !== '' || f.to !== '';

/** Qué está mal en un rango escrito a mano (null = está bien). Los mismos casos que rechaza el servidor con 400. */
export function dateIssue(f: Pick<DateFilter, 'from' | 'to'>): string | null {
  if (f.from && !isValidDay(f.from)) return 'La fecha «Desde» no es válida. Usa una fecha entre 2000 y 2100.';
  if (f.to && !isValidDay(f.to)) return 'La fecha «Hasta» no es válida. Usa una fecha entre 2000 y 2100.';
  if (f.from && f.to && f.to < f.from) return 'La fecha «Hasta» no puede ser anterior a «Desde».';
  return null;
}

/** «2026-12-09» → «09/12/2026». */
export const showDay = (s: string): string => (DAY.test(s) ? s.split('-').reverse().join('/') : s);

/** El filtro en palabras: «Últimos 7 días», «01/12/2026 – 09/12/2026», «Desde 01/12/2026», «Hasta 09/12/2026». */
export function describeDate(f: DateFilter): string {
  if (f.preset) return PRESET_LABEL[f.preset];
  if (f.from && f.to) return f.from === f.to ? showDay(f.from) : `${showDay(f.from)} – ${showDay(f.to)}`;
  if (f.from) return `Desde ${showDay(f.from)}`;
  if (f.to) return `Hasta ${showDay(f.to)}`;
  return '';
}

/** Los parámetros de la petición para un filtro de fecha (`created` → `created_preset`, `created_from`, `created_to`). */
export function dateParams(name: 'created' | 'updated' | 'qualified' | 'entered' | 'sold', f: DateFilter): Array<[string, string]> {
  if (f.preset) return [[`${name}_preset`, f.preset]];
  const out: Array<[string, string]> = [];
  if (f.from) out.push([`${name}_from`, f.from]);
  if (f.to) out.push([`${name}_to`, f.to]);
  return out;
}

/** Lee un filtro de fecha de unos parámetros (de la URL o de una lista guardada), descartando lo que no sea válido en lugar de romper la pantalla. */
export function dateFromParams(get: (key: string) => string | null | undefined, name: 'created' | 'updated' | 'qualified'): DateFilter {
  const preset = get(`${name}_preset`) ?? '';
  if (isDatePreset(preset)) return { preset, from: '', to: '' };
  const from = get(`${name}_from`) ?? '';
  const to = get(`${name}_to`) ?? '';
  const ok = { from: isValidDay(from) ? from : '', to: isValidDay(to) ? to : '' };
  return ok.from && ok.to && ok.to < ok.from ? NO_DATE : { preset: '', ...ok };
}
