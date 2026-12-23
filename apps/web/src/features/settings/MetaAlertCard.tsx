import { friendlyError } from '../../lib/errors';
import { Alert } from '../../ui/controls';
import { useSession } from '../../lib/session';
import { useMetaAlert, useSetMetaAlert } from '../meta/useMeta';

/** El aviso de «eventos a Meta sin salir». Solo lo ve quien administra las integraciones; cada persona decide el suyo. */
export function MetaAlertCard() {
  const { state } = useSession();
  const q = useMetaAlert(state.status === 'authed' && state.me.role !== 'advisor');
  const set = useSetMetaAlert();
  if (!q.data) return null;
  return (
    <section aria-label="Eventos a Meta sin salir" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <h2 className="text-[15px] font-bold">Eventos a Meta sin salir</h2>
        <p className="text-[12.5px] text-muted">Te avisa en la campana cuando hay Lead, citas o compras que no están llegando a Meta y todavía se pueden rescatar (Meta solo acepta los de los últimos 7 días). El aviso es solo para administradores; este interruptor vale para ti.</p>
      </div>
      <label className="flex min-h-11 items-center gap-3 text-[13.5px] font-semibold">
        <input type="checkbox" role="switch" checked={q.data.enabled} disabled={set.isPending} onChange={(e) => set.mutate(e.target.checked)} className="size-5 accent-[var(--accent)]" />
        Recibir este aviso
      </label>
      {set.isError ? <Alert>{friendlyError(set.error, 'No se pudo guardar')}</Alert> : null}
    </section>
  );
}
