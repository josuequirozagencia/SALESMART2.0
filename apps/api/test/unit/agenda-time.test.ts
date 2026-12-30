import { describe, expect, it } from 'vitest';
import { nextDays, parseCompanyTime, sayWhen, slotsByDay } from '../../src/modules/ai/tools/agenda-time';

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
