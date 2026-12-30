import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { useIdempotencyKey } from '../../lib/idempotency';
import { useNow } from '../../lib/useNow';
import type { Conversation } from '../../lib/types';
import { todayIn, zonedToIso, dateTimeIn } from '../../lib/zone';
import { Alert, Button, Field, Input, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import type { ApiError } from '../../lib/api';
import { ClashNotice, FreeSlots, isClash } from './Availability';
import { KindField } from './AppointmentKind';
import { channelTag } from '../inbox/inboxFormat';
import { CalendarToggle } from './CalendarToggle';
import { ConfirmationSection, VideoCallToggle } from './VideoCallSection';
import { offsetLabel, REMINDER_CHOICES, useAppointmentOptions, useCreateAppointment, type AppointmentOptions } from './useAppointments';

type TypeOption = NonNullable<AppointmentOptions['types']>[number];

const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
/** Margen antes de que cierre la ventana de 24 h en que todavía se confía en poder escribir con texto libre (igual que el servidor). */
const WINDOW_MARGIN_MS = 60_000;
const NO_TEMPLATES = 'Por esta conexión todavía no hay plantillas: deja solo los recordatorios que salgan dentro de las 24 h del último mensaje del cliente';
const DURATIONS = [15, 30, 45, 60, 90, 120];
const MODALITY_HINT: Record<string, string> = { in_person: 'Presencial', video: 'Videollamada', phone: 'Llamada telefónica', link: 'Con enlace propio' };
const BLOCKED: Record<NonNullable<ReturnType<typeof useAppointmentOptions>['data']>['blocked'] & string, string> = {
  unassigned: 'La conversación aún no tiene asesor: asígnala o tómala antes de agendar.',
  not_owner: 'Solo quien tiene asignada la conversación, o un administrador, puede agendar la cita.',
  channel_off: 'La conexión de WhatsApp de esta conversación está desactivada: no se podrían enviar los recordatorios.',
};

/** La agenda de la cita. «Agenda personal» solo cuando la conversación tiene asesor. */
function AgendaField({ agendas, value, onChange, personal }: { agendas: Array<{ id: string; name: string }>; value: string; onChange: (id: string) => void; personal: boolean }) {
  return (
    <Field label="Agenda" hint={personal ? 'Sin agenda compartida queda en la agenda personal de quien atiende.' : undefined}>
      {(f) => (
        <select {...f} value={value} onChange={(e) => onChange(e.target.value)} className={selectCls}>
          {personal ? <option value="">Agenda personal</option> : null}
          {agendas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      )}
    </Field>
  );
}

/**
 * «Agendar» desde el chat (F13, ADR-13): día y hora EN LA ZONA DE LA EMPRESA, duración, tipo, notas y hasta 3 recordatorios (5 en QR/Messenger/Instagram). Si algún
 * recordatorio saldría después de que se cierre la ventana de 24 h de WhatsApp, se elige una plantilla aprobada y se llenan sus valores. El servidor valida todo otra vez.
 */
export function AppointmentDialog({ c, onClose }: { c: Conversation; onClose: () => void }) {
  const options = useAppointmentOptions(c.id);
  const create = useCreateAppointment();
  const idem = useIdempotencyKey();
  const now = useNow(30_000);
  const data = options.data;
  const tz = data?.timezone ?? 'UTC';
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [duration, setDuration] = useState(30);
  const [kind, setKind] = useState('Cita');
  // Con tipos de cita en la empresa (V28) el tipo y la agenda se eligen de sus listas; sin tipos sigue la lista fija de siempre
  const [typeId, setTypeId] = useState('');
  const [agendaId, setAgendaId] = useState('');
  const [seeded, setSeeded] = useState(false);
  const [notes, setNotes] = useState('');
  const [calendarEvent, setCalendarEvent] = useState(true);
  const [videoCall, setVideoCall] = useState(false);
  const [confirmOn, setConfirmOn] = useState(false);
  const [emailOn, setEmailOn] = useState(true);
  // El texto de la confirmación propone uno según haya o no videollamada, hasta que la persona lo edita
  const [confirmText, setConfirmText] = useState<string>();
  const [offsets, setOffsets] = useState<number[]>([60]);
  const [templateId, setTemplateId] = useState('');
  const [params, setParams] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Partial<Record<'when' | 'kind' | 'reminders' | 'template' | 'confirmation', string>>>({});
  const [error, setError] = useState<string>();
  // «Ocupada»: vale solo para lo que se pidió; cambiar el día, la hora, la duración o la agenda la borra
  const [clash, setClash] = useState<{ error: ApiError; for: string }>();
  const [done, setDone] = useState<{ when: string; reminders: number }>();

  const startsAt = date && time ? zonedToIso(date, time, tz) : null;
  // Sin plantillas por esta conexión (cuentas de Zernio, ADR-82): solo caben los recordatorios que salgan dentro de las 24 h
  const templatesAvailable = data?.templates_available !== false;
  const via = c.channel.kind === 'social' ? (channelTag(c.channel) ?? 'WhatsApp') : 'WhatsApp';
  // Con la ventana abierta y SIN fecha de cierre (WhatsApp por QR y GoHighLevel: no hay ventana de 24 h) ningún recordatorio necesita plantilla;
  // con la ventana cerrada, todos la necesitan. La fecha de cierre solo existe en WhatsApp oficial.
  const windowEnd = data?.window.expires_at ? Date.parse(data.window.expires_at) - WINDOW_MARGIN_MS : data?.window.open ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  // ¿Algún recordatorio saldría con la ventana de 24 h ya cerrada? (la misma regla que aplica el servidor)
  const needsTemplate = startsAt !== null && offsets.some((o) => Date.parse(startsAt) - o * 60_000 > windowEnd);
  const template = data?.templates.find((t) => t.id === templateId);
  const toggle = (m: number): void => setOffsets((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : cur.length >= (data?.max_reminders ?? 3) ? cur : [...cur, m].sort((a, b) => b - a)));

  const types = data?.types ?? [];
  const agendas = data?.agendas ?? [];
  const chosen = types.find((t) => t.id === typeId);
  // Sin asesor en la conversación la cita solo cabe en una agenda compartida: no se ofrece la personal y, si el tipo no propone otra, queda la primera
  const needsAgenda = data?.needs_agenda ?? false;
  const agenda = agendaId || (needsAgenda ? (agendas[0]?.id ?? '') : '');
  const durations = DURATIONS.includes(duration) ? DURATIONS : [...DURATIONS, duration].sort((a, b) => a - b);

  /** Elegir un tipo propone lo que ese tipo dice: duración, agenda, recordatorios, confirmación y videollamada. La persona lo puede cambiar todo. */
  const applyType = (t: TypeOption): void => {
    setTypeId(t.id);
    setDuration(t.duration_minutes);
    setAgendaId(t.default_agenda_id ?? '');
    setOffsets(t.reminder_offsets.length > 0 ? t.reminder_offsets.slice(0, data?.max_reminders ?? 3) : [60]);
    setVideoCall(t.modality === 'video' && (data?.video?.available ?? false));
    setConfirmOn(t.confirmation_enabled);
    setEmailOn(t.email_enabled ?? true);
    setConfirmText(t.confirmation_text ?? undefined);
  };
  // Al abrir, el primer tipo viene elegido (una sola vez, cuando llegan las opciones)
  if (data && !seeded) {
    setSeeded(true);
    const first = data.types?.[0];
    if (first) applyType(first);
  }

  const asked = `${date}|${time}|${duration}|${agenda}`;
  const video = videoCall && (data?.video?.available ?? false);
  const confirmShown = confirmText ?? (video ? data?.confirmation?.default_text_video : data?.confirmation?.default_text) ?? '';

  const submit = (force = false): void => {
    const e: typeof errors = {};
    if (!startsAt) e.when = 'Elige el día y la hora';
    else if (Date.parse(startsAt) < now - 60_000) e.when = 'La cita debe ser en el futuro';
    if (types.length === 0 && kind.trim() === '') e.kind = 'Escribe el tipo de cita';
    if (needsTemplate && !templatesAvailable) e.template = NO_TEMPLATES;
    else if (needsTemplate && !template) e.template = 'Elige una plantilla aprobada para los recordatorios que saldrían con la ventana de 24 h cerrada';
    else if (needsTemplate && template?.variables.some((v) => (params[v.id] ?? '').trim() === '')) e.template = 'Llena todos los valores de la plantilla';
    if (confirmOn && confirmShown.trim() === '') e.confirmation = 'Escribe el mensaje de confirmación';
    else if (confirmOn && !video && /\{\{\s*enlace_videollamada\s*\}\}/i.test(confirmShown)) e.confirmation = 'El mensaje usa el enlace de la videollamada, pero esta cita no es una videollamada';
    setErrors(e);
    setError(undefined);
    setClash(undefined);
    if (Object.keys(e).length > 0 || !startsAt) return;
    const input = {
      conversation_id: c.id,
      starts_at: startsAt,
      duration_minutes: duration,
      ...(types.length > 0 ? { type_id: typeId, agenda_id: agenda === '' ? null : agenda } : { kind: kind.trim(), ...(needsAgenda ? { agenda_id: agenda } : {}) }),
      reminders: offsets,
      ...(data?.calendar.state === 'connected' ? { calendar_event: video ? true : calendarEvent } : {}),
      ...(video ? { video_call: true } : {}),
      ...(confirmOn ? { confirmation_text: confirmShown.trim() } : {}),
      ...(emailOn ? {} : { client_emails: false }),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      ...(needsTemplate && template ? { reminder_template_id: template.id, reminder_params: Object.fromEntries(template.variables.map((v) => [v.id, (params[v.id] ?? '').trim()])) } : {}),
      ...(force ? { force: true } : {}),
    };
    create.mutate({ key: idem.keyFor(input), input }, { onSuccess: (a) => setDone({ when: dateTimeIn(a.starts_at, tz), reminders: a.reminders.length }), onError: (err) => (isClash(err) ? setClash({ error: err, for: asked }) : setError(friendlyError(err, 'No se pudo agendar la cita'))) });
  };

  if (done) {
    return (
      <Modal title="Cita agendada" onClose={onClose}>
        <Alert kind="ok">Cita agendada para {done.when}. {done.reminders > 0 ? `Se enviarán ${done.reminders} recordatorio(s) por ${via}.` : 'Sin recordatorios.'}</Alert>
        <p className="text-[12.5px] text-muted">El contacto recibió la etiqueta «Cita agendada» y su oportunidad avanzó a la etapa de cita. La ves en la Agenda.</p>
        <div className="flex justify-end"><Button variant="primary" onClick={onClose}>Listo</Button></div>
      </Modal>
    );
  }

  return (
    <Modal title="Agendar cita" onClose={onClose}>
      {options.isPending ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando" /></div> : null}
      {options.isError ? <Alert>{friendlyError(options.error, 'No se pudo cargar el formulario')}</Alert> : null}
      {data?.blocked ? <Alert>{BLOCKED[data.blocked]}</Alert> : null}
      {data && !data.blocked ? (
        <div className="grid gap-3">
          <p className="text-[12.5px] text-muted">Cliente: <b>{c.contact.name}</b> · Hora de la empresa: <b>{tz}</b></p>
          {needsAgenda ? <Alert kind="info">Esta conversación aún no tiene asesor: la cita quedará en una agenda compartida y sin responsable. Los administradores reciben el aviso.</Alert> : null}
          <div className="grid items-start gap-3 sm:grid-cols-3">
            <Field label="Día" error={errors.when}>{(f) => <Input {...f} type="date" min={todayIn(tz)} value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
            <Field label="Hora">{(f) => <Input {...f} type="time" value={time} onChange={(e) => setTime(e.target.value)} />}</Field>
            <Field label="Duración">
              {(f) => (
                <select {...f} value={duration} onChange={(e) => setDuration(Number(e.target.value))} className={selectCls}>
                  {durations.map((d) => <option key={d} value={d}>{d} min</option>)}
                </select>
              )}
            </Field>
          </div>
          <FreeSlots params={date ? { conversationId: c.id, date, durationMinutes: duration, ...(agenda ? { agendaId: agenda } : {}) } : null} tz={tz} time={time} onPick={setTime} />
          {types.length > 0 ? (
            <div className="grid items-start gap-3 sm:grid-cols-2">
              <Field label="Tipo de cita" hint={chosen ? MODALITY_HINT[chosen.modality] : undefined}>
                {(f) => (
                  <select {...f} value={typeId} onChange={(e) => { const t = types.find((x) => x.id === e.target.value); if (t) applyType(t); }} className={selectCls}>
                    {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                )}
              </Field>
              {agendas.length > 0 ? <AgendaField agendas={agendas} value={agenda} onChange={setAgendaId} personal={!needsAgenda} /> : null}
            </div>
          ) : (
            <>
              <KindField value={kind} onChange={setKind} error={errors.kind} />
              {needsAgenda ? <AgendaField agendas={agendas} value={agenda} onChange={setAgendaId} personal={false} /> : null}
            </>
          )}
          <Field label="Notas (opcional)">{(f) => <Input {...f} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} />}</Field>

          <fieldset className="grid gap-2">
            <legend className="text-[13px] font-semibold">Recordatorios por {via} <span className="font-normal text-muted">(hasta {data.max_reminders})</span></legend>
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
            <p className="text-[12px] text-muted" aria-live="polite">{offsets.length === 0 ? 'Sin recordatorios.' : `Elegidos: ${offsets.map(offsetLabel).join(', ')}.`}</p>
          </fieldset>

          <CalendarToggle state={data.calendar.state} value={video ? true : calendarEvent} onChange={setCalendarEvent} locked={video} />
          <VideoCallToggle available={data.video?.available ?? false} value={videoCall} onChange={setVideoCall} />
          <ConfirmationSection enabled={confirmOn} onEnabled={setConfirmOn} text={confirmShown} onText={setConfirmText} video={video} variables={data.confirmation?.variables ?? []} error={errors.confirmation} />
          <label className="flex cursor-pointer items-start gap-3 text-[13.5px]">
            <input type="checkbox" role="switch" className="mt-1" checked={emailOn} onChange={(e) => setEmailOn(e.target.checked)} />
            <span className="grid"><span className="font-semibold">Avisar también por correo</span><span className="text-[12.5px] text-muted">Si el contacto tiene correo en su ficha, le llegan la confirmación, los cambios de hora y los recordatorios elegidos.</span></span>
          </label>

          {needsTemplate && !templatesAvailable ? <Alert kind={errors.template ? 'error' : 'info'}>{NO_TEMPLATES}.</Alert> : null}
          {needsTemplate && templatesAvailable ? (
            <section aria-label="Plantilla para los recordatorios" className="grid gap-2 rounded-xl border border-line p-3">
              <p className="text-[12.5px]">Algún recordatorio saldría <b>después de que se cierre la ventana de 24 h</b> de WhatsApp: solo se puede enviar con una plantilla aprobada.</p>
              <Field label="Plantilla" error={errors.template}>
                {(f) => (
                  <select {...f} value={templateId} onChange={(e) => { setTemplateId(e.target.value); setParams({}); }} className={selectCls}>
                    <option value="">Elige una…</option>
                    {data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.language})</option>)}
                  </select>
                )}
              </Field>
              {template ? (
                <>
                  <p className="rounded-lg bg-surface2 px-3 py-2 text-[12.5px]">{template.body}</p>
                  {template.variables.map((v) => (
                    <Field key={v.id} label={`Valor de {{${v.key}}}`}>{(f) => <Input {...f} value={params[v.id] ?? ''} maxLength={200} onChange={(e) => setParams({ ...params, [v.id]: e.target.value })} />}</Field>
                  ))}
                </>
              ) : null}
              {data.templates.length === 0 ? <p className="text-[12px] text-muted">No hay plantillas aprobadas en esta conexión. Sincronízalas en Configuración › Conexiones.</p> : null}
            </section>
          ) : null}
        </div>
      ) : null}
      {clash && clash.for === asked ? <ClashNotice error={clash.error} tz={tz} busy={create.isPending} forceLabel="Agendar de todos modos" onPick={(d, t) => { setDate(d); setTime(t); }} onForce={() => submit(true)} /> : null}
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        {data && !data.blocked ? <Button variant="primary" loading={create.isPending} onClick={() => submit()}>Agendar</Button> : null}
      </div>
    </Modal>
  );
}
