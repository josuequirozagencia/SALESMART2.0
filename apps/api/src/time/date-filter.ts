import { addDays, instantAt, localDate, type LocalDate } from './zone';

/**
 * Filtros por fecha, comunes a Contactos, Oportunidades, Ventas y campañas. Los días son los de la ZONA HORARIA DE LA EMPRESA (no los del navegador ni los de UTC); las fechas se guardan en UTC.
 * Un filtro es un atajo (`preset`) O un rango de días `from`/`to` (ambos opcionales, inclusivos), nunca los dos. El resultado es un intervalo semiabierto `[from, to)` de instantes, así que
 * el último día entra completo y el cambio de hora no deja huecos ni repite horas. Funciones puras: no tocan la base de datos.
 */
export const DATE_PRESETS = ['today', 'yesterday', 'last_7d', 'last_30d', 'last_90d', 'this_month', 'last_month'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export interface DateFilterInput {
  readonly preset?: DatePreset | undefined;
  /** `AAAA-MM-DD` (día de la empresa, inclusivo). */
  readonly from?: string | undefined;
  /** `AAAA-MM-DD` (día de la empresa, inclusivo). */
  readonly to?: string | undefined;
}

export interface DateRange {
  /** Inclusivo; null = sin límite inferior. */
  readonly from: Date | null;
  /** EXCLUSIVO; null = sin límite superior. */
  readonly to: Date | null;
}

export interface DateIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

/** `AAAA-MM-DD` → día del calendario, o null si no existe (31 de febrero, mes 13…) o está fuera de 2000–2100. */
export function parseDay(s: string): LocalDate | null {
  const m = DAY.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < MIN_YEAR || y > MAX_YEAR || mo < 1 || mo > 12 || d < 1) return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? { y, m: mo, d } : null;
}

const key = (d: LocalDate): number => d.y * 10_000 + d.m * 100 + d.d;

/** Errores del filtro (vacío si está bien). `name` es el prefijo del parámetro: `created` o `updated`. */
export function dateFilterIssues(name: string, f: DateFilterInput): DateIssue[] {
  const out: DateIssue[] = [];
  const hasRange = f.from !== undefined || f.to !== undefined;
  if (f.preset !== undefined && hasRange) {
    out.push({ path: `${name}_preset`, code: 'conflict', message: 'Elige un atajo o un rango de fechas, no los dos a la vez' });
    return out;
  }
  const from = f.from === undefined ? null : parseDay(f.from);
  const to = f.to === undefined ? null : parseDay(f.to);
  if (f.from !== undefined && !from) out.push({ path: `${name}_from`, code: 'invalid_date', message: 'La fecha «desde» no es válida: usa AAAA-MM-DD' });
  if (f.to !== undefined && !to) out.push({ path: `${name}_to`, code: 'invalid_date', message: 'La fecha «hasta» no es válida: usa AAAA-MM-DD' });
  if (from && to && key(from) > key(to)) out.push({ path: `${name}_to`, code: 'invalid_range', message: 'La fecha «hasta» no puede ser anterior a la fecha «desde»' });
  return out;
}

/** El primer día del mes de `d` desplazado `delta` meses. */
function monthStart(d: LocalDate, delta: number): LocalDate {
  const t = new Date(Date.UTC(d.y, d.m - 1 + delta, 1));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: 1 };
}

/**
 * El intervalo `[from, to)` del filtro en la zona de la empresa, a la hora `now`. Sin filtro (o vacío) no hay límites. Los atajos:
 * hoy · ayer · últimos 7 días (hoy y los 6 anteriores) · últimos 30 días (hoy y los 29 anteriores) · últimos 90 días (hoy y los 89 anteriores) · este mes (del día 1 a hoy) · mes pasado (el mes calendario anterior completo).
 * Quien llama ya validó el filtro con `dateFilterIssues`; uno inválido lanza un `Error` (es un fallo de programación, no de la persona).
 */
export function resolveDateFilter(f: DateFilterInput | undefined, timeZone: string, now: Date): DateRange {
  const none: DateRange = { from: null, to: null };
  if (!f) return none;
  const issues = dateFilterIssues('date', f);
  if (issues.length > 0) throw new Error(`Filtro de fecha inválido: ${issues[0]!.message}`);
  const start = (d: LocalDate): Date => instantAt(d, 0, timeZone);
  if (f.preset) {
    const today = localDate(now, timeZone);
    const t: LocalDate = { y: today.y, m: today.m, d: today.d };
    const tomorrow = addDays(t, 1);
    switch (f.preset) {
      case 'today':
        return { from: start(t), to: start(tomorrow) };
      case 'yesterday':
        return { from: start(addDays(t, -1)), to: start(t) };
      case 'last_7d':
        return { from: start(addDays(t, -6)), to: start(tomorrow) };
      case 'last_30d':
        return { from: start(addDays(t, -29)), to: start(tomorrow) };
      case 'last_90d':
        return { from: start(addDays(t, -89)), to: start(tomorrow) };
      case 'this_month':
        return { from: start(monthStart(t, 0)), to: start(tomorrow) };
      case 'last_month':
        return { from: start(monthStart(t, -1)), to: start(monthStart(t, 0)) };
    }
  }
  const from = f.from === undefined ? null : parseDay(f.from);
  const to = f.to === undefined ? null : parseDay(f.to);
  return { from: from ? start(from) : null, to: to ? start(addDays(to, 1)) : null };
}

/** ¿El filtro limita algo? */
export const hasDateFilter = (f: DateFilterInput | undefined): boolean => !!f && (f.preset !== undefined || f.from !== undefined || f.to !== undefined);
