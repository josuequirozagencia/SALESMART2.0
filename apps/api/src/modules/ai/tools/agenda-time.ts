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

const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'] as const;

/** Las palabras con las que el modelo nombra un día en las herramientas de agenda: la fecha la pone SIEMPRE el servidor. */
export const DAY_WORDS = ['hoy', 'mañana', 'pasado mañana', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'] as const;
export type DayWord = (typeof DAY_WORDS)[number];

const isoDay = (d: { y: number; m: number; d: number }): string => `${d.y}-${pad(d.m)}-${pad(d.d)}`;
const weekdayOf = (day: string): string => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]!;

/** La fecha (`AAAA-MM-DD`) de una de esas palabras: un día de la semana es el primero con ese nombre, contando hoy. */
export function resolveDay(word: DayWord, now: Date, timeZone: string): string {
  const today = localDate(now, timeZone);
  const near = ['hoy', 'mañana', 'pasado mañana'].indexOf(word);
  if (near >= 0) return isoDay(addDays(today, near));
  return Array.from({ length: 7 }, (_, i) => isoDay(addDays(today, i))).find((d) => weekdayOf(d) === word)!;
}

/** ¿Esa fecha puede ser el día que se nombró? Un día de la semana vale para cualquier semana («el jueves» puede ser el 7 que ya se acordó); «hoy» y «mañana» son un solo día. */
export const dayMatches = (word: DayWord, day: string, now: Date, timeZone: string): boolean => ((WEEKDAYS as readonly string[]).includes(word) ? weekdayOf(day) === word : resolveDay(word, now, timeZone) === day);

/** «jueves, 31 de diciembre (2026-12-31)» */
export const sayDay = (day: string): string => `${dayName(new Date(`${day}T00:00:00Z`), 'UTC')} (${day})`;

const MONTHS = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
const PLAIN_DAY = '(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo)';
/** Con esto en el mensaje, el día no se puede dar por seguro: una fecha escrita, otra semana, un día que NO le sirve o el día de la cita que ya tiene. */
const UNSURE = new RegExp(`\\b(?:no|ni|tampoco|proxim[oa]s?|siguientes?|semanas?|que viene|${MONTHS})\\b|\\bdel? ${PLAIN_DAY}\\b|\\b${PLAIN_DAY} \\d{1,2}\\b(?! ?(?::|am|pm|a\\.|p\\.|h))|\\b\\d{1,2}[/-]\\d{1,2}\\b`);

/** El único día que el cliente nombra en su mensaje («el jueves a las 11»), o null si no nombra ninguno, nombra varios o no es seguro. «La mañana» (la parte del día) no cuenta como «mañana». */
export function mentionedDay(text: string): DayWord | null {
  const t = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\b(?:la|las|esta) mananas?\b/g, ' ');
  if (UNSURE.test(t)) return null;
  const found = new Set(t.match(new RegExp(`\\bpasado manana\\b|\\bmanana\\b|\\bhoy\\b|\\b${PLAIN_DAY}\\b`, 'g')) ?? []);
  if (found.size !== 1) return null;
  const [plain] = found;
  return DAY_WORDS.find((w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '') === plain) ?? null;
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
