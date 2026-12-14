import { useLayoutEffect, useRef, useState } from 'react';
import { TagBadge } from '../../ui/TagBadge';
import type { ContactTag } from '../../lib/types';

/**
 * Mide el ancho que ocuparía una etiqueta sin renderizarla: usa `canvas.measureText` con la tipografía real del `TagBadge` (11 px, peso 600). El padding de la
 * insignia (6 px a cada lado + borde redondeado invisible) se suma como una constante. Los márgenes entre etiquetas los maneja el consumidor (`gap-1` = 4 px).
 *
 * Es una aproximación: el ancho real depende de la fuente del sistema. Como el algoritmo reserva 36 px para el «+N» y además recorta a enteros, los errores de
 * sub-píxel no cambian el conteo visible. Si la fuente no se puede resolver (SSR, `OffscreenCanvas` no disponible), devuelve una estimación por carácter (6,5 px),
 * también lo bastante buena para elegir cuántas caben.
 */
function measureTagWidth(ctx: CanvasRenderingContext2D | null, name: string): number {
  const padding = 12; // 2 × 6 px (px-1.5 en Tailwind = 6 px a cada lado)
  if (!ctx) return Math.round(name.length * 6.5) + padding;
  const w = ctx.measureText(name).width;
  return Math.ceil(w) + padding;
}

/** Contexto 2D compartido: una sola instancia reutilizada por todas las instancias de `TagRow`. */
let shared: CanvasRenderingContext2D | null = null;
function getCtx(): CanvasRenderingContext2D | null {
  if (shared) return shared;
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  // Tipografía del TagBadge: 11 px, peso 600, misma pila de fuentes del sistema.
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif';
  shared = ctx;
  return shared;
}

/**
 * Fila de etiquetas responsiva (ADR-88, fase 2): muestra TODAS las que caben realmente y resume el resto en «+N» con la lista completa en el `title`. Mide el ancho
 * de cada etiqueta con `canvas.measureText` (sin duplicar DOM, lo que rompía los E2E) y reacciona a cambios de ancho del contenedor con `ResizeObserver`. El fallback
 * estático (`max`) vale cuando no hay layout (SSR o jsdom sin width simulado), así las pruebas existentes siguen pasando.
 *
 * El `+N` vive dentro de la fila pero es un `<span role="img">` con su `aria-label` completo: no anida otro control dentro del `<Link>` del padre.
 */
export function TagRow({ tags, max = 2 }: { tags: readonly ContactTag[]; max?: number }) {
  const outer = useRef<HTMLSpanElement>(null);
  const n = tags.length;
  const [visible, setVisible] = useState(Math.min(n, max));

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const el = outer.current;
    if (!el) return;
    const ctx = getCtx();
    const widths = tags.map((t) => measureTagWidth(ctx, t.name));
    const run = (): void => {
      const w = el.clientWidth;
      if (!w) return; // Sin layout: nos quedamos con el fallback
      let used = 0;
      let count = 0;
      for (let i = 0; i < widths.length; i++) {
        const need = widths[i]! + (i > 0 ? 4 : 0);
        const reserve = i < widths.length - 1 ? 36 : 0;
        if (used + need + reserve > w) break;
        used += need;
        count = i + 1;
      }
      setVisible(count);
    };
    const ro = new ResizeObserver(run);
    ro.observe(el);
    run();
    return () => ro.disconnect();
  }, [tags]);

  if (n === 0) return null;
  const shown = tags.slice(0, visible);
  const hidden = tags.slice(visible);
  return (
    <span ref={outer} className="flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap">
      {shown.map((t) => <TagBadge key={t.id} name={t.name} color={t.color} />)}
      {hidden.length > 0 ? (
        <span
          role="img"
          aria-label={`${hidden.length} etiquetas más: ${hidden.map((t) => t.name).join(', ')}`}
          title={hidden.map((t) => t.name).join(', ')}
          className="shrink-0 rounded bg-surface2 px-1.5 py-0.5 text-[11px] font-semibold text-muted"
        >
          +{hidden.length}
        </span>
      ) : null}
    </span>
  );
}
