import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { SettingsNav } from '../app/SettingsNav';
import { useQueues } from '../queues/useQueues';
import { summarizeWeek } from '../sla/hours';
import { AgendaDialog } from './AgendaDialog';
import { AppointmentTypeDialog, MODALITY_LABEL, minutesLabel } from './AppointmentTypeDialog';
import { useAgendaList, useArchiveAgenda, useArchiveType, useTypeList, type Agenda, type AppointmentType } from './useAgendas';

const card = 'grid gap-3 rounded-2xl border border-line p-4';

function Row({ title, archived, line, actions }: { title: string; archived: boolean; line: string; actions: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3 py-2.5">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">{title}{archived ? <Pill kind="muted">Archivada</Pill> : null}</p>
        <p className="text-[12.5px] text-muted">{line}</p>
      </div>
      <div className="flex flex-wrap gap-2">{actions}</div>
    </li>
  );
}

function AgendasCard() {
  const [archived, setArchived] = useState(false);
  const list = useAgendaList(archived);
  const queues = useQueues();
  const archive = useArchiveAgenda();
  const [editing, setEditing] = useState<Agenda | 'new'>();
  const [error, setError] = useState<string>();
  const data = list.data;
  const queueName = (id: string | null): string => queues.data?.items.find((q) => q.id === id)?.name ?? 'un departamento';
  const hours = (a: Agenda): string => (a.days ? `Horario propio: ${summarizeWeek(a.days)}` : a.inherit_queue_id ? `Horario del departamento «${queueName(a.inherit_queue_id)}»` : 'Horario de la empresa');
  const toggle = (a: Agenda): void => {
    setError(undefined);
    archive.mutate({ id: a.id, restore: a.archived }, { onError: (e) => setError(friendlyError(e, 'No se pudo cambiar la agenda')) });
  };

  return (
    <section aria-label="Agendas compartidas" className={card}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-bold">Agendas compartidas</h2>
          <p className="max-w-[70ch] text-[12.5px] text-muted">Una agenda compartida es un lugar o recurso donde varias personas atienden citas: una sala, un consultorio, un equipo. Tiene su cupo (cuántas citas a la vez), un descanso entre citas y su horario. Sin agenda compartida, la cita queda en la agenda personal de quien atiende.</p>
        </div>
        <Button variant="primary" onClick={() => setEditing('new')}>Nueva agenda</Button>
      </div>
      {list.isPending ? <div className="grid place-items-center py-4 text-muted"><Spinner label="Cargando" /></div> : null}
      {list.isError ? <Alert>{friendlyError(list.error, 'No se pudieron cargar las agendas')}</Alert> : null}
      {data && data.items.length === 0 ? <p className="text-[13px] text-muted">{archived ? 'No hay agendas.' : 'Todavía no hay agendas compartidas. Las citas se guardan en la agenda personal de cada asesor.'}</p> : null}
      {data && data.items.length > 0 ? (
        <ul aria-label="Lista de agendas" className="grid gap-2">
          {data.items.map((a) => (
            <Row
              key={a.id}
              title={a.name}
              archived={a.archived}
              line={`${a.capacity === 1 ? '1 cita a la vez' : `${a.capacity} citas a la vez`} · descanso ${a.buffer_minutes} min · ${hours(a)}`}
              actions={
                <>
                  {a.archived ? null : <Button onClick={() => setEditing(a)} aria-label={`Editar la agenda ${a.name}`}>Editar</Button>}
                  <Button loading={archive.isPending && archive.variables?.id === a.id} onClick={() => toggle(a)} aria-label={`${a.archived ? 'Restaurar' : 'Archivar'} la agenda ${a.name}`}>{a.archived ? 'Restaurar' : 'Archivar'}</Button>
                </>
              }
            />
          ))}
        </ul>
      ) : null}
      {data ? <p className="text-[12px] text-muted">Hasta {data.limits.max_agendas} agendas vigentes.</p> : null}
      <label className="flex items-center gap-2 text-[12.5px] text-muted"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />Ver también las archivadas</label>
      {error ? <Alert>{error}</Alert> : null}
      {editing ? <AgendaDialog {...(editing === 'new' ? {} : { agenda: editing })} onClose={() => setEditing(undefined)} /> : null}
    </section>
  );
}

function TypesCard() {
  const [archived, setArchived] = useState(false);
  const list = useTypeList(archived);
  const agendas = useAgendaList(false);
  const archive = useArchiveType();
  const [editing, setEditing] = useState<AppointmentType | 'new'>();
  const [error, setError] = useState<string>();
  const data = list.data;
  const agendaName = (id: string | null): string => (id ? (agendas.data?.items.find((a) => a.id === id)?.name ?? 'una agenda') : 'agenda personal');
  const toggle = (t: AppointmentType): void => {
    setError(undefined);
    archive.mutate({ id: t.id, restore: t.archived }, { onError: (e) => setError(friendlyError(e, 'No se pudo cambiar el tipo de cita')) });
  };
  const aiOn = (t: AppointmentType): boolean => t.ai_can_book || t.ai_can_reschedule || t.ai_can_cancel;

  return (
    <section aria-label="Tipos de cita" className={card}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-bold">Tipos de cita</h2>
          <p className="max-w-[70ch] text-[12.5px] text-muted">Cada tipo dice cómo es la cita (presencial, videollamada…), cuánto dura, en qué agenda se guarda y qué mensajes salen al cliente. «Agendar» en el chat ofrece estos tipos.</p>
        </div>
        <Button variant="primary" onClick={() => setEditing('new')}>Nuevo tipo</Button>
      </div>
      {list.isPending ? <div className="grid place-items-center py-4 text-muted"><Spinner label="Cargando" /></div> : null}
      {list.isError ? <Alert>{friendlyError(list.error, 'No se pudieron cargar los tipos de cita')}</Alert> : null}
      {data && data.items.length === 0 ? <p className="text-[13px] text-muted">{archived ? 'No hay tipos.' : 'Todavía no hay tipos de cita. Mientras tanto «Agendar» ofrece una lista fija.'}</p> : null}
      {data && data.items.length > 0 ? (
        <ul aria-label="Lista de tipos de cita" className="grid gap-2">
          {data.items.map((t) => (
            <Row
              key={t.id}
              title={t.name}
              archived={t.archived}
              line={`${MODALITY_LABEL[t.modality]} · ${minutesLabel(t.duration_minutes)} · ${agendaName(t.default_agenda_id)}${t.confirmation_enabled ? ' · con confirmación' : ''}${t.reminder_offsets.length > 0 ? ` · ${t.reminder_offsets.length} recordatorio${t.reminder_offsets.length === 1 ? '' : 's'}` : ''}${aiOn(t) ? ' · IA habilitada' : ''}`}
              actions={
                <>
                  {t.archived ? null : <Button onClick={() => setEditing(t)} aria-label={`Editar el tipo ${t.name}`}>Editar</Button>}
                  <Button loading={archive.isPending && archive.variables?.id === t.id} onClick={() => toggle(t)} aria-label={`${t.archived ? 'Restaurar' : 'Archivar'} el tipo ${t.name}`}>{t.archived ? 'Restaurar' : 'Archivar'}</Button>
                </>
              }
            />
          ))}
        </ul>
      ) : null}
      {data ? <p className="text-[12px] text-muted">Hasta {data.limits.max_types} tipos vigentes. Archivar un tipo no cambia las citas ya agendadas.</p> : null}
      <label className="flex items-center gap-2 text-[12.5px] text-muted"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />Ver también los archivados</label>
      {error ? <Alert>{error}</Alert> : null}
      {editing && data ? <AppointmentTypeDialog {...(editing === 'new' ? {} : { type: editing })} agendas={agendas.data?.items ?? []} variables={data.variables} onClose={() => setEditing(undefined)} /> : null}
    </section>
  );
}

/** Configuración › Citas (V28, ADR-79): las agendas compartidas y los tipos de cita de la empresa. Solo para quien administra; el servidor valida todo otra vez. */
export function AppointmentSettingsPage() {
  return (
    <div className="grid gap-4">
      <SettingsNav />
      <AgendasCard />
      <TypesCard />
    </div>
  );
}
