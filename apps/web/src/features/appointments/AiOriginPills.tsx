import { Pill } from '../../ui/Pill';
import type { Appointment } from './useAppointments';

/** Marcas «por IA» de una cita (V28 PR 7): quién la creó, la reprogramó o la canceló. Sin ninguna, no dibuja nada. */
export function AiOriginPills({ appointment }: { appointment: Pick<Appointment, 'origin'> }) {
  const o = appointment.origin;
  if (!o) return null;
  const marks: string[] = [];
  if (o.created_via === 'ai') marks.push('Creada por IA');
  if (o.rescheduled_by_ai) marks.push('Reprogramada por IA');
  if (o.cancelled_by_ai) marks.push('Cancelada por IA');
  if (marks.length === 0) return null;
  return <>{marks.map((m) => <Pill key={m} kind="info">{m}</Pill>)}</>;
}
