import { openWindows, type Calendar } from '../sla';

/**
 * Disponibilidad de una agenda (V28, parte 1; ADR-79): núcleo PURO, sin base de datos ni reloj propio. Dado el horario laboral (el calendario de `modules/sla`), las citas ya
 * activas y las reglas del tipo de cita, dice qué horas están libres, si una hora concreta cabe y cuáles son las alternativas más cercanas.
 *
 * Reglas:
 * - La cita cabe entera dentro de un tramo ABIERTO del calendario (feriados, horarios partidos y cambio de hora ya vienen resueltos por el calendario).
 * - Una cita activa ocupa [inicio, fin + relleno). Dos citas chocan si esos intervalos se solapan; una que termina justo cuando otra empieza NO choca (con relleno 0).
 * - Una agenda con capacidad N admite hasta N citas a la vez: en ningún instante de la cita nueva puede haber N ocupadas.
 * - Una persona no puede estar en dos citas a la vez (D11): si se pasan las citas de la persona (`personBusy`), la nueva solo cabe si ella está libre (capacidad 1, sin relleno).
 * - Anticipación mínima y horizonte máximo se miden desde `now`. La rejilla (15 min) se alinea con el reloj (múltiplos de la rejilla desde el origen de la época), que coincide con la
 *   hora de pared en toda zona cuyo desfase sea múltiplo de 15 minutos.
 * Los instantes son siempre `Date`; nada aquí depende de la zona horaria salvo el calendario.
 */

export const DEFAULT_GRID_MINUTES = 15;
const MIN = 60_000;

/** Una cita que ocupa la agenda (solo las activas: las canceladas y las completadas no cuentan). */
export interface BusyBlock {
  readonly startsAt: Date;
  readonly endsAt: Date;
}

export interface AvailabilityInput {
  readonly calendar: Calendar;
  readonly now: Date;
  readonly durationMinutes: number;
  /** Cuántas citas a la vez admite la agenda (1 a 20; la personal es 1). */
  readonly capacity: number;
  /** Minutos de descanso tras cada cita (0 a 60). */
  readonly bufferMinutes: number;
  /** Anticipación mínima con la que se puede agendar, en minutos desde `now`. */
  readonly minNoticeMinutes: number;
  /** Cuántos días hacia adelante se puede agendar. */
  readonly horizonDays: number;
  /** Citas activas de ESTA agenda. */
  readonly booked: readonly BusyBlock[];
  /** Citas activas de la persona asignada, en cualquier agenda (D11); si no se pasa, no se mira. */
  readonly personBusy?: readonly BusyBlock[];
  /** Rejilla de horas ofrecidas, en minutos (15 por omisión). */
  readonly gridMinutes?: number;
}

export interface Slot {
  readonly startsAt: Date;
  readonly endsAt: Date;
  /** Cupos que quedan a esa hora (1 a la capacidad). */
  readonly remaining: number;
}

/** Por qué no cabe una hora concreta. */
export type NoFit = 'invalid' | 'notice' | 'horizon' | 'closed' | 'full' | 'person_busy' | 'off_grid';

export type Fit = { readonly ok: true; readonly remaining: number } | { readonly ok: false; readonly reason: NoFit };

/** Cuántas de las citas (ya ensanchadas por el relleno) se pisan a la vez, como máximo, dentro de [start, end). */
function peakOverlap(blocks: readonly BusyBlock[], bufferMs: number, start: number, end: number): number {
  const edges: Array<[number, number]> = [];
  for (const b of blocks) {
    const a = b.startsAt.getTime();
    const z = b.endsAt.getTime() + bufferMs;
    if (z <= start || a >= end) continue;
    edges.push([Math.max(a, start), 1], [Math.min(z, end), -1]);
  }
  // Al empatar, primero se cierran las que terminan: una que acaba justo cuando otra empieza no cuenta como simultánea
  edges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let cur = 0;
  let peak = 0;
  for (const [, delta] of edges) {
    cur += delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

/** ¿Cabe una cita de `durationMinutes` que empieza en `startsAt`? Toda la comprobación, con el motivo si no cabe. `requireGrid` exige que la hora caiga en la rejilla (lo usa la IA). */
export function fits(input: AvailabilityInput, startsAt: Date, opts: { requireGrid?: boolean } = {}): Fit {
  const start = startsAt.getTime();
  const dur = input.durationMinutes * MIN;
  if (!Number.isFinite(start) || !(input.durationMinutes > 0) || !(input.capacity >= 1)) return { ok: false, reason: 'invalid' };
  const grid = (input.gridMinutes ?? DEFAULT_GRID_MINUTES) * MIN;
  if (opts.requireGrid && start % grid !== 0) return { ok: false, reason: 'off_grid' };
  const now = input.now.getTime();
  if (start < now + input.minNoticeMinutes * MIN) return { ok: false, reason: 'notice' };
  const end = start + dur;
  const limit = now + input.horizonDays * 86_400_000;
  if (end > limit) return { ok: false, reason: 'horizon' };
  const open = openWindows(input.calendar, new Date(start), new Date(end));
  // Entera dentro de UN tramo abierto: un solo tramo que cubre [start, end)
  if (!(open.length === 1 && open[0]![0].getTime() <= start && open[0]![1].getTime() >= end)) return { ok: false, reason: 'closed' };
  const taken = occupancy(input, start, end);
  if (taken.clash) return { ok: false, reason: taken.clash };
  return { ok: true, remaining: input.capacity - taken.peak };
}

/** Cupo de la agenda y disponibilidad de la persona para [start, end). */
function occupancy(input: Pick<AvailabilityInput, 'booked' | 'personBusy' | 'capacity' | 'bufferMinutes'>, start: number, end: number): { peak: number; clash: 'full' | 'person_busy' | null } {
  const buffer = input.bufferMinutes * MIN;
  // La cita nueva también ocupa su relleno: se mide contra [start, end + relleno)
  const peak = peakOverlap(input.booked, buffer, start, end + buffer);
  if (peak >= input.capacity) return { peak, clash: 'full' };
  if (input.personBusy && peakOverlap(input.personBusy, 0, start, end) >= 1) return { peak, clash: 'person_busy' };
  return { peak, clash: null };
}

/**
 * Solo los CHOQUES (cupo y persona), sin horario, anticipación ni horizonte: lo que se le exige a una persona que agenda a mano (D14).
 */
export function clashOf(input: Pick<AvailabilityInput, 'booked' | 'personBusy' | 'capacity' | 'bufferMinutes' | 'durationMinutes'>, startsAt: Date): 'full' | 'person_busy' | null {
  const start = startsAt.getTime();
  return occupancy(input, start, start + input.durationMinutes * MIN).clash;
}

/** Los instantes de la rejilla dentro de [from, to), alineados con el reloj. */
function* gridStarts(from: number, to: number, gridMs: number): Generator<number> {
  for (let t = Math.ceil(from / gridMs) * gridMs; t < to; t += gridMs) yield t;
}

/**
 * Las horas libres, en orden, a partir de `from` (o de la primera hora permitida si es anterior) y hasta `until` (o el horizonte). `limit` corta la lista. Pensado para
 * «las 12 más cercanas» (IA) y para el selector de horas de la pantalla.
 */
export function freeSlots(input: AvailabilityInput, opts: { from?: Date; until?: Date; limit?: number } = {}): Slot[] {
  const now = input.now.getTime();
  const grid = (input.gridMinutes ?? DEFAULT_GRID_MINUTES) * MIN;
  const earliest = now + input.minNoticeMinutes * MIN;
  const horizon = now + input.horizonDays * 86_400_000;
  const from = Math.max(opts.from?.getTime() ?? earliest, earliest);
  const to = Math.min(opts.until?.getTime() ?? horizon, horizon);
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  const out: Slot[] = [];
  if (!(input.durationMinutes > 0) || !(input.capacity >= 1) || to <= from) return out;
  // Solo vale mirar donde hay tramo abierto: se recorre cada tramo y se prueban sus horas de rejilla
  for (const [wa, wb] of openWindows(input.calendar, new Date(from), new Date(to + input.durationMinutes * MIN))) {
    for (const s of gridStarts(wa.getTime(), wb.getTime(), grid)) {
      if (s < from) continue;
      if (s >= to) return out;
      const r = fits(input, new Date(s));
      if (r.ok) {
        out.push({ startsAt: new Date(s), endsAt: new Date(s + input.durationMinutes * MIN), remaining: r.remaining });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/**
 * Las `count` horas libres más cercanas a la pedida (antes o después), de menor a mayor distancia; a igual distancia, la más temprana. Es lo que se ofrece cuando la hora
 * pedida está ocupada.
 */
export function nearestSlots(input: AvailabilityInput, target: Date, count = 3, range: { from?: Date; until?: Date } = {}): Slot[] {
  const all = freeSlots(input, range);
  const t = target.getTime();
  return all
    .map((s) => ({ s, d: Math.abs(s.startsAt.getTime() - t) }))
    .sort((a, b) => a.d - b.d || a.s.startsAt.getTime() - b.s.startsAt.getTime())
    .slice(0, count)
    .map((x) => x.s)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}
