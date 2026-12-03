import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { useSession } from '../../lib/session';
import { dateTimeIn, isoToZoned, timeIn, zonedToIso } from '../../lib/zone';
import { Alert, Button, Spinner } from '../../ui/controls';
import { useAvailability, type AvailabilityParams } from './useAppointments';

/** ¿Es un error de «no hay cupo»? (la persona ya tiene otra cita, o la agenda compartida está llena). */
export const isClash = (e: unknown): e is ApiError => e instanceof ApiError && (e.code === 'PERSON_BUSY' || e.code === 'AGENDA_FULL');

/** Agendar sin cupo es de quien administra la empresa (el servidor lo vuelve a comprobar). */
export function useCanForce(): boolean {
  const { state } = useSession();
  const me = state.status === 'authed' ? state.me : null;
  return me !== null && me.role !== 'advisor' && me.access_level !== 'advisor' && me.viewing_as !== 'advisor';
}

const chip = 'rounded-full border px-2.5 py-1 font-mono text-[12.5px]';

/**
 * Las horas libres del día elegido (V28): se tocan para ponerlas. Solo informa: si la hora cae fuera del horario de atención se avisa, y se puede agendar igual. Lo que no cabe lo rechaza el servidor.
 */
export function FreeSlots({ params, tz, time, onPick }: { params: AvailabilityParams | null; tz: string; time: string; onPick: (time: string) => void }) {
  const q = useAvailability(params);
  if (!params) return null;
  const day = q.data;
  const chosen = time ? zonedToIso(params.date, time, tz) : null;
  const outside = day && chosen ? !day.windows.some((w) => Date.parse(chosen) >= Date.parse(w.from) && Date.parse(chosen) + params.durationMinutes * 60_000 <= Date.parse(w.to)) : false;
  return (
    <section aria-label="Horas libres" className="grid gap-1.5">
      <span className="text-[13px] font-semibold">Horas libres</span>
      {q.isPending ? <div className="text-muted"><Spinner label="Buscando horas libres" /></div> : null}
      {q.isError ? <p className="text-[12.5px] text-muted">{friendlyError(q.error, 'No se pudieron cargar las horas libres')}</p> : null}
      {day && day.slots.length === 0 ? <p className="text-[12.5px] text-muted">{day.windows.length === 0 ? 'Ese día no se atiende.' : 'No quedan horas libres ese día.'}</p> : null}
      {day && day.slots.length > 0 ? (
        <ul className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
          {day.slots.map((s) => {
            const label = timeIn(s.starts_at, tz);
            const on = isoToZoned(s.starts_at, tz).time === time;
            return (
              <li key={s.starts_at}>
                <button type="button" aria-pressed={on} onClick={() => onPick(isoToZoned(s.starts_at, tz).time)} className={`${chip} ${on ? 'border-accent bg-accent-soft font-semibold' : 'border-line hover:bg-surface2'}`}>{label}</button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {outside ? <p className="text-[12px] text-muted" aria-live="polite">La hora elegida cae fuera del horario de atención. Se puede agendar igual.</p> : null}
    </section>
  );
}

/** «Ocupada»: el motivo, las horas libres más cercanas y, para quien administra, agendar de todos modos. */
export function ClashNotice({ error, tz, busy, forceLabel, onPick, onForce }: { error: ApiError; tz: string; busy: boolean; forceLabel: string; onPick: (date: string, time: string) => void; onForce: () => void }) {
  const canForce = useCanForce();
  const options = error.details.filter((d) => d.path === 'alternatives');
  return (
    <div className="grid gap-2">
      <Alert>{error.message}.</Alert>
      {options.length > 0 ? (
        <div className="grid gap-1">
          <span className="text-[12.5px] text-muted">Las horas libres más cercanas:</span>
          <div className="flex flex-wrap gap-1.5">
            {options.map((o) => {
              const z = isoToZoned(o.message, tz);
              return <button key={o.message} type="button" onClick={() => onPick(z.date, z.time)} className={`${chip} border-line hover:bg-surface2`}>{dateTimeIn(o.message, tz)}</button>;
            })}
          </div>
        </div>
      ) : null}
      {canForce ? <div><Button variant="danger" loading={busy} onClick={onForce}>{forceLabel}</Button></div> : <p className="text-[12.5px] text-muted">Solo un administrador puede agendar sin cupo.</p>}
    </div>
  );
}
