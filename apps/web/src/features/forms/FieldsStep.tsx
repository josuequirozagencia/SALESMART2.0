import { useState } from 'react';
import type { CustomField } from '../../lib/types';
import { Button, Field, Input } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { disqualifying, hasPlaceholder, isChoice, isFixed, KINDS, MAX_FIELDS, moveField, newField, QUICK_ADD, targetsFor, withDisqualify, withKind, withOptions, type Draft, type DraftField, type Edit } from './formDraft';
import { areaCls, checkCls, selectCls, STEP_TITLE } from './parts';
import type { FieldKind } from './useForms';
import { HeadingSection } from './HeadingSection';
import { useReorder } from './useReorder';

const small = '!px-3 !py-1.5 !text-[12.5px] max-md:min-h-11';

function FieldEditor({ f, all, custom, booking, onChange }: { booking: boolean; f: DraftField; all: readonly DraftField[]; custom: readonly CustomField[]; onChange: (f: DraftField) => void }) {
  const fixed = isFixed(f);
  return (
    <div className="grid gap-3 border-t border-line p-3">
      <Field label="Etiqueta">{(p) => <Input {...p} value={f.label} maxLength={100} onChange={(e) => onChange({ ...f, label: e.target.value })} />}</Field>
      {hasPlaceholder(f.kind) ? <Field label="Texto de ayuda (opcional)" hint="Se ve en gris dentro del campo, por ejemplo «Tu nombre».">{(p) => <Input {...p} value={f.placeholder ?? ''} maxLength={100} onChange={(e) => onChange({ ...f, placeholder: e.target.value })} />}</Field> : null}
      <div className="grid gap-3 min-[560px]:grid-cols-2">
        <Field label="Tipo">
          {(p) => (
            <select {...p} className={selectCls} value={f.kind} disabled={fixed} onChange={(e) => onChange(withKind(f, e.target.value as FieldKind, all, custom))}>
              {(Object.keys(KINDS) as FieldKind[]).map((k) => <option key={k} value={k}>{KINDS[k].label}</option>)}
            </select>
          )}
        </Field>
        <Field label="Se guarda en">
          {(p) => (
            <select {...p} className={selectCls} value={f.maps_to} disabled={fixed} onChange={(e) => onChange({ ...f, maps_to: e.target.value })}>
              {targetsFor(f, all, custom).map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          )}
        </Field>
      </div>
      {isChoice(f.kind) ? <Field label="Opciones" hint="Una por línea.">{(p) => <textarea {...p} className={areaCls} value={(f.options ?? []).join('\n')} onChange={(e) => onChange(withOptions(f, e.target.value.split('\n')))} />}</Field> : null}
      {isChoice(f.kind) && booking ? (
        <fieldset className="grid min-w-0 gap-1 rounded-xl border border-line p-3">
          <legend className="px-1 text-[12.5px] font-semibold">Respuestas que no califican</legend>
          <p className="text-[12.5px] text-muted">Quien elija una de estas no ve el calendario: ve el mensaje que escribiste en el paso Agenda. Sus datos igual te llegan.</p>
          {[...new Set((f.options ?? []).map((o) => o.trim()).filter(Boolean))].map((o) => (
            <label key={o} className={checkCls}><input type="checkbox" checked={disqualifying(f).includes(o)} onChange={(e) => onChange(withDisqualify(f, o, e.target.checked))} />{o}</label>
          ))}
        </fieldset>
      ) : null}
      <label className={checkCls}><input type="checkbox" checked={f.required} disabled={fixed || disqualifying(f).length > 0} onChange={(e) => onChange({ ...f, required: e.target.checked })} />Obligatorio</label>
      {fixed ? <p className="text-[12.5px] text-muted">Este campo no se quita: sin {f.maps_to === 'name' ? 'nombre' : 'teléfono'} no se puede atender al cliente.</p> : null}
    </div>
  );
}

/** Paso 1: lo que se pregunta. Se agrega con un toque, se ordena arrastrando y cada campo se abre para editarlo. */
export function FieldsStep({ d, edit, custom }: { d: Draft; edit: Edit; custom: readonly CustomField[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const rows = d.fields;
  const set = (fields: DraftField[]): void => edit({ fields });
  const move = (from: number, to: number): void => {
    set(moveField(rows, from, to));
    setSaid(`«${rows[from]?.label ?? ''}» quedó en la posición ${to + 1} de ${rows.length}.`);
  };
  const { listRef, dragging, handle } = useReorder(move);
  const add = (kind: FieldKind, label: string): void => {
    const f = newField(kind, label, rows);
    set([...rows, f]);
    setOpen(f.uid);
  };
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Field label="Nombre del formulario" required hint="Solo lo ve tu equipo.">{(p) => <Input {...p} value={d.name} maxLength={80} onChange={(e) => edit({ name: e.target.value })} />}</Field>
      <HeadingSection d={d} edit={edit} />
      <section aria-label="Agregar un campo" className="grid gap-2">
        <h2 className={STEP_TITLE}>Agregar un campo</h2>
        <div className="flex flex-wrap gap-2">
          {QUICK_ADD.map((q) => (
            <Button key={q.kind} className={small} disabled={rows.length >= MAX_FIELDS} onClick={() => add(q.kind, q.field)}><Icon name={KINDS[q.kind].icon} size={15} />{q.button}</Button>
          ))}
        </div>
      </section>
      <section aria-label="Preguntas" className="grid grid-cols-[minmax(0,1fr)] gap-2">
        <h2 className={STEP_TITLE}>Campos <span className="font-normal text-muted">({rows.length})</span></h2>
        <p className="text-[12.5px] text-muted">Arrástralos por los puntos para cambiar el orden y toca uno para editarlo.</p>
        <ol ref={listRef} aria-label="Campos del formulario" className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {rows.map((f, i) => {
            const expanded = open === f.uid;
            const label = f.label.trim() || 'Sin etiqueta';
            return (
              <li key={f.uid} className={`rounded-xl border bg-surface ${dragging === i ? 'border-accent shadow-[var(--shadow)]' : 'border-line'}`}>
                <div className="flex items-center gap-1 pr-1.5">
                  <button type="button" {...handle(i, rows.length)} aria-label={`Mover «${label}» (posición ${i + 1} de ${rows.length}); usa las flechas arriba y abajo`} className="grid h-12 w-10 shrink-0 cursor-grab place-items-center rounded-l-xl text-muted hover:text-fg active:cursor-grabbing">
                    <svg aria-hidden="true" viewBox="0 0 10 16" width="10" height="16" fill="currentColor">{[2, 8, 14].map((y) => [2, 8].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" />))}</svg>
                  </button>
                  <button type="button" aria-expanded={expanded} aria-label={`Editar «${label}»`} onClick={() => setOpen(expanded ? null : f.uid)} className="flex min-h-12 min-w-0 flex-1 items-center gap-2 text-left">
                    <Icon name={KINDS[f.kind].icon} size={16} className="shrink-0 text-muted" />
                    <span className="min-w-0 flex-1"><span className="block truncate text-[13.5px] font-semibold">{label}{f.required ? <span aria-hidden="true" className="text-crit"> *</span> : null}</span><span className="block text-[12px] text-muted">{KINDS[f.kind].label}{f.required ? ' · obligatorio' : ''}{d.booking && disqualifying(f).length > 0 ? ' · filtra' : ''}</span></span>
                    <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={16} className="shrink-0 text-muted" />
                  </button>
                  {isFixed(f) ? null : (
                    <button type="button" aria-label={`Quitar «${label}»`} onClick={() => set(rows.filter((x) => x !== f))} className="grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:text-crit md:size-9"><Icon name="trash" size={16} /></button>
                  )}
                </div>
                {expanded ? (
                  <>
                    <FieldEditor f={f} all={rows} custom={custom} booking={d.booking} onChange={(n) => set(rows.map((x) => (x === f ? n : x)))} />
                    <div className="flex gap-1.5 px-3 pb-3">
                      <Button className={small} disabled={i === 0} aria-label={`Subir «${label}»`} onClick={() => move(i, i - 1)}>↑ Subir</Button>
                      <Button className={small} disabled={i === rows.length - 1} aria-label={`Bajar «${label}»`} onClick={() => move(i, i + 1)}>↓ Bajar</Button>
                    </div>
                  </>
                ) : null}
              </li>
            );
          })}
        </ol>
        <p aria-live="polite" className="sr-only">{said}</p>
      </section>
      <section aria-label="Consentimiento y teléfono" className="grid gap-3">
        <Field label="Texto del consentimiento" required hint="Se muestra junto a una casilla que la persona debe marcar.">{(p) => <textarea {...p} className={areaCls} value={d.consent_text} maxLength={500} onChange={(e) => edit({ consent_text: e.target.value })} />}</Field>
        <Field label="Código de país de respaldo" hint="El formulario elige solo el país de cada visitante, y la persona puede cambiarlo. Este código se usa si no se puede saber. Ecuador: +593.">{(p) => <Input {...p} value={d.phone_prefix} maxLength={5} onChange={(e) => edit({ phone_prefix: e.target.value })} />}</Field>
      </section>
    </div>
  );
}
