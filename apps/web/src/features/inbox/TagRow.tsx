import { TagBadge } from '../../ui/TagBadge';
import type { ContactTag } from '../../lib/types';

/**
 * Fila de etiquetas que muestra hasta `max` y resume el resto en un `+N` con la lista completa en el `title` (ADR-88). El límite se fija por tamaño de pantalla
 * (más en escritorio, menos en móvil); una fase 2 lo hará responsivo con `ResizeObserver` cuando el ancho real del contenedor diga que caben más.
 *
 * El `+N` vive dentro del enlace de la fila pero es solo un `<span>` con `role="img"`; no es otro control interactivo, así que no rompe la validación de HTML.
 */
export function TagRow({ tags, max = 2 }: { tags: readonly ContactTag[]; max?: number }) {
  if (tags.length === 0) return null;
  const shown = tags.slice(0, max);
  const hidden = tags.slice(max);
  return (
    <>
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
    </>
  );
}
