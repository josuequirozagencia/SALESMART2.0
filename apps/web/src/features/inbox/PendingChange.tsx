import type { ChatMessage, PendingMessageChange } from '../../lib/types';
import { Button } from '../../ui/controls';

const REASON: Record<string, string> = {
  expired: 'se venció el plazo de WhatsApp',
  rejected: 'WhatsApp no aceptó el cambio',
  connection_removed: 'se quitó la conexión de WhatsApp',
};

function explain(p: PendingMessageChange): string {
  const editing = p.action === 'edit';
  if (p.state === 'pending') {
    return editing
      ? `Edición pendiente: «${p.text ?? ''}». Se aplicará sola cuando WhatsApp responda.`
      : 'Eliminación pendiente: el cliente todavía puede verlo. Se aplicará sola cuando WhatsApp responda.';
  }
  const why = REASON[p.reason ?? ''] ?? 'WhatsApp no aceptó el cambio';
  return editing ? `No se pudo editar: ${why}. El cliente ve el mensaje como estaba.` : `No se pudo eliminar: ${why}. El cliente todavía puede verlo.`;
}

/** Bajo la burbuja: la edición o eliminación que WhatsApp no aceptó en el momento (ADR-84). Mientras espera se puede cancelar; si no se pudo, se quita el aviso. */
export function PendingChange({ m, busy, onCancel }: { m: ChatMessage; busy: boolean; onCancel?: ((id: string) => void) | undefined }) {
  const p = m.pending_change;
  if (!p) return null;
  const label = p.state === 'failed' ? 'Entendido' : p.action === 'edit' ? 'Cancelar cambio' : 'Cancelar eliminación';
  return (
    <div role={p.state === 'failed' ? 'alert' : 'status'} className={`mt-1 flex max-w-[min(88%,420px)] flex-wrap items-center justify-end gap-x-2 rounded-xl border border-line bg-surface px-3 py-1.5 text-right text-[12.5px] ${p.state === 'failed' ? 'text-crit' : 'text-fg'}`}>
      <span className="min-w-0 whitespace-pre-wrap break-words">{explain(p)}</span>
      {p.can_cancel && onCancel ? <Button variant="link" className="min-h-11 text-[12.5px] md:min-h-0" loading={busy} onClick={() => onCancel(m.id)}>{label}</Button> : null}
    </div>
  );
}
