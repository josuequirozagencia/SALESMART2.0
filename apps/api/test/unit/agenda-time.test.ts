import { describe, expect, it } from 'vitest';
import { dayMatches, mentionedDay, nextDays, parseCompanyTime, resolveDay, sayDay, sayWhen, slotsByDay } from '../../src/modules/ai/tools/agenda-time';

const TZ = 'America/Guayaquil';
const at = (iso: string): Date => new Date(iso);

describe('las horas de la agenda, siempre en la hora de la empresa', () => {
  it('se dicen con la fecha completa', () => {
    expect(sayWhen(at('2026-12-29T22:20:00Z'), TZ)).toMatch(/martes.*29 de diciembre \(2026-12-29\) a las 17:20/);
    expect(sayWhen(at('2026-12-30T03:00:00Z'), TZ)).toContain('(2026-12-29) a las 22:00');
  });

  it('el calendario empieza en el día de la empresa y cruza el año: «el jueves» es 31 de diciembre', () => {
    const cal = nextDays(at('2026-12-30T00:50:00Z'), TZ).split(', '); // 19:50 del 29 en Guayaquil
    expect(cal).toHaveLength(14);
    expect(cal.slice(0, 4)).toEqual(['hoy martes 2026-12-29', 'mañana miércoles 2026-12-30', 'pasado mañana jueves 2026-12-31', 'viernes 2027-01-01']);
    expect(cal.find((d) => d.includes('jueves'))).toContain('2026-12-31');
    expect(cal).toContain('martes 2027-01-05');
  });

  it('se agrupan por día', () => {
    const out = slotsByDay([at('2026-12-30T15:30:00Z'), at('2026-12-30T15:45:00Z'), at('2026-12-31T14:00:00Z')], TZ);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^- miércoles.*\(2026-12-30\): 10:30, 10:45$/);
    expect(out[1]).toMatch(/\(2026-12-31\): 09:00$/);
  });

  it.each(['2026-12-30T10:45', '2026-12-30 10:45', '2026-12-30T10:45:00', '2026-12-30T10:45:00Z', '2026-12-30T10:45:00.000Z', '2026-12-30T10:45:00-05:00', '2026-12-30T15:45:00+00:00', '2026-12-30T10:45-0500'])('«%s» es 10:45 en la empresa', (raw) => {
    expect(parseCompanyTime(raw, TZ)?.toISOString()).toBe('2026-12-30T15:45:00.000Z');
  });

  it.each(['10:45', '2026-02-30T10:00', '2026-13-01T10:00', '2026-12-30T25:00', '2026-12-30', 'mañana', '', null, 5, '2026-12-30T10:45:00-99:99'])('«%s» no se entiende', (raw) => expect(parseCompanyTime(raw, TZ)).toBeNull());
});

describe('el día que nombra el cliente: la fecha la pone el servidor', () => {
  const now = at('2026-12-30T02:50:00Z'); // martes 29, 21:50 en Guayaquil

  it.each([['hoy', '2026-12-29'], ['mañana', '2026-12-30'], ['pasado mañana', '2026-12-31'], ['jueves', '2026-12-31'], ['viernes', '2027-01-01'], ['lunes', '2027-01-04'], ['martes', '2026-12-29']] as const)('«%s» es %s', (word, day) => {
    expect(resolveDay(word, now, TZ)).toBe(day);
  });
  it('se dice con el nombre que le toca', () => expect(sayDay('2026-12-31')).toMatch(/jueves.*31 de diciembre \(2026-12-31\)/));
  it('un día de la semana vale para otra semana; «mañana» es un solo día', () => {
    expect(dayMatches('jueves', '2027-01-07', now, TZ)).toBe(true);
    expect(dayMatches('jueves', '2027-01-05', now, TZ)).toBe(false);
    expect(dayMatches('mañana', '2026-12-31', now, TZ)).toBe(false);
  });

  it.each([
    ['¿Qué horarios tienes el jueves por la mañana?', 'jueves'],
    ['Quiero una cita el jueves a las 11:15 de la mañana, ¿se puede?', 'jueves'],
    ['jueves 11 am', 'jueves'],
    ['El MIERCOLES a las 3', 'miércoles'],
    ['mañana en la mañana', 'mañana'],
    ['pasado mañana a las 9', 'pasado mañana'],
    ['Para hoy mismo', 'hoy'],
  ])('«%s» nombra %s', (text, word) => expect(mentionedDay(text)).toBe(word));
  it.each(['Hola', 'en la mañana', 'el jueves o el viernes', 'el jueves no puedo', 'el próximo jueves', 'el jueves 7', 'jueves 7 de enero', 'mueve mi cita del jueves', 'el jueves de la otra semana', 'el 31/12'])('«%s» no se da por seguro', (text) => expect(mentionedDay(text)).toBeNull());
});
