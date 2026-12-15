import { inkFor } from '../lib/color';

/**
 * Una etiqueta pintada con el color que la persona le puso, con el texto oscuro o blanco según cuál se lea mejor sobre ese color (ADR-60): un solo componente para la lista, el chat, el
 * contacto y la atribución, en lugar de texto blanco siempre (ilegible sobre amarillos y otros colores claros).
 */
export function TagBadge({ name, color, pill = false, soft = false, title }: { name: string; color: string; pill?: boolean; soft?: boolean; title?: string }) {
  // Pastel (lista del Inbox): fondo suave del color y texto del mismo tono mezclado con el del tema, para que se lea en claro y en oscuro con cualquier color
  if (soft) {
    return (
      <span title={title} className="rounded-md px-1.5 py-0.5 text-[11px] font-semibold" style={{ backgroundColor: `color-mix(in srgb, ${color} 14%, var(--surface))`, color: `color-mix(in srgb, ${color} 35%, var(--fg))` }}>
        {name}
      </span>
    );
  }
  return (
    <span title={title} className={pill ? 'inline-block rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold' : 'rounded px-1.5 py-0.5 text-[11px] font-semibold'} style={{ backgroundColor: color, color: inkFor(color) }}>
      {name}
    </span>
  );
}
