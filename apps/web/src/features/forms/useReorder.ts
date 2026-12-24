import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

/**
 * Reordenar una lista vertical arrastrando un asa (ADR-98), con ratón, lápiz o dedo (Pointer Events, como `ResizeHandle`; el arrastre nativo de HTML no funciona al tocar) y con el teclado
 * (flechas sobre el asa). Mientras se arrastra, el elemento cambia de sitio en cuanto el puntero cruza la mitad de su vecino. Los oyentes van en la ventana porque al cambiar de sitio
 * el asa se vuelve a insertar en el documento y perdería la captura del puntero.
 */
export function useReorder(onMove: (from: number, to: number) => void) {
  const listRef = useRef<HTMLOListElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const at = useRef<{ index: number; pointer: number } | null>(null);
  const move = useRef(onMove);
  useEffect(() => { move.current = onMove; });

  useEffect(() => {
    if (dragging === null) return;
    const step = (e: PointerEvent): void => {
      const d = at.current;
      if (!d || e.pointerId !== d.pointer) return;
      const rows = [...(listRef.current?.children ?? [])];
      const middle = (i: number): number | null => { const r = rows[i]?.getBoundingClientRect(); return r ? r.top + r.height / 2 : null; };
      const up = middle(d.index - 1);
      const down = middle(d.index + 1);
      const to = up !== null && e.clientY < up ? d.index - 1 : down !== null && e.clientY > down ? d.index + 1 : d.index;
      if (to === d.index) return;
      move.current(d.index, to);
      d.index = to;
      setDragging(to);
    };
    const end = (e: PointerEvent): void => {
      if (at.current?.pointer !== e.pointerId) return;
      at.current = null;
      setDragging(null);
    };
    window.addEventListener('pointermove', step);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    return () => {
      window.removeEventListener('pointermove', step);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
  }, [dragging]);

  /** Lo que lleva el asa de la fila `index` (de `count`). `touch-action: none`: arrastrar el asa no desplaza la página. */
  const handle = useCallback((index: number, count: number) => ({
    style: { touchAction: 'none' as const },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>): void => {
      if (e.button !== 0) return;
      at.current = { index, pointer: e.pointerId };
      setDragging(index);
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>): void => {
      const to = e.key === 'ArrowUp' ? index - 1 : e.key === 'ArrowDown' ? index + 1 : null;
      if (to === null) return;
      e.preventDefault();
      if (to < 0 || to >= count) return;
      const el = e.currentTarget;
      move.current(index, to);
      // Al cambiar de sitio el navegador puede soltar el foco: se devuelve para seguir con las flechas
      requestAnimationFrame(() => el.focus());
    },
  }), []);
  return { listRef, dragging, handle };
}
