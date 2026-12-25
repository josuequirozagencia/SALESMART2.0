import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { useSaveSendLimits, useSendLimits, type SendLimits } from './useSendLimits';

const num = (v: string): number | null => (v.trim() === '' ? null : Number(v));
const valid = (v: string, max: number): boolean => v.trim() === '' || (/^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= max);

/** Tope de mensajes automáticos sin respuesta por contacto (ADR-100): suma seguimientos, automatizaciones y campañas. Vacío = sin tope. */
export function SendLimitsCard() {
  const q = useSendLimits();
  return q.data ? <SendLimitsForm initial={q.data} /> : null;
}

function SendLimitsForm({ initial }: { initial: SendLimits }) {
  const save = useSaveSendLimits();
  const [day, setDay] = useState(initial.per_day?.toString() ?? '');
  const [week, setWeek] = useState(initial.per_week?.toString() ?? '');
  const ok = valid(day, 20) && valid(week, 50);
  return (
    <section aria-label="Tope de mensajes automáticos" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <h2 className="text-[15px] font-bold">Tope de mensajes automáticos por contacto</h2>
        <p className="text-[12.5px] text-muted">
          Cuántos mensajes automáticos puede recibir una persona <strong>sin haber respondido</strong>, sumando seguimientos, automatizaciones y campañas. Cuando responde, la cuenta vuelve a cero. No cuenta las
          respuestas de la IA, las citas, los saludos ni la bienvenida de un formulario. Déjalo vacío para no poner tope.
        </p>
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) save.mutate({ per_day: num(day), per_week: num(week) });
        }}
      >
        <div className="w-[180px]">
          <Field label="En 24 horas (1 a 20)">{(f) => <Input {...f} inputMode="numeric" value={day} placeholder="Sin tope" onChange={(e) => { save.reset(); setDay(e.target.value); }} />}</Field>
        </div>
        <div className="w-[180px]">
          <Field label="En 7 días (1 a 50)">{(f) => <Input {...f} inputMode="numeric" value={week} placeholder="Sin tope" onChange={(e) => { save.reset(); setWeek(e.target.value); }} />}</Field>
        </div>
        <Button type="submit" variant="primary" disabled={!ok || save.isPending}>Guardar tope</Button>
      </form>
      {!ok ? <Alert>Escribe un número entero dentro del rango o deja el campo vacío.</Alert> : null}
      {save.isSuccess ? <p role="status" className="text-[12.5px] font-semibold text-muted">Tope guardado.</p> : null}
      {save.isError ? <Alert>{friendlyError(save.error, 'No se pudo guardar el tope')}</Alert> : null}
    </section>
  );
}
