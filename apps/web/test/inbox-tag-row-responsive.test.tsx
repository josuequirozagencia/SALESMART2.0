import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TagRow } from '../src/features/inbox/TagRow';

/** Un `ResizeObserver` falso: guarda las callbacks para dispararlas a mano cuando cambia el ancho simulado. */
describe('TagRow · responsivo con ResizeObserver (ADR-88, fase 2)', () => {
  let observers: Array<() => void> = [];
  class FakeResizeObserver {
    private readonly cb: () => void;
    constructor(cb: () => void) { this.cb = cb; observers.push(cb); }
    observe(): void {}
    disconnect(): void { observers = observers.filter((c) => c !== this.cb); }
  }

  const stubWidths = (visibleWidth: number, badgeWidth: number): void => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.getAttribute('data-tag-measurer') ? 0 : visibleWidth; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return badgeWidth; } });
  };

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });

  const trigger = (): void => { act(() => { for (const cb of observers) cb(); }); };
  const tag = (id: string, name: string) => ({ id, name, color: '#6a44f2', system_key: null, is_system: false });

  it('con mucho ancho muestra todas las etiquetas sin «+N» (fase 2 aprovecha el espacio)', () => {
    stubWidths(1000, 60);
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.getByText('Moroso')).toBeInTheDocument();
    expect(screen.getByText('Caliente')).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).toBeNull();
  });

  it('con poco ancho recorta y muestra «+N» con el resto en el nombre accesible', () => {
    // 60 px por etiqueta + 4 px de gap + 36 px de reserva para «+N» ⇒ caben ~2 etiquetas en 180 px
    stubWidths(180, 60);
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('VIP')).toBeInTheDocument();
    expect(screen.queryByText('Moroso')).toBeNull();
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /2 etiquetas más: Moroso, Caliente/ })).toBeInTheDocument();
  });

  it('un segundo disparo del observador reajusta: al ensanchar aparecen más; al estrechar vuelven al resumen', () => {
    const outerWidth = { v: 180 };
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.getAttribute('data-tag-measurer') ? 0 : outerWidth.v; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return 60; } });
    render(<TagRow tags={[tag('a', 'Lead'), tag('b', 'VIP'), tag('c', 'Moroso'), tag('d', 'Caliente')]} max={2} />);
    trigger();
    expect(screen.getByText('+2')).toBeInTheDocument();
    outerWidth.v = 1000;
    trigger();
    expect(screen.queryByText(/^\+/)).toBeNull();
    expect(screen.getByText('Moroso')).toBeInTheDocument();
    outerWidth.v = 120;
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
