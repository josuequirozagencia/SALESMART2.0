import { useState } from 'react';
import { friendlyDetailError as friendlyError } from '../../lib/errors';
import type { WeekHours } from '../../lib/types';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { useQueues } from '../queues/useQueues';
import { cloneWeek, defaultWeek, validateWeek } from '../sla/hours';
import { HoursEditor } from '../sla/HoursEditor';
import { useCreateAgenda, useUpdateAgenda, type Agenda } from './useAgendas';

const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
type Mode = 'company' | 'queue' | 'own';

const intIn = (v: string, min: number, max: number): number | null => (/^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max ? Number(v) : null);

/**
 * Crear o editar una agenda compartida (V28, ADR-79). Una agenda tiene su cupo (cuántas citas a la vez), un descanso entre citas y un horario: el de la empresa, el de un departamento o uno propio.
 * Nunca dos a la vez: el servidor lo exige y esta pantalla solo deja elegir una opción. Lo que se guarda lo vuelve a validar el servidor.
 */
export function AgendaDialog({ agenda, onClose }: { agenda?: Agenda; onClose: () => void }) {
  const queues = useQueues();
  const create = useCreateAgenda();
  const update = useUpdateAgenda();
  const [name, setName] = useState(agenda?.name ?? '');
  const [capacity, setCapacity] = useState(String(agenda?.capacity ?? 1));
  const [buffer, setBuffer] = useState(String(agenda?.buffer_minutes ?? 0));
  const [mode, setMode] = useState<Mode>(agenda?.days ? 'own' : agenda?.inherit_queue_id ? 'queue' : 'company');
  const [queueId, setQueueId] = useState(agenda?.inherit_queue_id ?? '');
  const [week, setWeek] = useState<WeekHours>(() => (agenda?.days ? cloneWeek(agenda.days) : defaultWeek()));
  const [errors, setErrors] = useState<Partial<Record<'name' | 'capacity' | 'buffer' | 'queue' | 'week', string>>>({});
  const [error, setError] = useState<string>();
  const busy = create.isPending || update.isPending;

  const submit = (): void => {
    const e: typeof errors = {};
    const cap = intIn(capacity, 1, 20);
    const buf = intIn(buffer, 0, 60);
    if (name.trim() === '') e.name = 'Escribe el nombre de la agenda';
    if (cap === null) e.capacity = 'Un número entre 1 y 20';
    if (buf === null) e.buffer = 'Minutos entre 0 y 60';
    if (mode === 'queue' && queueId === '') e.queue = 'Elige el departamento';
    if (mode === 'own') {
      const problem = validateWeek(week);
      if (problem) e.week = problem;
    }
    setErrors(e);
    setError(undefined);
    if (Object.keys(e).length > 0 || cap === null || buf === null) return;
    const input = { name: name.trim(), capacity: cap, buffer_minutes: buf, days: mode === 'own' ? week : null, inherit_queue_id: mode === 'queue' ? queueId : null };
    const fail = (err: unknown): void => setError(friendlyError(err, 'No se pudo guardar la agenda'));
    if (agenda) update.mutate({ id: agenda.id, input }, { onSuccess: onClose, onError: fail });
    else create.mutate(input, { onSuccess: onClose, onError: fail });
  };

  return (
    <Modal title={agenda ? 'Editar agenda' : 'Nueva agenda'} onClose={onClose} wide>
      <div className="grid gap-3">
        <Field label="Nombre" error={errors.name}>{(f) => <Input {...f} value={name} maxLength={80} placeholder="Por ejemplo: Sala de reuniones" onChange={(e) => setName(e.target.value)} />}</Field>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field label="Citas a la vez" error={errors.capacity} hint="Cuántas citas puede tener al mismo tiempo (1 a 20).">{(f) => <Input {...f} inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value)} />}</Field>
          <Field label="Descanso entre citas (min)" error={errors.buffer} hint="Tiempo que queda libre después de cada cita.">{(f) => <Input {...f} inputMode="numeric" value={buffer} onChange={(e) => setBuffer(e.target.value)} />}</Field>
        </div>

        <fieldset className="grid gap-2">
          <legend className="text-[13px] font-semibold">Horario de atención</legend>
          {([['company', 'El de la empresa'], ['queue', 'El de un departamento'], ['own', 'Un horario propio']] as const).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2 text-[13.5px]">
              <input type="radio" name="agenda-hours" checked={mode === value} onChange={() => setMode(value)} />
              {label}
            </label>
          ))}
          {mode === 'queue' ? (
            <Field label="Departamento" error={errors.queue}>
              {(f) => (
                <select {...f} value={queueId} onChange={(e) => setQueueId(e.target.value)} className={selectCls}>
                  <option value="">Elige uno…</option>
                  {(queues.data?.items ?? []).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
                </select>
              )}
            </Field>
          ) : null}
          {mode === 'own' ? (
            <>
              <HoursEditor value={week} onChange={setWeek} />
              {errors.week ? <Alert>{errors.week}</Alert> : null}
            </>
          ) : null}
        </fieldset>
      </div>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={busy} onClick={submit}>{agenda ? 'Guardar' : 'Crear agenda'}</Button>
      </div>
    </Modal>
  );
}
