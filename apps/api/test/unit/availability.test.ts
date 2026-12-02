import { describe, expect, it } from 'vitest';
import { fits, freeSlots, nearestSlots, type AvailabilityInput, type BusyBlock } from '../../src/modules/appointments/availability';
import { alwaysOpen, openWindows, type Calendar, type Interval, type Week } from '../../src/modules/sla/calendar';
import { localDate } from '../../src/time/zone';

const GYE = 'America/Guayaquil'; // UTC−5 todo el año
const NY = 'America/New_York'; // con cambio de horario

const gye = (iso: string): Date => new Date(`${iso}-05:00`);
const hm = (s: number, e: number): Interval => [s, e];
const t = (h: number, m = 0): number => h * 60 + m;
/** Lunes a sábado, 08:30 a 18:00. */
const MON_SAT: Week = [[], ...Array.from({ length: 6 }, () => [hm(t(8, 30), t(18))])];
/** Todos los días, 09:00–12:00 y 14:00–18:00 (horario partido). */
const SPLIT: Week = Array.from({ length: 7 }, () => [hm(t(9), t(12)), hm(t(14), t(18))]);
const cal = (week: Week = MON_SAT, over: Partial<Calendar> = {}): Calendar => ({ timeZone: GYE, week, holidays: new Set(), yearly: new Set(), ...over });

// Lunes 7 de diciembre de 2026
const MONDAY_7AM = gye('2026-12-07T07:00:00');
const block = (from: string, to: string): BusyBlock => ({ startsAt: gye(`2026-12-07T${from}:00`), endsAt: gye(`2026-12-07T${to}:00`) });

const base = (over: Partial<AvailabilityInput> = {}): AvailabilityInput => ({
  calendar: cal(),
  now: MONDAY_7AM,
  durationMinutes: 30,
  capacity: 1,
  bufferMinutes: 0,
  minNoticeMinutes: 60,
  horizonDays: 14,
  booked: [],
  ...over,
});

const at = (input: AvailabilityInput, hhmm: string, opts?: { requireGrid?: boolean }) => fits(input, gye(`2026-12-07T${hhmm}:00`), opts);
const hours = (slots: ReadonlyArray<{ startsAt: Date }>): string[] => slots.map((s) => new Date(s.startsAt.getTime() - 5 * 3_600_000).toISOString().slice(11, 16));

describe('tramos abiertos de un calendario', () => {
  it('enumera los tramos de la ventana, recortados a ella', () => {
    const w = openWindows(cal(), gye('2026-12-07T08:00:00'), gye('2026-12-07T23:00:00'));
    expect(w.map(([a, b]) => [a.toISOString(), b.toISOString()])).toEqual([[gye('2026-12-07T08:30:00').toISOString(), gye('2026-12-07T18:00:00').toISOString()]]);
  });

  it('une el cierre de medianoche con la apertura del día siguiente (24 h)', () => {
    const w = openWindows(alwaysOpen(GYE), gye('2026-12-07T20:00:00'), gye('2026-12-08T04:00:00'));
    expect(w).toHaveLength(1);
    expect(w[0]![0].getTime()).toBe(gye('2026-12-07T20:00:00').getTime());
    expect(w[0]![1].getTime()).toBe(gye('2026-12-08T04:00:00').getTime());
  });

  it('sin ventana o con ventana al revés no hay tramos', () => {
    expect(openWindows(cal(), gye('2026-12-07T10:00:00'), gye('2026-12-07T10:00:00'))).toEqual([]);
    expect(openWindows(cal(), gye('2026-12-07T10:00:00'), gye('2026-12-07T09:00:00'))).toEqual([]);
  });
});

describe('horas libres', () => {
  it('ofrece las horas de la rejilla dentro del horario, la última justo antes del cierre', () => {
    const s = freeSlots(base(), { until: gye('2026-12-07T23:59:00') });
    expect(hours(s)[0]).toBe('08:30');
    expect(hours(s).at(-1)).toBe('17:30');
    expect(s).toHaveLength(37); // 08:30 … 17:30 cada 15 min
    expect(s[0]!.remaining).toBe(1);
    expect(s[0]!.endsAt.getTime() - s[0]!.startsAt.getTime()).toBe(30 * 60_000);
  });

  it('respeta la anticipación mínima desde ahora', () => {
    const s = freeSlots(base({ now: gye('2026-12-07T08:00:00'), minNoticeMinutes: 60 }), { limit: 2 });
    expect(hours(s)).toEqual(['09:00', '09:15']);
  });

  it('no ofrece nada más allá del horizonte', () => {
    const s = freeSlots(base({ horizonDays: 1 }));
    expect(s.every((x) => x.endsAt.getTime() <= MONDAY_7AM.getTime() + 86_400_000)).toBe(true);
    expect(freeSlots(base({ horizonDays: 1 })).length).toBeGreaterThan(0);
    expect(at(base({ horizonDays: 1 }), '10:00').ok).toBe(true);
    const r = fits(base({ horizonDays: 1 }), gye('2026-12-09T10:00:00'));
    expect(r).toEqual({ ok: false, reason: 'horizon' });
  });

  it('un domingo y un feriado están cerrados; el feriado se salta', () => {
    expect(fits(base(), gye('2026-12-13T10:00:00'))).toEqual({ ok: false, reason: 'closed' }); // domingo
    const withHoliday = base({ calendar: cal(MON_SAT, { holidays: new Set(['2026-12-08']) }) });
    expect(fits(withHoliday, gye('2026-12-08T10:00:00'))).toEqual({ ok: false, reason: 'closed' });
    expect(fits(withHoliday, gye('2026-12-09T10:00:00')).ok).toBe(true);
    const yearly = base({ calendar: cal(MON_SAT, { yearly: new Set(['12-09']) }) });
    expect(fits(yearly, gye('2026-12-09T10:00:00'))).toEqual({ ok: false, reason: 'closed' });
  });

  it('con horario partido no cruza el descanso', () => {
    const i = base({ calendar: cal(SPLIT) });
    expect(at(i, '11:30').ok).toBe(true); // 11:30–12:00
    expect(at(i, '11:45')).toEqual({ ok: false, reason: 'closed' }); // se pasa del cierre de las 12
    expect(at(i, '12:30')).toEqual({ ok: false, reason: 'closed' }); // en el descanso
    expect(at(i, '13:45')).toEqual({ ok: false, reason: 'closed' }); // empieza antes de abrir
    expect(at(i, '14:00').ok).toBe(true);
  });

  it('una cita de 24 h abiertas puede cruzar la medianoche', () => {
    const i = base({ calendar: alwaysOpen(GYE), durationMinutes: 30 });
    expect(fits(i, gye('2026-12-07T23:45:00')).ok).toBe(true);
  });
});

describe('choques y capacidad', () => {
  it('con capacidad 1, una cita ocupa su intervalo y una pegada no choca', () => {
    const i = base({ booked: [block('10:00', '10:30')] });
    expect(at(i, '10:00')).toEqual({ ok: false, reason: 'full' });
    expect(at(i, '09:45')).toEqual({ ok: false, reason: 'full' }); // 09:45–10:15 pisa
    expect(at(i, '10:15')).toEqual({ ok: false, reason: 'full' });
    expect(at(i, '09:30').ok).toBe(true); // termina justo cuando empieza la otra
    expect(at(i, '10:30').ok).toBe(true); // empieza justo cuando termina la otra
  });

  it('el relleno ensancha cada cita: no se puede pegar a otra', () => {
    const i = base({ bufferMinutes: 15, booked: [block('10:00', '10:30')] });
    expect(at(i, '10:30')).toEqual({ ok: false, reason: 'full' }); // faltan 15 min de descanso
    expect(at(i, '10:45').ok).toBe(true);
    expect(at(i, '09:30')).toEqual({ ok: false, reason: 'full' }); // la nueva necesita su propio descanso antes de la otra
    expect(at(i, '09:15').ok).toBe(true);
  });

  it('con capacidad 2 caben dos a la vez y la tercera no', () => {
    const one = base({ capacity: 2, booked: [block('10:00', '10:30')] });
    expect(at(one, '10:00')).toEqual({ ok: true, remaining: 1 });
    const two = base({ capacity: 2, booked: [block('10:00', '10:30'), block('10:00', '10:30')] });
    expect(at(two, '10:00')).toEqual({ ok: false, reason: 'full' });
    expect(at(two, '10:30').ok).toBe(true);
  });

  it('con capacidad 2 cuenta lo simultáneo, no lo acumulado: dos citas seguidas no llenan una cita larga', () => {
    const i = base({ capacity: 2, durationMinutes: 60, booked: [block('10:00', '10:30'), block('10:30', '11:00')] });
    expect(at(i, '10:00')).toEqual({ ok: true, remaining: 1 });
  });

  it('una persona no puede estar en dos citas a la vez, aunque la agenda tenga cupo', () => {
    const i = base({ capacity: 5, personBusy: [block('10:00', '10:30')] });
    expect(at(i, '10:00')).toEqual({ ok: false, reason: 'person_busy' });
    expect(at(i, '10:30').ok).toBe(true);
    expect(at(base({ capacity: 5 }), '10:00').ok).toBe(true); // sin dato de la persona no se mira
  });

  it('las horas libres omiten las ocupadas y las alternativas son las más cercanas, a igual distancia la más temprana', () => {
    const i = base({ booked: [block('10:00', '12:00')] });
    const free = hours(freeSlots(i, { from: gye('2026-12-07T09:00:00'), until: gye('2026-12-07T13:00:00') }));
    expect(free).toEqual(['09:00', '09:15', '09:30', '12:00', '12:15', '12:30', '12:45']);
    expect(hours(nearestSlots(i, gye('2026-12-07T10:30:00'), 3))).toEqual(['09:00', '09:15', '09:30']) // 09:00 y 12:00 distan lo mismo (90 min): gana la más temprana;
  });
});

describe('rejilla, validez y cambio de hora', () => {
  it('con rejilla exigida, una hora fuera de la rejilla se rechaza; sin exigirla, vale', () => {
    expect(at(base(), '10:07', { requireGrid: true })).toEqual({ ok: false, reason: 'off_grid' });
    expect(at(base(), '10:07').ok).toBe(true);
    expect(at(base(), '10:15', { requireGrid: true }).ok).toBe(true);
  });

  it('una hora anterior a la anticipación mínima no vale', () => {
    expect(fits(base({ now: gye('2026-12-07T10:00:00'), minNoticeMinutes: 60 }), gye('2026-12-07T10:30:00'))).toEqual({ ok: false, reason: 'notice' });
    expect(fits(base({ now: gye('2026-12-07T10:00:00'), minNoticeMinutes: 60 }), gye('2026-12-07T11:00:00')).ok).toBe(true);
  });

  it('entradas inválidas no rompen: no ofrecen nada', () => {
    expect(fits(base({ durationMinutes: 0 }), gye('2026-12-07T10:00:00'))).toEqual({ ok: false, reason: 'invalid' });
    expect(fits(base({ capacity: 0 }), gye('2026-12-07T10:00:00'))).toEqual({ ok: false, reason: 'invalid' });
    expect(fits(base(), new Date(Number.NaN))).toEqual({ ok: false, reason: 'invalid' });
    expect(freeSlots(base({ durationMinutes: 0 }))).toEqual([]);
  });

  it('en el día del cambio de hora hay las horas que de verdad existen (92 al adelantar, 100 al atrasar)', () => {
    const open = (day: string): number => {
      const input: AvailabilityInput = { ...base({ calendar: alwaysOpen(NY), durationMinutes: 15, minNoticeMinutes: 0, horizonDays: 400 }), now: new Date('2026-03-01T00:00:00Z') };
      const from = new Date(`${day}T00:00:00-05:00`);
      const slots = freeSlots(input, { from: new Date(from.getTime() - 86_400_000), until: new Date(from.getTime() + 3 * 86_400_000) });
      const target = day === '2026-03-08' ? { y: 2026, m: 3, d: 8 } : { y: 2026, m: 11, d: 1 };
      return slots.filter((s) => {
        const l = localDate(s.startsAt, NY);
        return l.y === target.y && l.m === target.m && l.d === target.d;
      }).length;
    };
    expect(open('2026-03-08')).toBe(92); // 23 h
    const fall = (): number => {
      const input: AvailabilityInput = { ...base({ calendar: alwaysOpen(NY), durationMinutes: 15, minNoticeMinutes: 0, horizonDays: 400 }), now: new Date('2026-10-25T00:00:00Z') };
      const slots = freeSlots(input, { from: new Date('2026-10-31T00:00:00Z'), until: new Date('2026-11-03T00:00:00Z') });
      return slots.filter((s) => {
        const l = localDate(s.startsAt, NY);
        return l.y === 2026 && l.m === 11 && l.d === 1;
      }).length;
    };
    expect(fall()).toBe(100); // 25 h
  });
});
