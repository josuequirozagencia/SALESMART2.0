// Filtros por fecha de Contactos (Creado / Actualizado): atajos y rangos en la zona horaria de la EMPRESA. Funciones PURAS: sin base de datos.
import { describe, expect, it } from 'vitest';
import { dateFilterIssues, hasDateFilter, parseDay, resolveDateFilter } from '../../src/modules/contacts/contact-dates';
import { contactFiltersSchema, mergeFilters } from '../../src/modules/contacts/contact-filters';

const GYE = 'America/Guayaquil'; // UTC−5 todo el año
const NY = 'America/New_York'; // cambio de hora: 8-mar-2026 (se adelanta) y 1-nov-2026 (se atrasa)
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const range = (r: { from: Date | null; to: Date | null }) => [iso(r.from), iso(r.to)];

describe('resolveDateFilter · atajos', () => {
  // 9-dic-2026 03:00 UTC = 8-dic 22:00 en Guayaquil: para la empresa todavía es el 8
  const now = new Date('2026-12-09T03:00:00.000Z');

  it('hoy y ayer usan el día de la EMPRESA, no el de UTC', () => {
    expect(range(resolveDateFilter({ preset: 'today' }, GYE, now))).toEqual(['2026-12-08T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
    expect(range(resolveDateFilter({ preset: 'yesterday' }, GYE, now))).toEqual(['2026-12-07T05:00:00.000Z', '2026-12-08T05:00:00.000Z']);
  });

  it('a la medianoche de la empresa cambia el día (un instante antes sigue siendo ayer)', () => {
    const before = resolveDateFilter({ preset: 'today' }, GYE, new Date('2026-12-09T04:59:59.999Z'));
    const after = resolveDateFilter({ preset: 'today' }, GYE, new Date('2026-12-09T05:00:00.000Z'));
    expect(iso(before.from)).toBe('2026-12-08T05:00:00.000Z');
    expect(iso(after.from)).toBe('2026-12-09T05:00:00.000Z');
  });

  it('últimos 7 días = hoy y los 6 anteriores; últimos 30 = hoy y los 29 anteriores', () => {
    expect(range(resolveDateFilter({ preset: 'last_7d' }, GYE, now))).toEqual(['2026-12-02T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
    expect(range(resolveDateFilter({ preset: 'last_30d' }, GYE, now))).toEqual(['2026-11-09T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
  });

  it('este mes va del día 1 a hoy; el mes pasado es el mes calendario anterior COMPLETO', () => {
    expect(range(resolveDateFilter({ preset: 'this_month' }, GYE, now))).toEqual(['2026-12-01T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
    expect(range(resolveDateFilter({ preset: 'last_month' }, GYE, now))).toEqual(['2026-11-01T05:00:00.000Z', '2026-12-01T05:00:00.000Z']);
  });

  it('fin e inicio de mes: el 1 de marzo el mes pasado es febrero (28 días en 2026, 29 en 2028); el 31 de enero, diciembre', () => {
    const mar2026 = resolveDateFilter({ preset: 'last_month' }, GYE, new Date('2026-03-01T15:00:00.000Z'));
    expect(range(mar2026)).toEqual(['2026-02-01T05:00:00.000Z', '2026-03-01T05:00:00.000Z']);
    const mar2028 = resolveDateFilter({ preset: 'last_month' }, GYE, new Date('2028-03-01T15:00:00.000Z'));
    expect(range(mar2028)).toEqual(['2028-02-01T05:00:00.000Z', '2028-03-01T05:00:00.000Z']);
    expect((mar2028.to!.getTime() - mar2028.from!.getTime()) / 86_400_000).toBe(29);
    const jan31 = resolveDateFilter({ preset: 'last_month' }, GYE, new Date('2027-01-31T15:00:00.000Z'));
    expect(range(jan31)).toEqual(['2026-12-01T05:00:00.000Z', '2027-01-01T05:00:00.000Z']);
  });

  it('cambio de hora: el día que se adelanta el reloj dura 23 h y el que se atrasa 25 h; sin huecos ni solapes', () => {
    const spring = resolveDateFilter({ preset: 'today' }, NY, new Date('2026-03-08T17:00:00.000Z'));
    expect(range(spring)).toEqual(['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
    expect((spring.to!.getTime() - spring.from!.getTime()) / 3_600_000).toBe(23);
    const fall = resolveDateFilter({ preset: 'today' }, NY, new Date('2026-11-01T17:00:00.000Z'));
    expect(range(fall)).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
    expect((fall.to!.getTime() - fall.from!.getTime()) / 3_600_000).toBe(25);
    // el «ayer» de un día se pega exactamente al «hoy» del día anterior
    const y = resolveDateFilter({ preset: 'yesterday' }, NY, new Date('2026-03-09T17:00:00.000Z'));
    expect(iso(y.to)).toBe('2026-03-09T04:00:00.000Z');
    expect(iso(y.from)).toBe('2026-03-08T05:00:00.000Z');
  });

  it('últimos 7 días atravesando el cambio de hora sigue empezando a la medianoche local', () => {
    const r = resolveDateFilter({ preset: 'last_7d' }, NY, new Date('2026-03-10T17:00:00.000Z'));
    expect(iso(r.from)).toBe('2026-03-04T05:00:00.000Z'); // 4-mar 00:00 EST
    expect(iso(r.to)).toBe('2026-03-11T04:00:00.000Z'); // 11-mar 00:00 EDT
  });
});

describe('resolveDateFilter · rango', () => {
  const now = new Date('2026-12-09T15:00:00.000Z');

  it('desde y hasta son días de la empresa e INCLUSIVOS: «hasta» incluye todo ese día', () => {
    expect(range(resolveDateFilter({ from: '2026-12-01', to: '2026-12-08' }, GYE, now))).toEqual(['2026-12-01T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
  });

  it('un solo extremo deja el otro abierto', () => {
    expect(range(resolveDateFilter({ from: '2026-12-01' }, GYE, now))).toEqual(['2026-12-01T05:00:00.000Z', null]);
    expect(range(resolveDateFilter({ to: '2026-12-01' }, GYE, now))).toEqual([null, '2026-12-02T05:00:00.000Z']);
  });

  it('un mismo día como desde y hasta es ese día completo', () => {
    expect(range(resolveDateFilter({ from: '2026-12-08', to: '2026-12-08' }, GYE, now))).toEqual(['2026-12-08T05:00:00.000Z', '2026-12-09T05:00:00.000Z']);
  });

  it('el 31 de diciembre llega hasta el 1 de enero local', () => {
    expect(iso(resolveDateFilter({ to: '2026-12-31' }, GYE, now).to)).toBe('2027-01-01T05:00:00.000Z');
  });

  it('sin filtro no hay límites', () => {
    expect(range(resolveDateFilter(undefined, GYE, now))).toEqual([null, null]);
    expect(range(resolveDateFilter({}, GYE, now))).toEqual([null, null]);
    expect(hasDateFilter({})).toBe(false);
    expect(hasDateFilter({ preset: 'today' })).toBe(true);
    expect(hasDateFilter({ to: '2026-12-01' })).toBe(true);
  });
});

describe('validación', () => {
  it('días reales: rechaza el 30 de febrero, el mes 13 y años fuera de 2000–2100', () => {
    expect(parseDay('2026-12-09')).toEqual({ y: 2026, m: 12, d: 9 });
    expect(parseDay('2028-02-29')).toEqual({ y: 2028, m: 2, d: 29 });
    expect(parseDay('2026-02-29')).toBeNull();
    expect(parseDay('2026-02-30')).toBeNull();
    expect(parseDay('2026-13-01')).toBeNull();
    expect(parseDay('1999-12-31')).toBeNull();
    expect(parseDay('2101-01-01')).toBeNull();
    expect(parseDay('2026-1-1')).toBeNull();
  });

  it('atajo y rango a la vez es un error; desde posterior a hasta también', () => {
    expect(dateFilterIssues('created', { preset: 'today', from: '2026-12-01' })[0]?.path).toBe('created_preset');
    expect(dateFilterIssues('created', { from: '2026-12-09', to: '2026-12-01' })[0]).toMatchObject({ path: 'created_to', code: 'invalid_range' });
    expect(dateFilterIssues('updated', { from: '2026-02-30' })[0]).toMatchObject({ path: 'updated_from', code: 'invalid_date' });
    expect(dateFilterIssues('updated', { from: '2026-12-01', to: '2026-12-01' })).toEqual([]);
    expect(dateFilterIssues('updated', {})).toEqual([]);
  });

  it('el esquema de filtros (listas guardadas, campañas) aplica las mismas reglas con un mensaje claro', () => {
    expect(contactFiltersSchema.safeParse({ created_preset: 'today' }).success).toBe(true);
    expect(contactFiltersSchema.safeParse({ updated_from: '2026-12-01', updated_to: '2026-12-09' }).success).toBe(true);
    const bad = contactFiltersSchema.safeParse({ created_from: '2026-12-09', created_to: '2026-12-01' });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.issues[0]?.message).toContain('anterior');
    expect(contactFiltersSchema.safeParse({ created_preset: 'next_week' }).success).toBe(false);
    expect(contactFiltersSchema.safeParse({ created_preset: 'today', created_from: '2026-12-01' }).success).toBe(false);
  });
});

describe('mergeFilters con fechas', () => {
  it('el filtro de fecha de la petición reemplaza el guardado COMPLETO (un atajo no se mezcla con un rango)', () => {
    const saved = { created_from: '2026-11-01', created_to: '2026-11-30', updated_preset: 'last_7d' as const };
    const merged = mergeFilters(saved, { created_preset: 'today' });
    expect(merged.created_preset).toBe('today');
    expect(merged.created_from).toBeUndefined();
    expect(merged.created_to).toBeUndefined();
    expect(merged.updated_preset).toBe('last_7d'); // lo que la petición no toca se conserva
  });

  it('sin filtro de fecha en la petición se conserva el de la lista', () => {
    const merged = mergeFilters({ created_preset: 'last_30d' }, { q: 'ana' });
    expect(merged.created_preset).toBe('last_30d');
    expect(merged.q).toBe('ana');
  });
});
