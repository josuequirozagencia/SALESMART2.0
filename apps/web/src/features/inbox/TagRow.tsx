import { useLayoutEffect, useRef, useState } from 'react';
import { TagBadge } from '../../ui/TagBadge';
import type { ContactTag } from '../../lib/types';

/**
 * Fila de etiquetas responsiva (ADR-88, fase 2): muestra TODAS las que caben y resume el resto en «+N» con la lista completa en el `title`. Mide el contenedor con
 * `ResizeObserver` para reaccionar a redimensionados (anchos de columna, cambios de tipografía, modo oscuro). El fallback estático (`max`) se usa cuando no hay
 * layout —el caso del jsdom de las pruebas—, así que las pruebas existentes que esperan «hasta 2 + +N» siguen pasando.
 *
 * Mide con una fila paralela fuera de flujo (`position: absolute; visibility: hidden`), marcada con `data-tag-measurer`. Se excluye de las consultas de Testing
 * Library por una `configure({ defaultIgnore })` global en `test/setup.ts`, así `getByText('Lead')` no encuentra el duplicado invisible.
 *
 * El `+N` dentro del enlace de la fila es un `<span role="img">` con su `aria-label` completo; no es otro control interactivo (evita anidar botones en un `<Link>`).
 */
export function TagRow({ tags, max = 2 }: { tags: readonly ContactTag[]; max?: number }) {
  const visibleRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const n = tags.length;
  const [visible, setVisible] = useState(Math.min(n, max));

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const outer = visibleRef.current;
    const row = measureRef.current;
    if (!outer || !row) return;
    const run = (): void => {
      const w = outer.clientWidth;
      if (!w) return; // jsdom: sin layout, nos quedamos con el fallback
      const kids = Array.from(row.children) as HTMLElement[];
      let used = 0;
      let count = 0;
      for (let i = 0; i < kids.length; i++) {
        const need = kids[i]!.offsetWidth + (i > 0 ? 4 : 0);
        const reserve = i < kids.length - 1 ? 36 : 0; // espacio para «+N»
        if (used + need + reserve > w) break;
        used += need;
        count = i + 1;
      }
      setVisible(count);
    };
    const ro = new ResizeObserver(run);
    ro.observe(outer);
    run();
    return () => ro.disconnect();
  }, [n]);

  if (n === 0) return null;
  const shown = tags.slice(0, visible);
  const hidden = tags.slice(visible);
  const plus = hidden.length > 0 ? (
    <span
      role="img"
      aria-label={`${hidden.length} etiquetas más: ${hidden.map((t) => t.name).join(', ')}`}
      title={hidden.map((t) => t.name).join(', ')}
      className="shrink-0 rounded bg-surface2 px-1.5 py-0.5 text-[11px] font-semibold text-muted"
    >
      +{hidden.length}
    </span>
  ) : null;
  return (
    <>
      {/* Fila de medición: TODAS las etiquetas fuera de flujo para saber cuánto ocupa cada una. Marcada con `data-tag-measurer` para que Testing Library la ignore. */}
      <span ref={measureRef} data-tag-measurer="true" aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex items-center gap-1 whitespace-nowrap">
        {tags.map((t) => <TagBadge key={t.id} name={t.name} color={t.color} />)}
      </span>
      <span ref={visibleRef} className="flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap">
        {shown.map((t) => <TagBadge key={t.id} name={t.name} color={t.color} />)}
        {plus}
      </span>
    </>
  );
}
