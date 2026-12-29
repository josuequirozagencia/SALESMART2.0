import { Link } from 'react-router-dom';
import type { UseQueryResult } from '@tanstack/react-query';
import type { TemplateList } from '../../lib/types';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { MODALITY_LABEL } from '../appointments/AppointmentTypeDialog';
import { useAgendaList, type AppointmentTypeList } from '../appointments/useAgendas';
import { defaultWeek, summarizeWeek, validateWeek } from '../sla/hours';
import { HoursEditor } from '../sla/HoursEditor';
import { disqualifying, type Draft, type Edit } from './formDraft';
import { areaCls, checkCls, selectCls, STEP_TITLE } from './parts';
import type { BookingOrder, FormOptions } from './useForms';

const ORDERS: ReadonlyArray<{ value: BookingOrder; label: string; text: string }> = [
  { value: 'form_first', label: 'Primero las preguntas', text: 'Solo quien califica llega a ver el calendario.' },
  { value: 'calendar_first', label: 'Primero el calendario', text: 'Todos ven los horarios; la cita se guarda solo si la persona califica.' },
];
/** Valores iniciales de la plantilla de confirmación, en el orden en que se suelen escribir. */
const STARTERS = ['{{primer_nombre}}', '{{fecha}}', '{{hora}}'];

/** Paso 3 (ADR-104): después de contestar, la persona elige día y hora; aquí se decide qué cita es, de quién son las horas, qué va primero y por dónde sale el enlace. */
export function AgendaStep({ d, edit, options, types, templates, onFields }: { d: Draft; edit: Edit; options: FormOptions | undefined; types: UseQueryResult<AppointmentTypeList>; templates: TemplateList['items']; onFields: () => void }) {
  const agendas = useAgendaList(false).data?.items ?? [];
  const list = types.data?.items ?? [];
  const type = list.find((t) => t.id === d.booking_type);
  const video = type?.modality === 'video';
  const own = agendas.find((a) => a.id === type?.default_agenda_id);
  const advisor = options?.advisors.find((a) => a.id === d.owner_id);
  const channels = options?.channels ?? [];
  const channel = channels.find((c) => c.id === d.booking_channel);
  const sendable = templates.filter((t) => t.sendable);
  const chosen = sendable.find((t) => t.id === d.booking_template);
  const filters = d.fields.map((f) => ({ f, out: disqualifying(f) })).filter((x) => x.out.length > 0);
  const pick = (id: string): void => {
    const t = sendable.find((x) => x.id === id);
    const guess = (key: string, i: number): string => (video && /enlace|link|url/i.test(key) ? '{{enlace_videollamada}}' : (STARTERS[i] ?? (video && i === STARTERS.length ? '{{enlace_videollamada}}' : '')));
    edit({ booking_template: id, booking_params: t ? Object.fromEntries(t.variables.map((v, i) => [v.id, d.booking_params[v.id] ?? guess(v.key, i)])) : {} });
  };
  const variables = `{{primer_nombre}}, {{nombre}}, {{fecha}}, {{hora}}, {{tipo}}${video ? ', {{enlace_videollamada}}' : ''} y {{empresa}}`;
  const linkInTemplate = Object.values(d.booking_params).some((v) => /enlace_videollamada/i.test(v));

  return (
    <div className="grid gap-5">
      <section aria-label="Agendar desde el formulario" className="grid gap-1">
        <label className={checkCls}><input type="checkbox" checked={d.booking} onChange={(e) => edit({ booking: e.target.checked })} />Que la persona agende su cita aquí mismo</label>
        <p className="text-[12.5px] text-muted">Ve un calendario con tus horarios libres, elige uno y la cita queda en tu Agenda.</p>
      </section>
      {!d.booking ? null : types.data && list.length === 0 ? (
        <Alert kind="info">Primero crea un tipo de cita (por ejemplo «Diagnóstico», 30 minutos, videollamada) en <Link to="/settings/appointments" className="font-semibold underline">Configuración › Citas</Link>.</Alert>
      ) : (
        <>
          <section aria-label="Qué se agenda" className="grid gap-3">
            <h2 className={STEP_TITLE}>Qué se agenda</h2>
            <Field label="Tipo de cita" hint={type ? `${MODALITY_LABEL[type.modality]} de ${type.duration_minutes} minutos. Se agenda con ${type.min_notice_minutes >= 60 ? `${Math.round(type.min_notice_minutes / 60)} h` : `${type.min_notice_minutes} min`} de anticipación como mínimo y hasta ${type.horizon_days} días adelante.` : 'Define la duración y si es videollamada.'}>
              {(p) => (
                <select {...p} className={selectCls} value={d.booking_type} onChange={(e) => edit({ booking_type: e.target.value })}>
                  <option value="">Elige un tipo de cita</option>
                  {d.booking_type && types.data && !type ? <option value={d.booking_type}>Un tipo de cita archivado</option> : null}
                  {list.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              )}
            </Field>
            <Field label="Horarios de" hint="Una hora ocupada por otra cita de esta agenda no se ofrece.">
              {(p) => (
                <select {...p} className={selectCls} value={d.booking_agenda} onChange={(e) => edit({ booking_agenda: e.target.value })}>
                  <option value="">{own ? `La agenda del tipo de cita: ${own.name}` : advisor ? `El asesor del formulario: ${advisor.name}` : 'Elige una agenda'}</option>
                  {d.booking_agenda && !agendas.some((a) => a.id === d.booking_agenda) ? <option value={d.booking_agenda}>Una agenda archivada</option> : null}
                  {agendas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              )}
            </Field>
            {type && !d.booking_agenda && !own && !advisor ? <Alert kind="info">Falta decir de quién son los horarios: elige una agenda, o un asesor en el paso Destino. Las agendas se crean en <Link to="/settings/appointments" className="font-semibold underline">Configuración › Citas</Link>.</Alert> : null}
          </section>

          <section aria-label="Horarios para agendar" className="grid gap-2">
            <h2 className={STEP_TITLE}>Horarios para agendar</h2>
            <div role="radiogroup" aria-label="Horarios para agendar" className="grid gap-2 min-[560px]:grid-cols-2">
              {[
                { own: false, label: 'Las horas de atención', text: 'Las que ya tiene la agenda o el asesor.' },
                { own: true, label: 'Solo los horarios que yo elija', text: 'Días y horas propios de este formulario.' },
              ].map((o) => {
                const on = (d.booking_days !== null) === o.own;
                return (
                  <button key={o.label} type="button" role="radio" aria-checked={on} onClick={() => (on ? undefined : edit({ booking_days: o.own ? defaultWeek() : null }))} className={`grid content-start gap-1 rounded-xl border p-3 text-left ${on ? 'border-accent bg-accent-soft' : 'border-line bg-surface'}`}>
                    <span className={`text-[13.5px] font-semibold ${on ? 'text-accent' : ''}`}>{o.label}</span>
                    <span className="text-[12.5px]">{o.text}</span>
                  </button>
                );
              })}
            </div>
            {d.booking_days ? (
              <>
                <HoursEditor value={d.booking_days} onChange={(booking_days) => edit({ booking_days })} />
                <p className="text-[12.5px] text-muted">{validateWeek(d.booking_days) === null ? `Se agenda: ${summarizeWeek(d.booking_days)}. ` : ''}Los feriados y las horas ya ocupadas no se ofrecen.</p>
              </>
            ) : null}
          </section>

          <section aria-label="Qué se muestra primero" className="grid gap-2">
            <h2 className={STEP_TITLE}>Qué se muestra primero</h2>
            <div role="radiogroup" aria-label="Qué se muestra primero" className="grid gap-2 min-[560px]:grid-cols-2">
              {ORDERS.map((o) => (
                <button key={o.value} type="button" role="radio" aria-checked={d.booking_order === o.value} onClick={() => edit({ booking_order: o.value })} className={`grid content-start gap-1 rounded-xl border p-3 text-left ${d.booking_order === o.value ? 'border-accent bg-accent-soft' : 'border-line bg-surface'}`}>
                  <span className={`text-[13.5px] font-semibold ${d.booking_order === o.value ? 'text-accent' : ''}`}>{o.label}</span>
                  <span className="text-[12.5px]">{o.text}</span>
                </button>
              ))}
            </div>
          </section>

          <section aria-label="Filtro" className="grid gap-3">
            <h2 className={STEP_TITLE}>Quién puede agendar</h2>
            {filters.length === 0 ? <p className="text-[13px] text-muted">Por ahora, cualquiera que llene el formulario. Para filtrar, abre una pregunta de selección en Campos y marca las respuestas que no califican.</p> : (
              <ul aria-label="Respuestas que no califican" className="grid gap-1 text-[13px]">{filters.map(({ f, out }) => <li key={f.uid} className="break-words"><b>{f.label}</b>: no agenda quien responde {out.map((o) => `«${o}»`).join(', ')}.</li>)}</ul>
            )}
            <div><Button className="!px-3 !py-1.5 !text-[12.5px] max-md:min-h-11" onClick={onFields}>{filters.length === 0 ? 'Elegir en Campos' : 'Cambiar en Campos'}</Button></div>
            <Field label="Mensaje para quien no califica" required hint="Lo ve en lugar del calendario. Sus datos igual quedan en tus contactos.">{(p) => <textarea {...p} className={areaCls} value={d.disqualified_message} maxLength={300} onChange={(e) => edit({ disqualified_message: e.target.value })} />}</Field>
          </section>

          <section aria-label="Enlace de la reunión" className="grid gap-3">
            <h2 className={STEP_TITLE}>{video ? 'Enlace de la reunión' : 'Confirmación de la cita'}</h2>
            {video && options && !options.google_connected ? <Alert kind="info">Google Calendar no está conectado: las citas se agendan, pero sin enlace de Meet. Conéctalo en <Link to="/settings/calendar" className="font-semibold underline">Configuración › Google Calendar</Link>.</Alert> : null}
            <p className="text-[13px] text-muted">{video ? 'La sala de Google Meet se crea sola y la persona ve el enlace apenas agenda. También se lo puedes enviar por WhatsApp.' : type ? 'Este tipo de cita no es una videollamada, así que no lleva enlace de Google Meet.' : 'Si la cita es una videollamada, el enlace de Google Meet se crea solo.'}</p>
            <Field label="Enviar la confirmación por WhatsApp">
              {(p) => (
                <select {...p} className={selectCls} value={d.booking_channel} onChange={(e) => edit({ booking_channel: e.target.value, booking_template: '', booking_params: {} })}>
                  <option value="">No enviar por WhatsApp</option>
                  {d.booking_channel && options && !channel ? <option value={d.booking_channel}>Una conexión que ya no está activa</option> : null}
                  {channels.map((c) => <option key={c.id} value={c.id}>{c.name}{c.kind === 'qr' ? ' (QR)' : ''}</option>)}
                </select>
              )}
            </Field>
            {channel?.kind === 'qr' ? <p className="text-[12.5px] text-muted">Sale el mensaje de confirmación del tipo de cita{video ? ', con el enlace' : ''}. Lo cambias en <Link to="/settings/appointments" className="font-semibold text-accent underline">Configuración › Citas</Link>.</p> : null}
            {channel?.kind === 'official' ? (
              <Field label="Plantilla de confirmación" hint="La persona todavía no te ha escrito, así que WhatsApp pide una plantilla aprobada por Meta.">
                {(p) => <select {...p} className={selectCls} value={d.booking_template} onChange={(e) => pick(e.target.value)}><option value="">Elige una plantilla</option>{sendable.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.language})</option>)}</select>}
              </Field>
            ) : null}
            {channel?.kind === 'official' && chosen ? (
              <div className="grid gap-2 rounded-xl border border-line p-3">
                <p className="text-[12.5px]"><b>Texto:</b> {chosen.body}</p>
                {chosen.variables.map((v) => (
                  <Field key={v.id} label={`Variable «${v.key}»${v.part === 'header' ? ' (encabezado)' : v.part === 'button' ? ' (botón)' : ''}`} hint={`Puedes usar ${variables}.${v.example ? ` Ejemplo de Meta: ${v.example}` : ''}`}>
                    {(p) => <Input {...p} value={d.booking_params[v.id] ?? ''} maxLength={200} onChange={(e) => edit({ booking_params: { ...d.booking_params, [v.id]: e.target.value } })} />}
                  </Field>
                ))}
                {video && !linkInTemplate ? <Alert kind="info">Ninguna variable lleva el enlace: el mensaje saldrá sin él. Escribe {'{{enlace_videollamada}}'} en una de ellas o usa otra plantilla.</Alert> : null}
              </div>
            ) : null}
            {d.booking_channel && d.follow_channel ? <p className="text-[12.5px] text-muted">En Seguimiento también tienes un primer mensaje: quien agende recibirá los dos.</p> : null}
          </section>
        </>
      )}
    </div>
  );
}
