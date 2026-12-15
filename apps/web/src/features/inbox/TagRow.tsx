import { useLayoutEffect, useRef, useState } from 'react';
import { TagBadge } from '../../ui/TagBadge';
import type { ContactTag } from '../../lib/types';

/** Ancho de una etiqueta sin dibujarla: `canvas.measureText` con su tipografía (11 px, peso 600) más su relleno (6 px por lado). Sin canvas, una estimación por carácter. */
function measureTagWidth(ctx: CanvasRenderingContext2D | null, name: string): number {
  const padding = 12;
  if (!ctx) return Math.round(name.length * 6.5) + padding;
  return Math.ceil(ctx.measureText(name).width) + padding;
}

const GAP = 6; // `gap-1.5`
const MORE = 32; // lo que ocupa «+N»

/**
 * Fila de etiquetas responsiva (ADR-88, fase 2): muestra TODAS las que caben realmente y resume el resto en «+N» con la lista completa en el `title`. Mide el ancho
 * de cada etiqueta con `canvas.measureText` (sin duplicar DOM, lo que rompía los E2E) y reacciona a cambios de ancho del contenedor con `ResizeObserver`. El fallback
 * estático (`max`) vale cuando no hay layout (SSR o jsdom sin width simulado), así las pruebas existentes siguen pasando.
 *
 * El `+N` vive dentro de la fila pero es un `<span role="img">` con su `aria-label` completo: no anida otro control dentro del `<Link>` del padre.
 */
export function TagRow({ tags, max = 2, className = 'flex-[1_1_0%]' }: { tags: readonly ContactTag[]; max?: number; className?: string }) {
  const outer = useRef<HTMLSpanElement>(null);
  const n = tags.length;
  const [visible, setVisible] = useState(Math.min(n, max));

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const el = outer.current;
    if (!el) return;
    const ctx = document.createElement('canvas').getContext('2d');
    const run = (): void => {
      // `clientWidth` es el espacio LIBRE de la fila (el contenedor crece con `flex-1`), no el de las etiquetas que ya se ven
      const w = el.clientWidth;
      if (!w) return; // Sin layout: nos quedamos con el fallback
      if (ctx) ctx.font = `600 11px ${getComputedStyle(el).fontFamily || 'sans-serif'}`;
      let used = 0;
      let count = 0;
      for (let i = 0; i < tags.length; i++) {
        const need = measureTagWidth(ctx, tags[i]!.name) + (i > 0 ? GAP : 0);
        const reserve = i < tags.length - 1 ? GAP + MORE : 0;
        if (used + need + reserve > w) break;
        used += need;
        count = i + 1;
      }
      setVisible(count);
    };
    // La tipografía web puede llegar después de la primera medición
    void document.fonts?.ready.then(run);
    const ro = new ResizeObserver(run);
    ro.observe(el);
    run();
    return () => ro.disconnect();
  }, [tags]);

  if (n === 0) return null;
  const shown = tags.slice(0, visible);
  const hidden = tags.slice(visible);
  return (
    <span ref={outer} className={`flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap ${className}`}>
      {shown.map((t) => <TagBadge key={t.id} name={t.name} color={t.color} soft />)}
      {hidden.length > 0 ? (
        <span
          role="img"
          aria-label={`${hidden.length} etiquetas más: ${hidden.map((t) => t.name).join(', ')}`}
          title={hidden.map((t) => t.name).join(', ')}
          className="shrink-0 rounded-md bg-surface2 px-1.5 py-0.5 text-[11px] font-semibold text-muted"
        >
          +{hidden.length}
        </span>
      ) : null}
    </span>
  );
}
