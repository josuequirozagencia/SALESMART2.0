import { wantsText } from '../../lib/qualification';
import { useMemo, useState } from 'react';
import { Icon } from '../../ui/Icon';
import { Link } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import type { AppNotification, Me } from '../../lib/types';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { useMarkAllNotificationsRead, useMarkNotificationRead, useNotifications, useUnreadNotifications } from './useNotifications';

/** Lo que dice cada alerta de salud de una conexión (v19 B1); el detalle y el botón de reintentar están en Configuración › Conexiones. */
const CONNECTION_TEXT = {
  lag: 'los mensajes llegan con mucho retraso desde WhatsApp.',
  silent: 'lleva horas sin recibir ningún aviso en horario laboral; puede haberse cortado.',
  failed: 'hay avisos que no se pudieron procesar; puedes reintentarlos.',
  backlog: 'los avisos se están procesando con retraso.',
  token_rejected: 'Meta rechazó su token y no salen mensajes. Pega un token permanente nuevo.',
} as const;

/** Qué dice un aviso de una cita (V28): sin asesor y choque van a la administración; asignada y cambiada, a quien la atiende. */
function appointmentText(n: AppNotification): string {
  const a = n.appointment;
  const what = a ? `con ${a.contact.name} · ${a.kind} · ${shortDateTime(a.starts_at)}` : '';
  if (n.type === 'appointment_unassigned') return `Cita sin asesor ${what}`.trim();
  if (n.type === 'appointment_assigned') return `${n.actor ? `${n.actor.name} te asignó una cita` : 'Te asignaron una cita'} ${what}`.trim();
  if (n.type === 'appointment_changed') return `Cambió una de tus citas ${what}`.trim();
  return `Dos citas a la misma hora: revisa la cita ${what}`.trim();
}

/** Qué dice un aviso: una mención en una nota, «te asignaron una tarea» o «tu tarea vence / venció» (F1 y F2, ADR-57 y ADR-58). */
function textOf(n: AppNotification): string {
  if (n.type.startsWith('appointment_')) return appointmentText(n);
  // v13 S4.2: «Nueva venta: {vendedor} · {monto} · {contacto}»
  if (n.type === 'sale_created') {
    const s = n.sale;
    if (!s) return 'Nueva venta registrada';
    return `Nueva venta: ${s.seller?.name ?? 'Sin vendedor'} · ${new Intl.NumberFormat('es-EC', { style: 'currency', currency: s.currency }).format(Number(s.amount))} · ${s.contact.name}`;
  }
  if (n.type === 'connection_health') return `Conexión «${n.connection?.name ?? 'de WhatsApp'}»: ${CONNECTION_TEXT[n.connection?.reason ?? 'failed']}`;
  if (n.type === 'meta_events_stuck') return 'Hay eventos para Meta que no están saliendo. Revísalos antes de que cumplan 7 días: después Meta ya no los acepta.';
  if (n.type === 'calendar_reconnect') return 'Google Calendar necesita que lo vuelvas a conectar. Las citas nuevas esperan hasta entonces para salir hacia Google.';
  if (n.type === 'follow_up_replied') return `${n.conversation?.contact.name ?? 'Un contacto'} respondió a tu seguimiento con IA`;
  if (n.type === 'contact_qualified') return `Prospecto calificado: ${n.conversation?.contact.name ?? 'un contacto'}${n.qualification ? ` · ${n.qualification.interest} (quiere ${wantsText(n.qualification)})` : ''}`;
  if (n.type === 'task_assigned') return n.actor ? `${n.actor.name} te asignó la tarea «${n.task?.title ?? 'sin título'}»` : `Se te asignó la tarea «${n.task?.title ?? 'sin título'}»`;
  if (n.type === 'task_due') {
    const due = n.task?.due_at ?? null;
    const past = due !== null && new Date(due).getTime() <= Date.now();
    return `La tarea «${n.task?.title ?? 'sin título'}» ${past ? 'venció' : 'vence'}${due ? ` ${shortDateTime(due)}` : ''}`;
  }
  return `${n.actor?.name ?? 'Alguien'} te mencionó en una nota de la conversación con ${n.conversation?.contact.name ?? 'un contacto'}`;
}

/** A dónde lleva un aviso: la conversación de una mención, la cita (se abre en la «Agenda») o la tarea (se abre en «Tareas»). */
const hrefOf = (n: AppNotification): string => (n.type.startsWith('appointment_') ? `/agenda?appointment=${n.appointment?.id ?? ''}` : n.type === 'mention' || n.type === 'follow_up_replied' || n.type === 'contact_qualified' ? `/inbox/${n.conversation?.id ?? ''}` : n.type === 'calendar_reconnect' ? '/settings/calendar' : n.type === 'meta_events_stuck' ? '/settings/meta' : n.type === 'connection_health' ? '/settings/connections' : n.type === 'sale_created' ? '/sales' : `/tasks?task=${n.task?.id ?? ''}`);

function Item({ n, canMark, onOpen }: { n: AppNotification; canMark: boolean; onOpen: () => void }) {
  const mark = useMarkNotificationRead();
  const unread = n.read_at === null;
  return (
    <li className={`rounded-xl border px-3 py-2.5 text-[13px] ${unread ? 'border-accent bg-accent-soft' : 'border-line bg-surface'}`}>
      <Link
        to={hrefOf(n)}
        onClick={() => { if (unread && canMark) mark.mutate(n.id); onOpen(); }}
        className="grid gap-0.5 focus-visible:outline-none"
      >
        <span className="flex items-start justify-between gap-2">
          <b className={unread ? '' : 'font-semibold'}>{textOf(n)}</b>
          {unread ? <span role="img" aria-label="Sin leer" className="mt-1 size-2 shrink-0 rounded-full bg-accent" /> : null}
        </span>
        {n.excerpt ? <span className="line-clamp-2 whitespace-pre-wrap text-muted">{n.excerpt}</span> : null}
        <time dateTime={n.created_at} className="text-[11.5px] text-muted">{shortDateTime(n.created_at)}</time>
      </Link>
    </li>
  );
}

function Panel({ canMark, onClose }: { canMark: boolean; onClose: () => void }) {
  const q = useNotifications(true);
  const all = useMarkAllNotificationsRead();
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const unread = q.data?.pages[0]?.unread ?? 0;
  return (
    <Modal title="Avisos" onClose={onClose} wide>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-muted">{unread > 0 ? `${unread} sin leer` : 'Estás al día.'}</p>
        {canMark && unread > 0 ? <Button className="!px-3 !py-1 !text-[12.5px]" loading={all.isPending} onClick={() => all.mutate()}>Marcar todo como leído</Button> : null}
      </div>
      {all.isError ? <Alert>{friendlyError(all.error, 'No pudimos marcar los avisos como leídos.')}</Alert> : null}
      {q.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando avisos" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar los avisos.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess && items.length === 0 ? <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-[13px] text-muted">Todavía no tienes avisos. Aquí aparecerá cuando alguien te mencione con «@» en una nota, te asignen una tarea o una cita, una tarea tuya esté por vencer o —si administras la empresa— alguien registre una venta.</p> : null}
      {items.length > 0 ? <ul aria-label="Avisos" className="grid max-h-[55vh] gap-1.5 overflow-y-auto">{items.map((n) => <Item key={n.id} n={n} canMark={canMark} onOpen={onClose} />)}</ul> : null}
      {q.hasNextPage ? <div className="grid place-items-center"><Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Cargar más</Button></div> : null}
      <div className="flex justify-end"><Button onClick={onClose}>Cerrar</Button></div>
    </Modal>
  );
}

/**
 * Campana de avisos del menú lateral (F1, ADR-57; F2, ADR-58): el contador de lo que no se ha leído y un panel con los avisos (menciones «@» en notas y avisos de tareas). Si la persona no puede ver avisos
 * (permiso o error), no se muestra. «Ver como» y el acceso de solo lectura ven los avisos pero no los pueden marcar como leídos (el servidor lo rechazaría).
 */
export function NotificationsBell({ me }: { me: Me }) {
  const unread = useUnreadNotifications();
  const [open, setOpen] = useState(false);
  if (unread === null) return null;
  const canMark = !me.read_only && !me.viewing_as;
  return (
    <>
      <button
        type="button"
        aria-label={unread > 0 ? `Avisos (${unread} sin leer)` : 'Avisos'}
        title="Avisos"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className="relative grid size-11 place-items-center rounded-full text-muted transition-colors hover:bg-surface2 hover:text-fg md:size-10"
      >
        <Icon name="bell" size={20} />
        {unread > 0 ? <span aria-hidden="true" className="absolute right-0.5 top-0.5 grid min-w-[18px] place-items-center rounded-full bg-crit px-1 text-[11px] font-bold leading-[18px] text-white">{unread > 99 ? '99+' : unread}</span> : null}
      </button>
      {open ? <Panel canMark={canMark} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
