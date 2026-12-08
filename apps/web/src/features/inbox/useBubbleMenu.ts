import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { useBreakpoint } from '../../ui/breakpoints';
import type { MenuAnchor } from './MessageMenu';
import { useLongPress } from './useLongPress';

const COARSE = '(pointer: coarse)';
/** Controles dentro de una burbuja sobre los que mantener pulsado es suyo (reproductor, barra de avance). */
const OWN_GESTURE = 'video, audio, input, select, textarea, [role="slider"]';

/** ¿Se usa con el dedo? Pantalla de teléfono o puntero grueso (tableta). */
export function useTouchInput(): boolean {
  const mobile = useBreakpoint() === 'mobile';
  const [coarse, setCoarse] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(COARSE).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const q = window.matchMedia(COARSE);
    const update = (): void => setCoarse(q.matches);
    q.addEventListener('change', update);
    return () => q.removeEventListener('change', update);
  }, []);
  return mobile || coarse;
}

/**
 * Cómo se abre el menú de una burbuja: clic derecho (si no hay texto seleccionado en ella, que conserva el menú del navegador), la flechita, la tecla de menú o Mayús+F10 y, con el dedo,
 * mantener pulsado. Mantener pulsado cancela el arrastre para responder y se traga el toque que sigue (no abre la imagen ni salta a la cita).
 */
export function useBubbleMenu({ onOpen, cancelSwipe }: { onOpen: ((anchor: MenuAnchor, touch: boolean) => void) | undefined; cancelSwipe?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const touch = useTouchInput();
  const enabled = onOpen !== undefined;
  const open = (extra: Omit<MenuAnchor, 'bubble'> = {}, byTouch = touch): void => {
    if (!ref.current) return;
    onOpen?.({ bubble: ref.current, ...extra }, byTouch);
  };
  const press = useLongPress({ enabled: enabled && touch, touchOnly: true, onLongPress: () => { cancelSwipe?.(); open({}, true); } });

  const handlers = enabled
    ? {
        onPointerDown: (e: PointerEvent<HTMLElement>): void => { if (!(e.target as Element).closest(OWN_GESTURE)) press.handlers.onPointerDown(e); },
        onPointerMove: press.handlers.onPointerMove,
        onPointerUp: press.handlers.onPointerUp,
        onPointerCancel: press.handlers.onPointerCancel,
        onPointerLeave: press.handlers.onPointerLeave,
        onClickCapture: (e: MouseEvent<HTMLElement>): void => { if (press.consumeClick()) { e.preventDefault(); e.stopPropagation(); } },
        onContextMenu: (e: MouseEvent<HTMLElement>): void => {
          if (touch) {
            // Android dispara este aviso al mantener pulsado: sale nuestro menú, no el del sistema
            e.preventDefault();
            press.handlers.onPointerCancel();
            cancelSwipe?.();
            open({}, true);
            return;
          }
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.anchorNode && ref.current?.contains(selection.anchorNode)) return;
          e.preventDefault();
          open({ point: { x: e.clientX, y: e.clientY } }, false);
        },
      }
    : {};
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    if (!enabled || !(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
    e.preventDefault();
    open({}, false);
  };
  return { ref, touch, style: enabled && touch ? press.style : {}, handlers, onKeyDown, openFrom: (trigger: HTMLElement) => open({ trigger }) };
}
