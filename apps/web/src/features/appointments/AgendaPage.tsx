import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { ApiError } from '../../lib/api';
import { ClashNotice, FreeSlots, isClash } from './Availability';
import { friendlyError } from '../../lib/errors';
import { useSession } from '../../lib/session';
import { useNow } from '../../lib/useNow';
import { addDays, dateTimeIn, dayLabel, isoToZoned, timeIn, todayIn, zonedToIso } from '../../lib/zone';
import { Alert, Button, Field, Input, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { Pill, type PillKind } from '../../ui/Pill';
import { useCalendarConnection } from '../calendar/useCalendar';
import { CalendarMark } from './CalendarToggle';
import { ConfirmationNote, VideoCallBlock } from './VideoCallSection';
import { AiOriginPills } from './AiOriginPills';
import { AgendaCalendar, periodLabel, shiftMonth, visibleDays, type AgendaView } from './AgendaCalendar';
import { offsetLabel, useAgenda, useAppointment, useCancelAppointment, useCompleteAppointment, useRetryVideo, useUpdateAppointment, type AgendaFilters, type Appointment, type AppointmentEmail, type Reminder } from './useAppointments';
import { PAGE_TITLE } from '../../ui/PageHeader';

const SMALL = '!px-3 !py-1.5 !text-[12.5px]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<Appointment['status'], { label: string; kind: PillKind }> = { scheduled: { label: 'Agendada', kind: 'info' }, completed: { label: 'Completada', kind: 'ok' }, cancelled: { label: 'Cancelada', kind: 'crit' } };
const REMINDER_STATUS: Record<Reminder['status'], { label: string; kind: PillKind }> = {
  scheduled: { label: 'Programado', kind: 'muted' },
  sent: { label: 'Enviado', kind: 'ok' },
  skipped: { label: 'No se envió', kind: 'warn' },
  failed: { label: 'Falló', kind: 'crit' },
  cancelled: { label: 'Cancelado', kind: 'muted' },
};
const REASON: Record<string, string> = {
  no_email: 'el cliente no tiene correo',
  consent_revoked: 'el cliente pidió no ser contactado',
  contact_deleted: 'el contacto se eliminó',
  too_late: 'ya no llegaba a tiempo',
  send_failed: 'el servicio de correo no lo aceptó',
  window_closed: 'la ventana de 24 h estaba cerrada y no hay plantilla',
  template_unavailable: 'la plantilla ya no está disponible',
  late: 'se atrasó más de 30 minutos',
  expired: 'la cita ya había empezado',
  channel_off: 'la conexión de WhatsApp está desactivada',
  appointment_closed: 'la cita ya estaba cerrada',
  no_conversation: 'la cita no tiene conversación',
  rescheduled: 'se reprogramó la cita',
  appointment_cancelled: 'se canceló la cita',
  appointment_completed: 'la cita se completó',
  error: 'error inesperado',
};
const DELIVERY: Record<string, string> = { queued: 'en cola', sent: 'enviado', delivered: 'entregado', read: 'leído', failed: 'no se entregó' };

const BANNER_LINK = 'inline-flex items-center rounded-[10px] border border-line px-3 py-1 text-[12.5px] font-semibold hover:bg-surface2';

/**
 * Aviso del calendario de Google según la conexión REAL de la empresa. Solo lo ve quien puede administrar conexiones (la API de la conexión es del administrador);
 * el asesor no ve nada. Mientras carga o si no se pudo consultar, no se muestra nada (no se afirma «no conectado» sin saberlo).
 */
function CalendarBanner() {
  const q = useCalendarConnection();
  const c = q.data;
  if (!c) return null;
  const link = (text: string) => <Link to="/settings/calendar" className={BANNER_LINK}>{text}</Link>;
  if (c.status === 'connected') {
    return <Alert kind="ok"><span className="flex flex-wrap items-center gap-x-3 gap-y-1">Conectado a Google Calendar{c.calendar_name ? ` · ${c.calendar_name}` : ''}. Las citas con el interruptor encendido se envían solas.{link('Ver conexión')}</span></Alert>;
  }
  if (c.status === 'needs_reconnect') {
    return <Alert kind="error"><span className="flex flex-wrap items-center gap-x-3 gap-y-1">Google Calendar necesita volver a conectarse: las citas nuevas no se envían hasta entonces.{link('Reconectar')}</span></Alert>;
  }
  if (c.status === 'pending_calendar') {
    return <Alert kind="info"><span className="flex flex-wrap items-center gap-x-3 gap-y-1">Falta elegir el calendario de Google donde se guardarán las citas.{link('Elegir calendario')}</span></Alert>;
  }
  return <Alert kind="info"><span className="flex flex-wrap items-center gap-x-3 gap-y-1">Aún no hay ningún calendario conectado.{link('Conectar calendario')}</span></Alert>;
}

/** Cita abierta: recordatorios con su estado de entrega, reprogramar, cancelar (con motivo) o completar. */
function AppointmentDetail({ id, tz, onClose }: { id: string; tz: string; onClose: () => void }) {
  const q = useAppointment(id);
  const now = useNow(30_000);
  const update = useUpdateAppointment(id);
  const cancel = useCancelAppointment(id);
  const complete = useCompleteAppointment(id);
  const retryVideo = useRetryVideo(id);
  const [panel, setPanel] = useState<'' | 'reschedule' | 'cancel'>('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [clash, setClash] = useState<{ error: ApiError; for: string }>();
  const asked = `${date}|${time}`;
  const a = q.data;
  const fail = (e: unknown) => setError(friendlyError(e, 'No se pudo completar la acción'));

  const openReschedule = (): void => {
    if (!a) return;
    const z = isoToZoned(a.starts_at, tz);
    setDate(z.date);
    setTime(z.time);
    setPanel('reschedule');
    setError(undefined);
    setNotice(undefined);
  };
  const saveReschedule = (force = false): void => {
    const iso = date && time ? zonedToIso(date, time, tz) : null;
    if (!iso) return setError('Elige el día y la hora');
    if (Date.parse(iso) < now - 60_000) return setError('La cita debe ser en el futuro');
    setError(undefined);
    setClash(undefined);
    update.mutate({ starts_at: iso, ...(force ? { force: true } : {}) }, { onSuccess: () => { setPanel(''); setNotice('Cita reprogramada: los recordatorios se rehicieron con la hora nueva'); }, onError: (e) => (isClash(e) ? setClash({ error: e, for: asked }) : fail(e)) });
  };
  const saveCancel = (): void => {
    if (reason.trim() === '') return setError('Escribe el motivo');
    setError(undefined);
    cancel.mutate(reason.trim(), { onSuccess: () => { setPanel(''); setReason(''); setNotice('Cita cancelada'); }, onError: fail });
  };

  return (
    <Modal title="Cita" onClose={onClose} wide>
      {q.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando la cita" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No se pudo cargar la cita')}</Alert> : null}
      {a ? (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <b className="text-[15px]">{a.contact.name}</b>
              <p className="text-[12.5px] text-muted">{a.kind}{a.agenda ? ` · ${a.agenda.name}` : ''} · {dateTimeIn(a.starts_at, tz)} · {a.duration_minutes} min · {a.owner?.name ?? 'Sin asesor'}</p>
            </div>
            <span className="flex flex-wrap items-center gap-1.5">{a.status === 'scheduled' || a.status === 'completed' ? <CalendarMark calendar={a.calendar} /> : null}<AiOriginPills appointment={a} /><Pill kind={STATUS[a.status].kind}>{STATUS[a.status].label}</Pill></span>
          </div>
          {a.notes ? <p className="text-[13px]">Notas: {a.notes}</p> : null}
          {a.status === 'cancelled' ? <Alert>Cancelada: {a.cancel_reason}</Alert> : null}
          <VideoCallBlock appointment={a} canEdit={a.can.edit} retrying={retryVideo.isPending} onRetry={() => retryVideo.mutate(undefined, { onError: fail })} />
          <ConfirmationNote appointment={a} />

          <section aria-label="Recordatorios" className="grid gap-1">
            <span className="text-[13px] font-semibold">Recordatorios</span>
            {a.reminders.length === 0 ? <p className="text-[12.5px] text-muted">Esta cita no tiene recordatorios.</p> : (
              <ul className="grid gap-1">
                {a.reminders.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-1.5 text-[13px]">
                    <span>{offsetLabel(r.offset_minutes)} <span className="text-muted">· {dateTimeIn(r.send_at, tz)}{r.via ? ` · ${r.via === 'template' ? 'plantilla' : 'texto'}` : ''}</span></span>
                    <span className="flex items-center gap-2">
                      {r.delivery ? <span className="text-[12px] text-muted">{DELIVERY[r.delivery] ?? r.delivery}</span> : null}
                      <Pill kind={REMINDER_STATUS[r.status].kind}>{REMINDER_STATUS[r.status].label}</Pill>
                      {r.reason && r.status !== 'sent' ? <span className="text-[12px] text-muted">({REASON[r.reason] ?? r.reason})</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {a.reminder_template ? <p className="text-[12px] text-muted">Plantilla para los que salgan con la ventana de 24 h cerrada: {a.reminder_template.name}</p> : null}
          </section>

          <EmailList appointment={a} tz={tz} />

          {a.status === 'scheduled' && a.can.edit && a.calendar ? (
            <section aria-label="Google Calendar" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line p-3">
              <span className="text-[13px]">{a.calendar.enabled ? 'Esta cita se envía al Google Calendar de la empresa.' : 'Esta cita no se envía a Google Calendar.'}</span>
              <Button className={SMALL} loading={update.isPending} onClick={() => update.mutate({ calendar_event: !a.calendar!.enabled }, { onSuccess: () => setNotice(a.calendar!.enabled ? 'Se quitará de Google Calendar' : 'Se enviará a Google Calendar'), onError: fail })}>
                {a.calendar.enabled ? 'Quitar de Google Calendar' : 'Enviar a Google Calendar'}
              </Button>
            </section>
          ) : null}

          {panel === 'reschedule' ? (
            <section aria-label="Reprogramar" className="grid gap-2 rounded-xl border border-line p-3">
              <b className="text-[13.5px]">Reprogramar</b>
              <div className="grid items-start gap-2 sm:grid-cols-2">
                <Field label="Día">{(f) => <Input {...f} type="date" value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
                <Field label="Hora">{(f) => <Input {...f} type="time" value={time} onChange={(e) => setTime(e.target.value)} />}</Field>
              </div>
              <FreeSlots params={date ? { appointmentId: a.id, date, durationMinutes: a.duration_minutes } : null} tz={tz} time={time} onPick={setTime} />
              {clash && clash.for === asked ? <ClashNotice error={clash.error} tz={tz} busy={update.isPending} forceLabel="Reprogramar de todos modos" onPick={(d, t) => { setDate(d); setTime(t); }} onForce={() => saveReschedule(true)} /> : null}
              <div className="flex justify-end gap-2">
                <Button className={SMALL} onClick={() => { setPanel(''); setError(undefined); }}>Cancelar</Button>
                <Button variant="primary" className={SMALL} loading={update.isPending} onClick={() => saveReschedule()}>Guardar nueva hora</Button>
              </div>
            </section>
          ) : null}
          {panel === 'cancel' ? (
            <section aria-label="Cancelar cita" className="grid gap-2 rounded-xl border border-line p-3">
              <b className="text-[13.5px]">Cancelar la cita</b>
              <Field label="Motivo">{(f) => <Input {...f} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}</Field>
              <div className="flex justify-end gap-2">
                <Button className={SMALL} onClick={() => { setPanel(''); setError(undefined); }}>Volver</Button>
                <Button variant="danger" className={SMALL} loading={cancel.isPending} onClick={saveCancel}>Cancelar cita</Button>
              </div>
            </section>
          ) : null}
          {error ? <Alert>{error}</Alert> : null}
          {notice ? <Alert kind="ok">{notice}</Alert> : null}

          {panel === '' && a.status === 'scheduled' ? (
            <div className="flex flex-wrap justify-end gap-2">
              {a.can.edit ? <Button className={SMALL} onClick={openReschedule}>Reprogramar</Button> : null}
              {a.can.complete ? <Button className={SMALL} loading={complete.isPending} onClick={() => { setError(undefined); complete.mutate(undefined, { onSuccess: () => setNotice('Cita completada'), onError: fail }); }}>Marcar completada</Button> : null}
              {a.can.cancel ? <Button variant="danger" className={SMALL} onClick={() => { setPanel('cancel'); setError(undefined); setNotice(undefined); }}>Cancelar cita</Button> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="flex justify-end"><Button onClick={onClose}>Cerrar</Button></div>
    </Modal>
  );
}

/**
 * Agenda (M6.3, F13; calendario en M5.8): SIEMPRE un calendario, en vista de mes o de semana, con las citas en la HORA DE LA EMPRESA. El asesor ve las suyas; quien ve todo
 * (administrador) las de la empresa y puede filtrar por persona. Pulsar un día muestra sus citas debajo; abrir una cita muestra sus recordatorios con el estado de entrega y
 * deja reprogramar, cancelar o completar. Si la empresa no tiene un calendario externo conectado, un aviso lo dice y lleva a las conexiones.
 */
export function AgendaPage() {
  const { state } = useSession();
  const [view, setView] = useState<AgendaView>('month');
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<string>();
  const [owner, setOwner] = useState('');
  const [open, setOpen] = useState<string>();
  // Un aviso de la campana o del navegador enlaza a una cita concreta: `/agenda?appointment=<id>`
  const [search, setSearch] = useSearchParams();
  const linked = search.get('appointment') ?? '';
  const shown = open ?? (UUID.test(linked) ? linked : undefined);
  const closeDetail = (): void => {
    setOpen(undefined);
    if (search.has('appointment')) setSearch((p) => { p.delete('appointment'); return p; }, { replace: true });
  };
  // La zona se conoce con la primera respuesta; antes se usa la del navegador solo para armar el primer rango
  const [tzGuess] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const first = useAgenda(useAgendaRange(tzGuess, view, offset).range);
  const tz = first.data?.timezone ?? tzGuess;
  const { range, anchor, today } = useAgendaRange(tz, view, offset);
  const real = useAgenda(range);
  const data = real.data ?? first.data;
  const showOwner = state.status === 'authed' && state.me.role !== 'advisor';
  const people = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of data?.items ?? []) if (a.owner) m.set(a.owner.id, a.owner.name);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [data]);
  const items = useMemo(() => (data?.items ?? []).filter((a) => !owner || a.owner?.id === owner), [data, owner]);
  const selected = picked ?? (visibleDays(view, anchor).includes(today) ? today : anchor);
  const ofDay = items.filter((a) => isoToZoned(a.starts_at, tz).date === selected).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const go = (n: number): void => { setOffset(offset + n); setPicked(undefined); };
  const changeView = (v: AgendaView): void => { setView(v); setOffset(0); setPicked(undefined); };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className={PAGE_TITLE}>Agenda</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Vista del calendario" className="flex gap-1">
            {(['month', 'week'] as const).map((v) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => changeView(v)} className={`rounded-full border px-3 py-1 text-[12.5px] font-semibold ${view === v ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted hover:text-fg'}`}>{v === 'month' ? 'Mes' : 'Semana'}</button>
            ))}
          </div>
          <Button className={SMALL} aria-label={view === 'month' ? 'Mes anterior' : 'Semana anterior'} onClick={() => go(-1)}>←</Button>
          <span className="min-w-[10ch] text-center text-[13px] font-semibold capitalize" aria-live="polite">{periodLabel(view, anchor)}</span>
          <Button className={SMALL} aria-label={view === 'month' ? 'Mes siguiente' : 'Semana siguiente'} onClick={() => go(1)}>→</Button>
          {offset !== 0 || picked ? <Button className={SMALL} onClick={() => { setOffset(0); setPicked(undefined); }}>Hoy</Button> : null}
        </div>
      </div>
      {showOwner ? <CalendarBanner /> : null}
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-[12px] text-muted">Hora de la empresa: {tz}</p>
        {showOwner && people.length > 0 ? (
          <label className="flex items-center gap-2 text-[12.5px] text-muted">
            Persona
            <select value={owner} onChange={(e) => setOwner(e.target.value)} className="rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[13px] text-fg">
              <option value="">Todas</option>
              {people.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {(first.isPending && !data) ? <div className="grid place-items-center py-10 text-muted"><Spinner label="Cargando la agenda" /></div> : null}
      {first.isError ? <Alert>{friendlyError(first.error, 'No se pudo cargar la agenda')}</Alert> : null}
      <AgendaCalendar view={view} anchor={anchor} today={today} tz={tz} items={items} selected={selected} onSelect={setPicked} onOpen={setOpen} />
      <section aria-label={`Citas del ${dayLabel(selected)}`} className="grid gap-2">
        <h2 className="text-[13px] font-semibold capitalize">{dayLabel(selected)}</h2>
        {data && ofDay.length === 0 ? <p className="py-4 text-[13.5px] text-muted">No hay citas este día. Se agendan desde una conversación, con «Agendar».</p> : null}
        <ul className="grid gap-2">
          {ofDay.map((a) => (
            <li key={a.id}>
              <button type="button" aria-label={`Abrir la cita de ${a.contact.name}`} onClick={() => setOpen(a.id)} className={`grid w-full gap-1 rounded-xl border border-line bg-surface px-4 py-3 text-left hover:bg-surface2 ${a.status === 'cancelled' ? 'opacity-60' : ''}`}>
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <b className="text-[14px]"><span className="font-mono">{timeIn(a.starts_at, tz)}</span> · {a.contact.name}</b>
                  <span className="flex flex-wrap items-center gap-1.5"><AiOriginPills appointment={a} /><Pill kind={STATUS[a.status].kind}>{STATUS[a.status].label}</Pill></span>
                </span>
                <span className="text-[12.5px] text-muted">{a.kind}{a.agenda ? ` · ${a.agenda.name}` : ''} · {a.duration_minutes} min{showOwner ? ` · ${a.owner?.name ?? 'Sin asesor'}` : ''}{a.reminders.length > 0 ? ` · ${a.reminders.filter((r) => r.status === 'sent').length}/${a.reminders.length} recordatorios enviados` : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      {shown ? <AppointmentDetail key={shown} id={shown} tz={tz} onClose={closeDetail} /> : null}
    </div>
  );
}

/**
 * El periodo que se pinta (mes de 6 semanas o semana) `offset` pasos desde hoy, en la zona de la empresa, y el rango de la consulta: desde las 00:00 del primer día visible
 * hasta las 00:00 del día siguiente al último (42 días como máximo, dentro del tope de 62 del servidor).
 */
function useAgendaRange(tz: string, view: AgendaView, offset: number): { range: AgendaFilters; anchor: string; today: string } {
  return useMemo(() => {
    const today = todayIn(tz);
    const anchor = view === 'month' ? shiftMonth(today, offset) : addDays(today, offset * 7);
    const days = visibleDays(view, anchor);
    const from = zonedToIso(days[0]!, '00:00', tz) ?? new Date().toISOString();
    const to = zonedToIso(addDays(days[days.length - 1]!, 1), '00:00', tz) ?? new Date(Date.parse(from) + days.length * 86_400_000).toISOString();
    return { range: { from, to }, anchor, today };
  }, [tz, view, offset]);
}

const EMAIL_LABEL: Record<AppointmentEmail['kind'], string> = { confirmation: 'Confirmación', rescheduled: 'Aviso de cambio de hora', reminder: 'Recordatorio' };

/** Los correos al cliente de esta cita (ADR-106). Lo cancelado por reprogramar no se muestra: ya hay uno nuevo en su lugar. */
function EmailList({ appointment: a, tz }: { appointment: Appointment; tz: string }) {
  const emails = (a.emails ?? []).filter((e) => !(e.status === 'cancelled' && e.reason === 'rescheduled'));
  if (emails.length === 0) return null;
  return (
    <section aria-label="Correos al cliente" className="grid gap-1">
      <span className="text-[13px] font-semibold">Correos al cliente</span>
      <ul className="grid gap-1">
        {emails.map((e) => (
          <li key={`${e.kind}-${e.offset_minutes ?? 0}-${e.send_at}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-1.5 text-[13px]">
            <span>{EMAIL_LABEL[e.kind]}{e.offset_minutes !== null ? `: ${offsetLabel(e.offset_minutes)}` : ''} <span className="text-muted">· {dateTimeIn(e.send_at, tz)}</span></span>
            <span className="flex items-center gap-2">
              <Pill kind={REMINDER_STATUS[e.status].kind}>{REMINDER_STATUS[e.status].label}</Pill>
              {e.reason && e.status !== 'sent' ? <span className="text-[12px] text-muted">({REASON[e.reason] ?? e.reason})</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
