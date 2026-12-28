import { useId, useState } from 'react';
import { DATE_PRESETS, MAX_DAY, MIN_DAY, NO_DATE, PRESET_LABEL, dateIssue, isDatePreset, type DateFilter } from './contactDates';

const fieldCls = 'rounded-[10px] border border-line bg-surface px-3 py-2 text-[13px] font-normal max-md:min-h-11';
const CUSTOM = 'custom';

/**
 * Filtro por fecha (Creado / Actualizado): un atajo («Hoy», «Últimos 7 días»…) o un rango «Desde–Hasta» con cualquiera de los dos extremos opcional.
 * Los días son los de la zona horaria de la empresa (los cuenta el servidor). Un rango que no se puede aplicar (Hasta antes de Desde, fecha fuera de 2000–2100)
 * se queda como borrador con su aviso y NO se envía: la lista nunca se pide con un rango que el servidor rechazaría.
 */
export function DateRangeFilter({ label, value, onChange, allowAny = true }: { label: string; value: DateFilter; onChange: (f: DateFilter) => void; allowAny?: boolean }) {
  const id = useId();
  const [custom, setCustom] = useState(value.preset === '' && (value.from !== '' || value.to !== ''));
  const [draft, setDraft] = useState({ from: value.from, to: value.to });
  // Si el filtro cambia desde fuera (limpiar filtros, abrir otra lista), el borrador lo sigue
  const [seen, setSeen] = useState(value);
  if (seen.preset !== value.preset || seen.from !== value.from || seen.to !== value.to) {
    setSeen(value);
    setDraft({ from: value.from, to: value.to });
    setCustom(value.preset === '' && (value.from !== '' || value.to !== ''));
  }

  const issue = custom ? dateIssue(draft) : null;
  const selected = custom ? CUSTOM : value.preset;

  /** Avisa al padre y recuerda lo avisado, para no confundirlo con un cambio que viene de fuera. */
  function emit(f: DateFilter) {
    setSeen(f);
    onChange(f);
  }
  function pick(v: string) {
    setCustom(v === CUSTOM);
    setDraft({ from: '', to: '' });
    emit(isDatePreset(v) ? { preset: v, from: '', to: '' } : NO_DATE);
  }
  function setEnd(end: 'from' | 'to', day: string) {
    const next = { ...draft, [end]: day };
    setDraft(next);
    if (dateIssue(next) === null) emit({ preset: '', from: next.from, to: next.to });
  }

  return (
    <fieldset className="grid gap-1 border-0 p-0">
      <legend className="mb-1 p-0 text-[12px] font-semibold">{label}</legend>
      <div className="flex flex-wrap items-end gap-2">
        <select aria-label={`${label}: periodo`} value={selected} onChange={(e) => pick(e.target.value)} className={fieldCls}>
          {allowAny ? <option value="">Cualquier fecha</option> : null}
          {DATE_PRESETS.map((p) => <option key={p} value={p}>{PRESET_LABEL[p]}</option>)}
          <option value={CUSTOM}>Rango de fechas…</option>
        </select>
        {custom ? (
          <>
            <label className="grid gap-1 text-[12px] font-semibold">Desde
              <input type="date" aria-label={`${label}: desde`} aria-invalid={issue !== null || undefined} aria-describedby={issue ? `${id}-issue` : undefined} min={MIN_DAY} max={draft.to || MAX_DAY} value={draft.from} onChange={(e) => setEnd('from', e.target.value)} className={fieldCls} />
            </label>
            <label className="grid gap-1 text-[12px] font-semibold">Hasta
              <input type="date" aria-label={`${label}: hasta`} aria-invalid={issue !== null || undefined} aria-describedby={issue ? `${id}-issue` : undefined} min={draft.from || MIN_DAY} max={MAX_DAY} value={draft.to} onChange={(e) => setEnd('to', e.target.value)} className={fieldCls} />
            </label>
          </>
        ) : null}
      </div>
      {issue ? <p id={`${id}-issue`} role="alert" className="text-[12px] text-crit">{issue}</p> : null}
    </fieldset>
  );
}
