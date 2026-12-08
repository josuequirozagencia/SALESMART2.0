import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import type { SendDelay } from '../../lib/types';
import { Alert } from '../../ui/controls';

const OPTIONS: ReadonlyArray<{ seconds: SendDelay; label: string }> = [
  { seconds: 0, label: 'Apagado' },
  { seconds: 10, label: '10 segundos' },
  { seconds: 30, label: '30 segundos' },
  { seconds: 60, label: '60 segundos' },
];

/**
 * «Tiempo para editar antes de enviar» (ADR-83): ajuste de cada persona en cada empresa. Se guarda al elegir. Quien no puede responder en el Inbox no ve la tarjeta (el servidor no se la da).
 */
export function SendDelayCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['send-delay'], retry: false, queryFn: () => api<{ seconds: SendDelay }>('/me/send-delay') });
  const save = useMutation({
    mutationFn: (seconds: SendDelay) => api<{ seconds: SendDelay }>('/me/send-delay', { method: 'PUT', body: { seconds } }),
    onSuccess: (r) => qc.setQueryData(['send-delay'], r),
  });
  if (!q.data) return null;
  const chosen = save.isPending ? save.variables : q.data.seconds;
  return (
    <section aria-label="Tiempo para editar antes de enviar" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-[15px] font-bold">Tiempo para editar antes de enviar</h2>
      <p className="text-[12.5px] text-muted">Tus mensajes tardarán ese tiempo en salir. Mientras esperan puedes editarlos o deshacer el envío. Solo aplica al texto que escribes tú en el chat.</p>
      <fieldset className="flex flex-wrap gap-2">
        <legend className="sr-only">Cuánto espera cada mensaje</legend>
        {OPTIONS.map((o) => (
          <label key={o.seconds} className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[10px] border px-3 text-[13px] font-semibold ${chosen === o.seconds ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-surface2'}`}>
            <input type="radio" name="send-delay" checked={chosen === o.seconds} disabled={save.isPending} onChange={() => save.mutate(o.seconds)} />
            {o.label}
          </label>
        ))}
      </fieldset>
      {save.isError ? <Alert>{friendlyError(save.error, 'No pudimos guardar el ajuste.')}</Alert> : null}
      <span role="status" aria-live="polite" className="text-[13px] font-semibold text-ok">{save.isSuccess ? 'Guardado' : ''}</span>
    </section>
  );
}
