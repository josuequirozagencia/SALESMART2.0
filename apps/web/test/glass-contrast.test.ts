import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Menú de mensajes: el panel translúcido debe seguir siendo legible (4,5:1) en el PEOR caso —una foto blanca o negra detrás, sin contar el desenfoque— en las cuatro marcas, claro y oscuro.
const css = readFileSync(resolve(__dirname, '../src/index.css'), 'utf-8');

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const lum = (c: Rgb): number => {
  const [r, g, b] = c.map((x) => x / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb): number => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };

/** Los colores de un bloque del CSS (el selector, tal cual empieza la línea). */
function block(selector: string): Record<string, string> {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`no se encontró ${selector}`);
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)].map((x) => [x[1]!, x[2]!]));
}

const base = block(':root');
const dark = { ...base, ...block(':root[data-theme="dark"]') };
const themes: Array<[string, Record<string, string>]> = [
  ['índigo claro', base],
  ['índigo oscuro', dark],
  ['verde claro', { ...base, ...block(':root[data-brand="green"]') }],
  ['verde oscuro', { ...dark, ...block(':root[data-brand="green"][data-theme="dark"]') }],
  ['rojo claro', { ...base, ...block(':root[data-brand="red"]') }],
  ['rojo oscuro', { ...dark, ...block(':root[data-brand="red"][data-theme="dark"]') }],
  ['WhatsApp claro', { ...base, ...block(':root[data-brand="whatsapp"]') }],
  ['WhatsApp oscuro', { ...dark, ...block(':root[data-brand="whatsapp"][data-theme="dark"]') }],
];
const opacity = Number(/--glass-bg: color-mix\(in srgb, var\(--surface\) (\d+)%, transparent\)/.exec(css)![1]) / 100;

describe.each(themes)('panel translúcido · %s', (_name, v) => {
  it.each([['blanca', [255, 255, 255] as Rgb], ['negra', [0, 0, 0] as Rgb]])('el texto se lee con una imagen %s detrás', (_n, behind) => {
    const surface = rgb(v['surface']!);
    const panel = surface.map((x, i) => x * opacity + behind[i]! * (1 - opacity)) as Rgb;
    expect(ratio(rgb(v['fg']!), panel)).toBeGreaterThanOrEqual(4.5);
  });
});

it('sin desenfoque o con «reducir transparencia», el panel es opaco', () => {
  expect(css).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{ \.glass \{ background: var\(--surface\); \} \}/);
  expect(css).toMatch(/@media \(prefers-reduced-transparency: reduce\) \{ \.glass \{ background: var\(--surface\);/);
});
