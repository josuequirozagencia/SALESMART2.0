import { addDays, instantAt, localDate } from '../../../time/zone';

/**
 * Las horas de la agenda tal como las ve y las escribe el modelo (enmienda al ADR-79). SIEMPRE son la hora de la empresa: antes la lista iba en UTC («15:45Z → 10:45») y el modelo mezclaba las dos, o
 * inventaba la fecha porque nadie le decía qué día es hoy.
 */
const pad = (n: number): string => String(n).padStart(2, '0');

/** El día y la hora de un instante en la zona de la empresa: `2026-12-30` y `10:45`. */
export function wallClock(at: Date, timeZone: string): { day: string; time: string } {
  const d = localDate(at, timeZone);
  return { day: `${d.y}-${pad(d.m)}-${pad(d.d)}`, time: `${pad(Math.floor(d.minutes / 60))}:${pad(d.minutes % 60)}` };
}

const dayName = (at: Date, timeZone: string): string => new Intl.DateTimeFormat('es-EC', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(at);

/** «martes, 29 de diciembre (2026-12-29) a las 17:20»: con la fecha completa, para que el modelo no adivine el año ni el día. */
export function sayWhen(at: Date, timeZone: string): string {
  const { day, time } = wallClock(at, timeZone);
  return `${dayName(at, timeZone)} (${day}) a las ${time}`;
}

/** Cuántos días lleva el calendario que se le da al modelo. */
const CALENDAR_DAYS = 14;

/**
 * Los próximos días con su nombre y su fecha: «hoy martes 2026-12-29, mañana miércoles 2026-12-30, …». El modelo no sabe calcular qué día de la semana cae una fecha: sin esta lista, a «el jueves» le puso
 * «jueves, 5 de enero», que era martes.
 */
export function nextDays(now: Date, timeZone: string): string {
  const today = localDate(now, timeZone);
  const weekday = new Intl.DateTimeFormat('es-EC', { timeZone: 'UTC', weekday: 'long' });
  const near = ['hoy ', 'mañana ', 'pasado mañana '];
  return Array.from({ length: CALENDAR_DAYS }, (_, i) => {
    const d = addDays(today, i);
    return `${near[i] ?? ''}${weekday.format(new Date(Date.UTC(d.y, d.m - 1, d.d)))} ${d.y}-${pad(d.m)}-${pad(d.d)}`;
  }).join(', ');
}

/** Las horas agrupadas por día, una línea por día: «- miércoles, 30 de diciembre (2026-12-30): 10:30, 10:45, 11:00». */
export function slotsByDay(slots: readonly Date[], timeZone: string): string[] {
  const days = new Map<string, { name: string; times: string[] }>();
  for (const s of slots) {
    const { day, time } = wallClock(s, timeZone);
    const entry = days.get(day) ?? { name: dayName(s, timeZone), times: [] };
    entry.times.push(time);
    days.set(day, entry);
  }
  return [...days].map(([day, d]) => `- ${d.name} (${day}): ${d.times.join(', ')}`);
}

/**
 * La hora que escribió el modelo. `AAAA-MM-DDTHH:MM` es la hora de la empresa; con un desfase explícito (`-05:00`) se respeta. Una «Z» al final también se lee como hora de la empresa: al modelo nunca se le
 * da una hora en UTC, así que esa «Z» es una costumbre suya, y tomarla en serio agendaría a otra hora. Null si no se entiende o ese día no existe.
 */
export function parseCompanyTime(raw: unknown, timeZone: string): Date | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number) as [number, number, number, number, number, number];
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  const zone = m[7];
  if (zone && zone.toUpperCase() !== 'Z') {
    const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad(s)}${zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone}`);
    return Number.isNaN(at.getTime()) ? null : at;
  }
  return new Date(instantAt({ y, m: mo, d }, h * 60 + mi, timeZone).getTime() + s * 1000);
}
