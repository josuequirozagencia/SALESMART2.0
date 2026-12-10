import { describe, expect, it } from 'vitest';
import { NO_DATE, dateFromParams, dateIssue, dateParams, describeDate, isActiveDate, isValidDay, showDay } from '../src/features/contacts/contactDates';
import { filtersFromParams, filtersToParams } from '../src/features/contacts/contactUrl';
import { NO_CONTACT_FILTERS, contactsQuery, hasFilters } from '../src/features/contacts/useContacts';

describe('filtros de fecha · validación', () => {
  it('solo acepta días reales entre 2000 y 2100', () => {
    expect(isValidDay('2026-12-09')).toBe(true);
    expect(isValidDay('2024-02-29')).toBe(true);
    expect(isValidDay('2026-02-29')).toBe(false);
    expect(isValidDay('2026-13-01')).toBe(false);
    expect(isValidDay('1999-12-31')).toBe(false);
    expect(isValidDay('2101-01-01')).toBe(false);
    expect(isValidDay('09/12/2026')).toBe(false);
    expect(isValidDay('')).toBe(false);
  });

  it('un rango con «Hasta» antes de «Desde» o una fecha fuera de límites tiene aviso; los extremos opcionales no', () => {
    expect(dateIssue({ from: '2026-12-01', to: '2026-12-09' })).toBeNull();
    expect(dateIssue({ from: '2026-12-09', to: '2026-12-09' })).toBeNull();
    expect(dateIssue({ from: '', to: '2026-12-09' })).toBeNull();
    expect(dateIssue({ from: '2026-12-01', to: '' })).toBeNull();
    expect(dateIssue({ from: '', to: '' })).toBeNull();
    expect(dateIssue({ from: '2026-12-09', to: '2026-12-01' })).toMatch(/no puede ser anterior/);
    expect(dateIssue({ from: '1900-01-01', to: '' })).toMatch(/Desde/);
    expect(dateIssue({ from: '', to: '3000-01-01' })).toMatch(/Hasta/);
  });

  it('se describe en palabras y se muestra el día como dd/mm/aaaa', () => {
    expect(showDay('2026-12-09')).toBe('09/12/2026');
    expect(describeDate({ preset: 'last_7d', from: '', to: '' })).toBe('Últimos 7 días');
    expect(describeDate({ preset: '', from: '2026-12-01', to: '2026-12-09' })).toBe('01/12/2026 – 09/12/2026');
    expect(describeDate({ preset: '', from: '2026-12-09', to: '2026-12-09' })).toBe('09/12/2026');
    expect(describeDate({ preset: '', from: '2026-12-01', to: '' })).toBe('Desde 01/12/2026');
    expect(describeDate({ preset: '', from: '', to: '2026-12-09' })).toBe('Hasta 09/12/2026');
    expect(describeDate(NO_DATE)).toBe('');
  });
});

describe('filtros de fecha · parámetros', () => {
  it('un atajo viaja solo; un rango, con los extremos que tenga; sin filtro, nada', () => {
    expect(dateParams('created', { preset: 'today', from: '', to: '' })).toEqual([['created_preset', 'today']]);
    expect(dateParams('updated', { preset: '', from: '2026-12-01', to: '' })).toEqual([['updated_from', '2026-12-01']]);
    expect(dateParams('updated', { preset: '', from: '2026-12-01', to: '2026-12-09' })).toEqual([['updated_from', '2026-12-01'], ['updated_to', '2026-12-09']]);
    expect(dateParams('created', NO_DATE)).toEqual([]);
  });

  it('al leer parámetros se descarta lo que no sirve en lugar de romper (atajo desconocido, fecha mala, rango al revés)', () => {
    const from = (o: Record<string, string>) => dateFromParams((k) => o[k], 'created');
    expect(from({ created_preset: 'last_30d' })).toEqual({ preset: 'last_30d', from: '', to: '' });
    expect(from({ created_preset: 'siempre' })).toEqual(NO_DATE);
    expect(from({ created_from: '2026-12-01', created_to: '2026-12-09' })).toEqual({ preset: '', from: '2026-12-01', to: '2026-12-09' });
    expect(from({ created_from: 'ayer' })).toEqual(NO_DATE);
    expect(from({ created_from: '2026-12-09', created_to: '2026-12-01' })).toEqual(NO_DATE);
    expect(from({ created_preset: 'today', created_from: '2026-12-01' })).toEqual({ preset: 'today', from: '', to: '' });
  });

  it('la consulta al servidor lleva las fechas y «hay filtros» las cuenta', () => {
    expect(hasFilters(NO_CONTACT_FILTERS)).toBe(false);
    const f = { ...NO_CONTACT_FILTERS, created: { preset: 'this_month' as const, from: '', to: '' }, updated: { preset: '' as const, from: '2026-12-01', to: '2026-12-09' } };
    expect(hasFilters(f)).toBe(true);
    const q = new URLSearchParams(contactsQuery(f));
    expect(q.get('created_preset')).toBe('this_month');
    expect(q.get('created_from')).toBeNull();
    expect(q.get('updated_from')).toBe('2026-12-01');
    expect(q.get('updated_to')).toBe('2026-12-09');
    expect(new URLSearchParams(contactsQuery(NO_CONTACT_FILTERS)).has('created_preset')).toBe(false);
  });

  it('ordenar por «Actualizado» viaja como updated_at', () => {
    const q = new URLSearchParams(contactsQuery({ ...NO_CONTACT_FILTERS, sort: 'updated' }));
    expect([q.get('sort'), q.get('order')]).toEqual(['updated_at', 'desc']);
    const o = new URLSearchParams(contactsQuery({ ...NO_CONTACT_FILTERS, sort: 'updated_oldest' }));
    expect([o.get('sort'), o.get('order')]).toEqual(['updated_at', 'asc']);
  });
});

describe('filtros en la dirección de la página', () => {
  it('ida y vuelta: lo que se escribe en la dirección se lee igual', () => {
    const f = {
      ...NO_CONTACT_FILTERS,
      q: 'ana',
      owner: 'me',
      consent: 'granted' as const,
      company: 'co1',
      tags: ['t1', 't2'],
      cf: ['plan:eq:pro'],
      created: { preset: 'last_7d' as const, from: '', to: '' },
      updated: { preset: '' as const, from: '2026-12-01', to: '2026-12-09' },
      sort: 'updated' as const,
    };
    expect(filtersFromParams(filtersToParams(f))).toEqual(f);
  });

  it('sin filtros y con el orden por omisión la dirección queda limpia, y los parámetros ajenos se conservan', () => {
    expect(filtersToParams(NO_CONTACT_FILTERS).toString()).toBe('');
    const base = new URLSearchParams('otro=1&q=viejo&created_preset=today');
    const p = filtersToParams({ ...NO_CONTACT_FILTERS, q: 'nuevo' }, base);
    expect(p.get('otro')).toBe('1');
    expect(p.get('q')).toBe('nuevo');
    expect(p.has('created_preset')).toBe(false);
  });

  it('valores que no se entienden en la dirección se ignoran', () => {
    const f = filtersFromParams(new URLSearchParams('consent=raro&sort=inventado&created_preset=nunca&updated_from=mañana'));
    expect(f).toEqual(NO_CONTACT_FILTERS);
    expect(isActiveDate(f.created)).toBe(false);
  });
});
