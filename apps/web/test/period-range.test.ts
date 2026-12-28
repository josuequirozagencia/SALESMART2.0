// El periodo de Analítica: días de la zona de la empresa convertidos a instantes [desde, hasta).
import { describe, expect, it } from 'vitest';
import { periodRange } from '../src/features/analytics/periodRange';

const GYE = 'America/Guayaquil';
const now = Date.parse('2026-12-28T15:00:00Z');
const range = (preset: string, from = '', to = '') => periodRange({ preset: preset as '', from, to }, GYE, now);

describe('periodRange', () => {
  it('atajos: el último día entra completo y los días son los de la empresa', () => {
    expect(range('today')).toEqual({ from: '2026-12-28T05:00:00.000Z', to: '2026-12-29T05:00:00.000Z', cut: false });
    expect(range('last_7d').from).toBe('2026-12-22T05:00:00.000Z');
    expect(range('last_30d').from).toBe('2026-11-29T05:00:00.000Z');
    expect(range('last_90d').from).toBe('2026-09-30T05:00:00.000Z');
    expect(range('last_month')).toMatchObject({ from: '2026-11-01T05:00:00.000Z', to: '2026-12-01T05:00:00.000Z' });
    expect(range('')).toEqual(range('last_30d'));
  });

  it('rango libre; un extremo abierto se completa y más de un año se recorta y avisa', () => {
    expect(range('', '2026-03-01', '2026-03-31')).toEqual({ from: '2026-03-01T05:00:00.000Z', to: '2026-04-01T05:00:00.000Z', cut: false });
    expect(range('', '2026-12-01')).toMatchObject({ from: '2026-12-01T05:00:00.000Z', to: '2026-12-29T05:00:00.000Z' });
    expect(range('', '', '2026-03-31')).toMatchObject({ to: '2026-04-01T05:00:00.000Z', cut: false });
    const long = range('', '2024-01-01', '2026-03-31');
    expect(long.cut).toBe(true);
    expect((Date.parse(long.to) - Date.parse(long.from)) / 86_400_000).toBe(366);
  });
});
