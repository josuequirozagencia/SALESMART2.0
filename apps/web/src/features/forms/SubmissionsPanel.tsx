import { friendlyError } from '../../lib/errors';
import { Alert, Spinner } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { useFormSubmissions, type FormDetail } from './useForms';

/** Lo que contestó: una casilla marcada llega como `true` y una fecha como `AAAA-MM-DD`. */
function answer(v: unknown): string {
  if (v === true) return 'Sí';
  if (typeof v === 'string') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v.split('-').reverse().join('/') : v;
  return typeof v === 'number' ? String(v) : '';
}

/** Lo recibido por el formulario, lo más reciente primero, con lo que contestó cada persona. */
export function SubmissionsPanel({ form }: { form: FormDetail }) {
  const q = useFormSubmissions(form.id, true);
  const items = q.data?.items ?? [];
  const label = (key: string): string => form.fields.find((f) => f.key === key)?.label ?? key;
  return (
    <div className="grid gap-3">
      {q.isLoading ? <Spinner label="Cargando envíos" /> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar los envíos.')}</Alert> : null}
      {q.data && items.length === 0 ? <p className="text-[13px] text-muted">Todavía no hay envíos.</p> : null}
      {items.length > 0 ? (
        <ul aria-label="Envíos recibidos" className="grid gap-2">
          {items.map((s) => (
            <li key={s.id} className="grid min-w-0 gap-1 rounded-xl border border-line bg-surface p-3 text-[13px]">
              <span className="flex flex-wrap items-center gap-2"><b>{s.contact.name}</b>{s.contact_created ? <Pill kind="ok">Contacto nuevo</Pill> : <Pill kind="muted">Ya existía</Pill>}{s.disqualified ? <Pill kind="warn">No calificó</Pill> : null}{s.appointment ? <Pill kind={s.appointment.status === 'cancelled' ? 'muted' : 'info'}>{`${s.appointment.status === 'cancelled' ? 'Cita cancelada' : 'Agendó'} · ${new Date(s.appointment.starts_at).toLocaleString('es-EC', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`}</Pill> : null}<time dateTime={s.at} className="text-muted">{new Date(s.at).toLocaleString('es-EC')}</time></span>
              {Object.keys(s.values).length > 0 ? (
                <dl className="grid gap-x-3 min-[560px]:grid-cols-[minmax(0,160px)_minmax(0,1fr)]">
                  {Object.entries(s.values).map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{label(k)}</dt><dd className="break-words">{answer(v)}</dd></div>)}
                </dl>
              ) : null}
              {s.source_url ? <span className="truncate text-[12px] text-muted">Desde {s.source_url}</span> : null}
              {Object.keys(s.utm).length > 0 ? <span className="break-words text-[12px] text-muted">{Object.entries(s.utm).map(([k, v]) => `${k}: ${v}`).join(' · ')}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
