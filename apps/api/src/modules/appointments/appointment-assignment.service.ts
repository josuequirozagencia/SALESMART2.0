import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, gte, isNull } from 'drizzle-orm';
import { appointments, conversations, messages, queueMembers, queues, type TenantTx } from '../../db';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { CalendarSyncService } from '../calendar';
import { ContactsService } from '../contacts';
import { AssignmentService, DistributionService, type AssignmentContext } from '../queues';
import { RealtimeService } from '../realtime';
import { AppointmentNoticesService } from './appointment-notices.service';
import { BookingService } from './booking.service';

/** A quién dar la cita (acción «Asignar asesor a la cita», V28 §3.8). */
export type AppointmentTarget = { readonly mode: 'user'; readonly userId: string } | { readonly mode: 'queue'; readonly queueId: string } | { readonly mode: 'conversation_owner' };

export interface AssignAppointmentInput {
  readonly contactId: string;
  /** La cita del hecho que disparó la regla; null = la próxima cita agendada del contacto. */
  readonly appointmentId: string | null;
  readonly target: AppointmentTarget;
  /** Si la conversación y el contacto no tienen responsable, hacerlo también responsable. */
  readonly alsoOwner: boolean;
  readonly ctx: AssignmentContext;
}

export type AssignRefusal = 'no_appointment' | 'closed' | 'not_assignable' | 'no_conversation_owner' | 'same' | 'busy' | 'off_hours' | 'queue_missing' | 'queue_off' | 'queue_closed' | 'none_available';

export type AssignAppointmentResult = { readonly ok: true; readonly userId: string; readonly conversationAssigned: boolean; readonly contactAssigned: boolean } | { readonly ok: false; readonly reason: AssignRefusal };

type Row = typeof appointments.$inferSelect;
const AUDIT = 'appointment';

/**
 * El asesor de una cita (V28, PR 5b; ADR-79). Aquí vive lo que pasa cuando una cita cambia de manos —por la acción de una automatización o porque el contacto cambió de responsable— y la
 * elección de a quién dársela: esa persona tiene que atender a esa hora (su horario, o el del departamento o la empresa) y no tener otra cita. Se decide con su candado de reserva tomado,
 * así que ninguna reserva simultánea la deja con dos. Todo dentro de la transacción y el TenantContext de quien llama.
 */
@Injectable()
export class AppointmentAssignmentService {
  constructor(
    @Inject(BookingService) private readonly booking: BookingService,
    @Inject(DistributionService) private readonly distribution: DistributionService,
    @Inject(AssignmentService) private readonly assignment: AssignmentService,
    @Inject(ContactsService) private readonly contactsSvc: ContactsService,
    @Inject(AppointmentNoticesService) private readonly notices: AppointmentNoticesService,
    @Optional() @Inject(CalendarSyncService) private readonly calendar?: CalendarSyncService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  async assign(tx: TenantTx, p: AssignAppointmentInput): Promise<AssignAppointmentResult> {
    const picked = await this.pick(tx, p, true);
    if (!picked.ok) return picked;
    const { appt, userId } = picked;
    await this.moveOwner(tx, appt, userId, 'automation', 'Una automatización asignó el asesor de una cita de este contacto.');
    let conversationAssigned = false;
    let contactAssigned = false;
    if (p.alsoOwner) {
      if (appt.conversationId) conversationAssigned = await this.assignment.assignTo(tx, appt.conversationId, userId, p.target.mode === 'queue' ? 'distribution' : 'manual', p.ctx);
      contactAssigned = await this.contactsSvc.assignOwnerIfNone(tx, appt.contactId, userId);
    }
    return { ok: true, userId, conversationAssigned, contactAssigned };
  }

  /** Lo que haría {@link assign} ahora, sin bloquear, escribir ni gastar el turno del departamento (prueba en seco). */
  async preview(tx: TenantTx, p: Omit<AssignAppointmentInput, 'alsoOwner'>): Promise<{ ok: true } | { ok: false; reason: AssignRefusal }> {
    const picked = await this.pick(tx, p, false);
    return picked.ok ? { ok: true } : picked;
  }

  private async pick(tx: TenantTx, p: Omit<AssignAppointmentInput, 'alsoOwner'>, commit: boolean): Promise<{ ok: true; appt: Row; userId: string } | { ok: false; reason: AssignRefusal }> {
    const appt = await this.target(tx, p.contactId, p.appointmentId, p.ctx.now, commit);
    if (!appt) return { ok: false, reason: 'no_appointment' };
    if (appt.status !== 'scheduled') return { ok: false, reason: 'closed' };
    const conv = appt.conversationId ? await this.conversation(tx, appt.conversationId) : null;
    const queueId = p.target.mode === 'queue' ? p.target.queueId : (conv?.queueId ?? null);
    const slot = { queueId, timeZone: p.ctx.timeZone, startsAt: appt.startsAt, durationMinutes: appt.durationMinutes, excludeId: appt.id };

    if (p.target.mode === 'queue') {
      const chosen = await this.pickFromQueue(tx, p.target.queueId, appt, slot, p.ctx, commit);
      if (!chosen.ok) return chosen;
      return chosen.userId === appt.ownerId ? { ok: false, reason: 'same' } : { ok: true, appt, userId: chosen.userId };
    }
    const wanted = p.target.mode === 'user' ? p.target.userId : (conv?.ownerId ?? null);
    if (!wanted) return { ok: false, reason: 'no_conversation_owner' };
    if (!p.ctx.assignable.has(wanted)) return { ok: false, reason: 'not_assignable' };
    if (wanted === appt.ownerId) return { ok: false, reason: 'same' };
    if (commit) await this.booking.lockPeople(tx, [wanted]);
    const fit = await this.booking.personFit(tx, { ...slot, userId: wanted });
    return fit === 'ok' ? { ok: true, appt, userId: wanted } : { ok: false, reason: fit };
  }

  /**
   * La cita cambia de asesor, dentro de la transacción de quien lo causa: auditoría con su origen, el evento de Google se actualiza, queda una nota interna, la persona recibe su aviso y los avisos
   * «sin asesor» se dan por leídos. Los recordatorios no se tocan (siguen siendo de la cita).
   */
  async moveOwner(tx: TenantTx, appt: Pick<Row, 'id' | 'ownerId' | 'conversationId' | 'calendarSync'>, to: string, source: 'manual' | 'automation', note: string): Promise<void> {
    const now = new Date();
    await tx.update(appointments).set({ ownerId: to, updatedAt: now }).where(eq(appointments.id, appt.id));
    await writeAudit(tx, { entityType: AUDIT, entityId: appt.id, field: 'owner_id', oldValue: appt.ownerId, newValue: to, source });
    await this.calendar?.markDirty(tx, appt.id, appt.calendarSync);
    await this.notices.ownerFound(tx, appt.id);
    await this.notices.assigned(tx, { appointmentId: appt.id, userId: to, actorId: source === 'manual' ? (TenantContext.current().userId ?? null) : null });
    if (!appt.conversationId) return;
    const conv = await this.conversation(tx, appt.conversationId);
    if (conv) await tx.insert(messages).values({ conversationId: appt.conversationId, channelAccountId: conv.channelId, direction: 'out', senderType: 'system', kind: 'note', body: note.slice(0, 2000), status: 'internal', sentAt: now });
    this.realtime?.touchHere(appt.conversationId);
  }

  /** La cita sobre la que actúa una regla: la del hecho (si es de ese contacto) o la próxima agendada. */
  async target(tx: TenantTx, contactId: string, appointmentId: string | null, now: Date, lock = false): Promise<Row | null> {
    const base = tx
      .select()
      .from(appointments)
      .where(appointmentId ? and(eq(appointments.id, appointmentId), eq(appointments.contactId, contactId)) : and(eq(appointments.contactId, contactId), eq(appointments.status, 'scheduled'), gte(appointments.startsAt, now)))
      .orderBy(asc(appointments.startsAt), asc(appointments.id))
      .limit(1);
    const [row] = lock ? await base.for('update') : await base;
    return row ?? null;
  }

  /** Quiénes del departamento pueden atender esa cita (activos, vigentes, con horario a esa hora y libres), con sus candados tomados; el reparto del departamento elige entre ellos. */
  private async pickFromQueue(tx: TenantTx, queueId: string, appt: Row, slot: { queueId: string | null; timeZone: string; startsAt: Date; durationMinutes: number; excludeId: string }, ctx: AssignmentContext, commit: boolean): Promise<{ ok: true; userId: string } | { ok: false; reason: AssignRefusal }> {
    const [queue] = await tx.select({ on: queues.distributionOn }).from(queues).where(and(eq(queues.id, queueId), isNull(queues.deletedAt))).limit(1);
    if (!queue) return { ok: false, reason: 'queue_missing' };
    if (!queue.on) return { ok: false, reason: 'queue_off' };
    const members = (await tx.select({ userId: queueMembers.userId }).from(queueMembers).where(and(eq(queueMembers.queueId, queueId), eq(queueMembers.active, true)))).map((m) => m.userId).filter((u) => ctx.assignable.has(u));
    if (commit) await this.booking.lockPeople(tx, members);
    const unfit = new Set<string>();
    for (const userId of members) if ((await this.booking.personFit(tx, { ...slot, userId })) !== 'ok') unfit.add(userId);
    const args = [tx, queueId, { ...ctx, hoursAt: appt.startsAt }, { contactOwnerId: await this.contactsSvc.ownerOf(tx, appt.contactId), exclude: unfit }] as const;
    const r = commit ? await this.distribution.assignFor(...args) : await this.distribution.peekFor(...args);
    // «Solo contactos no asignados» manda al dueño del contacto aunque no sea del departamento: también tiene que poder atender
    if (r.ownerId !== null && !members.includes(r.ownerId)) {
      if (commit) await this.booking.lockPeople(tx, [r.ownerId]);
      const fit = await this.booking.personFit(tx, { ...slot, userId: r.ownerId });
      if (fit !== 'ok') return { ok: false, reason: fit };
    }
    if (r.ownerId !== null) return { ok: true, userId: r.ownerId };
    return { ok: false, reason: r.reason === 'off' ? 'queue_off' : r.reason === 'closed' ? 'queue_closed' : 'none_available' };
  }

  private async conversation(tx: TenantTx, id: string): Promise<{ channelId: string; queueId: string | null; ownerId: string | null } | null> {
    const [row] = await tx.select({ channelId: conversations.channelAccountId, queueId: conversations.queueId, ownerId: conversations.ownerId }).from(conversations).where(eq(conversations.id, id)).limit(1);
    return row ?? null;
  }
}
