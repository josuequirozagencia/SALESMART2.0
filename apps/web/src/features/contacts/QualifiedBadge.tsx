import { qualifiedLabel, type QualificationSummary } from '../../lib/qualification';
import { Icon } from '../../ui/Icon';

/** La marca de «prospecto calificado»: estrella y texto (no solo color). En filas angostas, `compact` deja el texto corto. */
export function QualifiedBadge({ q, compact = false }: { q: QualificationSummary; compact?: boolean }) {
  return (
    <span title={qualifiedLabel(q)} data-qualified className="inline-flex shrink-0 items-center gap-1 rounded bg-ok-soft px-1.5 py-0.5 text-[11px] font-semibold text-ok">
      <Icon name="star" size={11} fill="currentColor" aria-hidden="true" />
      {compact ? 'Calif.' : 'Calificado'}
    </span>
  );
}
