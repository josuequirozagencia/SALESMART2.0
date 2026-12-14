import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TagRow } from '../src/features/inbox/TagRow';

/**
 * `ResizeObserver` falso que guarda las callbacks para dispararlas a mano y un `CanvasRenderingContext2D` falso con `measureText` controlable: así podemos simular
 * un ancho de contenedor variable y anchos de etiqueta fijos sin depender del layout real (jsdom no tiene).
 */
describe('TagRow · responsivo con medición y ResizeObserver (ADR-88, fase 2)', () => {
  let observers: Array<() => void> = [];
  class FakeResizeObserver {
    private readonly cb: () => void;
    constructor(cb: () => void) { this.cb = cb; observers.push(cb); }
    observe(): void {}
    disconnect(): void { observers = observers.filter((c) => c !== this.cb); }
  }
  // `measureText` devuelve un ancho determinista por longitud de carácter para que los tests sean estables.
  const widthOf = (text: string): number => text.length * 8;
  const fakeCtx = { measureText: (t: string) => ({ width: widthOf(t) }), font: '' } as unknown as CanvasRenderingContext2D;

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeCtx);
  });

  const trigger = (): void => { act(() => { for (const cb of observers) cb(); }); };
  const stubOuterWidth = (w: number): void => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return w; } });
  };
  const tag = (id: string, name: string) => ({ id, name, color: '#6a44f2', system_key: null, is_system: false });

  it('con mucho ancho muestra todas las etiquetas sin «+N» (fase 2 aprovecha el espacio)', () => {
    stubOuterWidth(1000);
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.getByText('Moroso')).toBeInTheDocument();
    expect(screen.getByText('Caliente')).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).toBeNull();
  });

  it('con poco ancho recorta y muestra «+N» con el resto en el nombre accesible', () => {
    // 'Lead' = 32+12 = 44, 'VIP' = 24+12 = 36 → 44 + 4 + 36 + 36 (reserva «+N») = 120 ≤ 120 px; añadir 'Moroso' (48+12+4 = 64) ⇒ 184 > 120, corta.
    stubOuterWidth(120);
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.queryByText('Moroso')).toBeNull();
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /2 etiquetas más: Moroso, Caliente/ })).toBeInTheDocument();
  });

  it('un segundo disparo del observador reajusta: al ensanchar aparecen más; al estrechar vuelven al resumen', () => {
    const outerWidth = { v: 120 };
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return outerWidth.v; } });
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('+2')).toBeInTheDocument();
    outerWidth.v = 1000;
    trigger();
    expect(screen.queryByText(/^\+/)).toBeNull();
    expect(screen.getByText('Moroso')).toBeInTheDocument();
    outerWidth.v = 80;
    trigger();
    expect(screen.getByText(/^\+/)).toBeInTheDocument();
  });

  it('sin `ResizeObserver` (jsdom puro) se queda con el fallback estático', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso')]} max={2} />);
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.queryByText('Moroso')).toBeNull();
    expect(screen.getByText('+1')).toBeInTheDocument();
  });
});
