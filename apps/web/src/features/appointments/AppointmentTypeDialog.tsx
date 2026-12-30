import { useState } from 'react';
import { friendlyDetailError as friendlyError } from '../../lib/errors';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { offsetLabel, REMINDER_CHOICES } from './useAppointments';
import { useCreateType, useUpdateType, type Agenda, type AppointmentType, type AppointmentTypeInput, type Modality } from './useAgendas';

const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
const textareaCls = 'min-h-[84px] w-full rounded-lg border border-line bg-surface px-3 py-2 text-[13.5px]';

export const MODALITY_LABEL: Record<Modality, string> = { in_person: 'Presencial', video: 'Videollamada', phone: 'Llamada telefónica', link: 'Enlace propio' };
const LOCATION_HINT: Record<Modality, string> = {
  in_person: 'La dirección donde se atiende (se muestra en los mensajes).',
  video: 'Opcional. La sala de Google Meet se crea sola con cada cita.',
  phone: 'El número desde el que se llama o al que debe llamar el cliente.',
  link: 'El enlace de tu videollamada o reunión (se muestra en los mensajes).',
};
const VARIABLE_HINT: Record<string, string> = {
  primer_nombre: 'primer nombre del cliente',
  nombre: 'nombre del cliente',
  telefono: 'teléfono del cliente',
  mi_nombre: 'quien escribe',
  empresa: 'nombre de la empresa',
  fecha: 'día de la cita',
  hora: 'hora de la cita',
  tipo: 'nombre del tipo',
  hecho: 'lo que pasa, con el nombre que le da el tipo',
  asesor: 'quien atiende',
  agenda: 'nombre de la agenda',
  enlace_videollamada: 'enlace de Google Meet',
};

const CONFIRMATION_START = 'Tu cita quedó agendada para {{fecha}} a las {{hora}}.';
const REMINDER_START = 'Recordatorio: tienes una cita el {{fecha}} a las {{hora}}. Si no puedes asistir, avísanos por aquí.';

/** «60» → «1 h», «90» → «1 h 30 min», «1440» → «1 día»: ayuda para leer los minutos que se escriben. */
export function minutesLabel(m: number): string {
  if (m <= 0) return 'sin mínimo';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const min = m % 60;
  return [d > 0 ? `${d} ${d === 1 ? 'día' : 'días'}` : '', h > 0 ? `${h} h` : '', min > 0 ? `${min} min` : ''].filter(Boolean).join(' ');
}

const intIn = (v: string, min: number, max: number): number | null => (/^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max ? Number(v) : null);

type NumKey = 'duration' | 'min' | 'max' | 'notice' | 'horizon' | 'active' | 'aiNotice' | 'aiMax';
type Errs = Partial<Record<'name' | NumKey, string>>;

/**
 * Crear o editar un tipo de cita (V28, ADR-79): cómo es la cita (modalidad, duración, límites), qué mensajes salen (con variables) y qué puede hacer la IA con ella. Los textos se COPIAN a cada cita
 * al agendarla: cambiar el tipo después no cambia lo ya programado. El servidor valida todo otra vez.
 */
export function AppointmentTypeDialog({ type, agendas, variables, onClose }: { type?: AppointmentType; agendas: Agenda[]; variables: string[]; onClose: () => void }) {
  const create = useCreateType();
  const update = useUpdateType();
  const [name, setName] = useState(type?.name ?? '');
  const [fact, setFact] = useState(type?.fact_name ?? '');
  const [modality, setModality] = useState<Modality>(type?.modality ?? 'in_person');
  const [location, setLocation] = useState(type?.location ?? '');
  const [agendaId, setAgendaId] = useState(type?.default_agenda_id ?? '');
  const [n, setN] = useState<Record<NumKey, string>>({
    duration: String(type?.duration_minutes ?? 30),
    min: String(type?.duration_min_minutes ?? 15),
    max: String(type?.duration_max_minutes ?? 120),
    notice: String(type?.min_notice_minutes ?? 60),
    horizon: String(type?.horizon_days ?? 14),
    active: String(type?.max_active_per_contact ?? 1),
    aiNotice: String(type?.ai_min_notice_minutes ?? 120),
    aiMax: String(type?.ai_max_reschedules ?? 2),
  });
  const [confirmOn, setConfirmOn] = useState(type?.confirmation_enabled ?? true);
  const [confirmText, setConfirmText] = useState(type ? (type.confirmation_text ?? '') : CONFIRMATION_START);
  const [emailOn, setEmailOn] = useState(type?.email_enabled ?? true);
  const [reminderText, setReminderText] = useState(type?.reminder_text ?? '');
  const [offsets, setOffsets] = useState<number[]>(type?.reminder_offsets ?? []);
  const [ai, setAi] = useState({ book: type?.ai_can_book ?? false, reschedule: type?.ai_can_reschedule ?? false, cancel: type?.ai_can_cancel ?? false, reason: type?.ai_cancel_requires_reason ?? true });
  const [errors, setErrors] = useState<Errs>({});
  const [error, setError] = useState<string>();
  const busy = create.isPending || update.isPending;
  const set = (k: NumKey, v: string): void => setN((cur) => ({ ...cur, [k]: v }));
  const toggle = (m: number): void => setOffsets((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : cur.length >= 5 ? cur : [...cur, m].sort((a, b) => b - a)));
  const hint = variables.filter((v) => v in VARIABLE_HINT);

  const submit = (): void => {
    const e: Errs = {};
    const v = { duration: intIn(n.duration, 5, 1440), min: intIn(n.min, 5, 1440), max: intIn(n.max, 5, 1440), notice: intIn(n.notice, 0, 43_200), horizon: intIn(n.horizon, 1, 365), active: intIn(n.active, 1, 20), aiNotice: intIn(n.aiNotice, 0, 43_200), aiMax: intIn(n.aiMax, 0, 10) };
    if (name.trim() === '') e.name = 'Escribe el nombre del tipo';
    if (v.duration === null) e.duration = 'Minutos entre 5 y 1440';
    if (v.min === null) e.min = 'Minutos entre 5 y 1440';
    if (v.max === null) e.max = 'Minutos entre 5 y 1440';
    if (v.duration !== null && v.min !== null && v.max !== null) {
      if (v.min > v.max) e.min = 'La mínima no puede ser mayor que la máxima';
      else if (v.duration < v.min || v.duration > v.max) e.duration = 'La duración por omisión debe estar entre la mínima y la máxima';
    }
    if (v.notice === null) e.notice = 'Minutos entre 0 y 43 200 (30 días)';
    if (v.horizon === null) e.horizon = 'Días entre 1 y 365';
    if (v.active === null) e.active = 'Un número entre 1 y 20';
    if (v.aiNotice === null) e.aiNotice = 'Minutos entre 0 y 43 200';
    if (v.aiMax === null) e.aiMax = 'Un número entre 0 y 10';
    setErrors(e);
    setError(undefined);
    if (Object.keys(e).length > 0) return;
    const input: AppointmentTypeInput = {
      name: name.trim(),
      fact_name: fact.trim() === '' ? null : fact.trim(),
      modality,
      location: location.trim() === '' ? null : location.trim(),
      default_agenda_id: agendaId === '' ? null : agendaId,
      duration_minutes: v.duration!,
      duration_min_minutes: v.min!,
      duration_max_minutes: v.max!,
      min_notice_minutes: v.notice!,
      horizon_days: v.horizon!,
      max_active_per_contact: v.active!,
      confirmation_enabled: confirmOn,
      email_enabled: emailOn,
      confirmation_text: confirmText.trim() === '' ? null : confirmText.trim(),
      reminder_text: reminderText.trim() === '' ? null : reminderText.trim(),
      reminder_offsets: offsets,
      ai_can_book: ai.book,
      ai_can_reschedule: ai.reschedule,
      ai_can_cancel: ai.cancel,
      ai_min_notice_minutes: v.aiNotice!,
      ai_max_reschedules: v.aiMax!,
      ai_cancel_requires_reason: ai.reason,
    };
    const fail = (err: unknown): void => setError(friendlyError(err, 'No se pudo guardar el tipo de cita'));
    if (type) update.mutate({ id: type.id, input }, { onSuccess: onClose, onError: fail });
    else create.mutate(input, { onSuccess: onClose, onError: fail });
  };

  const num = (k: NumKey, label: string, hintText?: string) => (
    <Field label={label} error={errors[k]} {...(hintText ? { hint: hintText } : {})}>{(f) => <Input {...f} inputMode="numeric" value={n[k]} onChange={(ev) => set(k, ev.target.value)} />}</Field>
  );

  return (
    <Modal title={type ? 'Editar tipo de cita' : 'Nuevo tipo de cita'} onClose={onClose} xl>
      <div className="grid max-h-[70vh] gap-4 overflow-y-auto pr-1">
        <section aria-label="General" className="grid gap-3">
          <h3 className="text-[14px] font-bold">General</h3>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Nombre" error={errors.name}>{(f) => <Input {...f} value={name} maxLength={60} placeholder="Por ejemplo: Consulta inicial" onChange={(e) => setName(e.target.value)} />}</Field>
            <Field label="Cómo le llamas a «lo que pasa» (opcional)" hint="Por ejemplo «fecha de pago» o «entrega». Sin esto se dice «cita».">{(f) => <Input {...f} value={fact} maxLength={40} onChange={(e) => setFact(e.target.value)} />}</Field>
          </div>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Modalidad">
              {(f) => (
                <select {...f} value={modality} onChange={(e) => setModality(e.target.value as Modality)} className={selectCls}>
                  {(Object.keys(MODALITY_LABEL) as Modality[]).map((m) => <option key={m} value={m}>{MODALITY_LABEL[m]}</option>)}
                </select>
              )}
            </Field>
            <Field label="Agenda por omisión" hint="Sin agenda, la cita queda en la agenda personal de quien atiende.">
              {(f) => (
                <select {...f} value={agendaId} onChange={(e) => setAgendaId(e.target.value)} className={selectCls}>
                  <option value="">Agenda personal</option>
                  {agendas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              )}
            </Field>
          </div>
          <Field label="Lugar, teléfono o enlace (opcional)" hint={LOCATION_HINT[modality]}>{(f) => <Input {...f} value={location} maxLength={300} onChange={(e) => setLocation(e.target.value)} />}</Field>
        </section>

        <section aria-label="Duración y reglas" className="grid gap-3">
          <h3 className="text-[14px] font-bold">Duración y reglas</h3>
          <div className="grid items-start gap-3 sm:grid-cols-3">
            {num('duration', 'Duración por omisión (min)')}
            {num('min', 'Duración mínima (min)')}
            {num('max', 'Duración máxima (min)')}
          </div>
          <div className="grid items-start gap-3 sm:grid-cols-3">
            {num('notice', 'Anticipación mínima (min)', `Hoy: ${minutesLabel(Number(n.notice) || 0)}.`)}
            {num('horizon', 'Hasta cuántos días adelante')}
            {num('active', 'Citas activas por contacto', 'De este tipo, a la vez.')}
          </div>
          <p className="text-[12px] text-muted">Estas reglas las aplican las reservas automáticas y la disponibilidad. Quien agenda a mano desde el chat puede elegir cualquier hora.</p>
        </section>

        <section aria-label="Mensajes" className="grid gap-3">
          <h3 className="text-[14px] font-bold">Mensajes al cliente</h3>
          <p className="text-[12px] text-muted">
            Variables: {hint.map((x, i) => <span key={x}>{i > 0 ? ', ' : ''}<code title={VARIABLE_HINT[x]}>{`{{${x}}}`}</code></span>)}. Cada cita guarda una copia del texto al agendarse: cambiarlo aquí no cambia lo ya programado.
          </p>
          <label className="flex cursor-pointer items-start gap-3 text-[13.5px]">
            <input type="checkbox" role="switch" className="mt-1" checked={confirmOn} onChange={(e) => { setConfirmOn(e.target.checked); if (e.target.checked && confirmText.trim() === '') setConfirmText(CONFIRMATION_START); }} />
            <span className="grid"><span className="font-semibold">Proponer el mensaje de confirmación al agendar</span><span className="text-[12.5px] text-muted">Al agendar, la casilla de confirmación sale encendida con este texto; la persona puede apagarla o editarlo.</span></span>
          </label>
          {confirmOn ? (
            <div className="grid gap-1">
              <textarea aria-label="Texto de la confirmación" className={textareaCls} maxLength={1000} value={confirmText} placeholder={CONFIRMATION_START} onChange={(e) => setConfirmText(e.target.value)} />
              <p className="text-[12px] text-muted">Vacío = el texto de siempre: «{CONFIRMATION_START}».</p>
            </div>
          ) : null}
          <fieldset className="grid gap-2">
            <legend className="text-[13px] font-semibold">Recordatorios que se proponen <span className="font-normal text-muted">(hasta 5)</span></legend>
            <div className="flex flex-wrap gap-2">
              {REMINDER_CHOICES.map((r) => {
                const on = offsets.includes(r.minutes);
                return (
                  <label key={r.minutes} className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-[13px] ${on ? 'border-accent bg-accent-soft font-semibold' : 'border-line'}`}>
                    <input type="checkbox" checked={on} onChange={() => toggle(r.minutes)} className="sr-only" aria-label={r.label} />
                    {r.label}
                  </label>
                );
              })}
            </div>
            <p className="text-[12px] text-muted" aria-live="polite">{offsets.length === 0 ? 'Ninguno: al agendar se propone «1 hora antes» y la persona lo ajusta.' : `Elegidos: ${offsets.map(offsetLabel).join(', ')}.`}</p>
          </fieldset>
          <div className="grid gap-1">
            <label className="text-[13px] font-semibold" htmlFor="reminder-text">Texto del recordatorio</label>
            <textarea id="reminder-text" className={textareaCls} maxLength={1000} value={reminderText} placeholder={REMINDER_START} onChange={(e) => setReminderText(e.target.value)} />
            <p className="text-[12px] text-muted">Vacío = el texto de siempre. Si a un cliente le falta algún dato de los que usa el texto, ese recordatorio no se envía y queda anotado.</p>
          </div>
          <label className="flex cursor-pointer items-start gap-3 text-[13.5px]">
            <input type="checkbox" role="switch" className="mt-1" checked={emailOn} onChange={(e) => setEmailOn(e.target.checked)} />
            <span className="grid"><span className="font-semibold">Enviar también por correo</span><span className="text-[12.5px] text-muted">Si el cliente dejó su correo, le llegan la confirmación, los cambios de hora y los recordatorios, con el enlace de la videollamada. Las citas de formularios y de la IA sin recordatorios elegidos usan 1 día y 1 hora antes. No cambia las citas ya agendadas.</span></span>
          </label>
        </section>

        <details className="grid gap-3 rounded-xl border border-line p-3">
          <summary className="cursor-pointer text-[14px] font-bold">Agente de IA</summary>
          <div className="mt-3 grid gap-3">
            <Alert kind="info">Estos permisos valen solo para los agentes que tengan la agenda de citas activa y este tipo habilitado (Agentes IA › Comportamiento). El agente solo cambia las citas del cliente con el que habla y nunca cambia al asesor; si una regla no se cumple, pasa la conversación a una persona.</Alert>
            {([['book', 'Puede agendar citas de este tipo'], ['reschedule', 'Puede reprogramarlas'], ['cancel', 'Puede cancelarlas']] as const).map(([k, label]) => (
              <label key={k} className="flex items-center gap-3 text-[13.5px]">
                <input type="checkbox" role="switch" checked={ai[k]} onChange={(e) => setAi((cur) => ({ ...cur, [k]: e.target.checked }))} />
                {label}
              </label>
            ))}
            <div className="grid items-start gap-3 sm:grid-cols-2">
              {num('aiNotice', 'Anticipación mínima para cambiar o cancelar (min)', `Hoy: ${minutesLabel(Number(n.aiNotice) || 0)}.`)}
              {num('aiMax', 'Veces que puede reprogramar una cita')}
            </div>
            <label className="flex items-center gap-3 text-[13.5px]">
              <input type="checkbox" role="switch" checked={ai.reason} onChange={(e) => setAi((cur) => ({ ...cur, reason: e.target.checked }))} />
              Para cancelar debe pedir el motivo al cliente
            </label>
          </div>
        </details>
      </div>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={busy} onClick={submit}>{type ? 'Guardar' : 'Crear tipo'}</Button>
      </div>
    </Modal>
  );
}
