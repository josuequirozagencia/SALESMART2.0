import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { appointments, contacts, Database, notifications, type TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { NotificationsService, type AppointmentNoticeType, type CreatedNotice } from '../notifications';
import { OrgDirectoryService, OrgMembersService } from '../organizations';
import { PushService } from '../push';
import { RealtimeService } from '../realtime';
import { formatWhen } from './appointment-text';

const TITLE: Record<AppointmentNoticeType, string> = {
  appointment_unassigned: 'Cita sin asesor',
  appointment_assigned: 'Te asignaron una cita',
  appointment_changed: 'Cambió una de tus citas',
  appointment_clash: 'Dos citas a la misma hora',
};

/**
 * Avisos de las citas (V28, PR 5b; ADR-79): campana, en vivo y push. El aviso no guarda texto (el contacto y la hora se leen de la cita al mostrarlo). Lo que va a UNA persona conocida se escribe en la
 * transacción del cambio; lo que va a la administración necesita leer identidad, así que sale DESPUÉS de confirmar. El envío en vivo y por push siempre sale después de confirmar y solo de los avisos
 * que de verdad quedaron guardados (una acción que se deshizo a su `SAVEPOINT` no avisa). Mejor esfuerzo: un fallo se registra y nunca deshace la cita.
 */
@Injectable()
export class AppointmentNoticesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    @Optional() @Inject(PushService) private readonly push?: PushService,
  ) {}

  /** «Te asignaron una cita», dentro de la transacción que cambia al asesor. Quien se la asigna a sí mismo no recibe aviso. */
  async assigned(tx: TenantTx, input: { appointmentId: string; userId: string; actorId: string | null }): Promise<void> {
    if (input.actorId === input.userId) return;
    const notices = await this.notifications.recordAppointment(tx, { type: 'appointment_assigned', appointmentId: input.appointmentId, actorId: input.actorId, recipients: [input.userId] });
    this.sendAfterCommit('appointment_assigned', input.appointmentId, notices);
  }

  /** «Cambió una de tus citas»: la IA reprogramó o canceló una cita con asesor. Dentro de la transacción del cambio; el envío en vivo y por push sale después de confirmar. */
  async changed(tx: TenantTx, input: { appointmentId: string; userId: string }): Promise<void> {
    const notices = await this.notifications.recordAppointment(tx, { type: 'appointment_changed', appointmentId: input.appointmentId, actorId: null, recipients: [input.userId] });
    this.sendAfterCommit('appointment_changed', input.appointmentId, notices);
  }

  /** La cita ya tiene asesor: los avisos «sin asesor» de la administración se dan por leídos solos (D «sin asesor»). Dentro de la transacción de la asignación. */
  async ownerFound(tx: TenantTx, appointmentId: string): Promise<void> {
    await this.notifications.resolveAppointment(tx, appointmentId, 'appointment_unassigned');
  }

  /** «Cita sin asesor», solo a la administración (campana, en vivo y push). Se llama DESPUÉS de confirmar la cita; si entre tanto alguien le puso asesor, no avisa. */
  async unassigned(appointmentId: string): Promise<void> {
    await this.toAdmins('appointment_unassigned', appointmentId, true);
  }

  /** Un traspaso dejó a alguien con dos citas a la misma hora (D «traspaso»): se avisa a la administración cuando el traspaso quede confirmado. */
  clashAfterCommit(appointmentId: string): void {
    this.db.afterCommit(() => void this.toAdmins('appointment_clash', appointmentId, false));
  }

  private async toAdmins(type: 'appointment_unassigned' | 'appointment_clash', appointmentId: string, onlyIfOwnerless: boolean): Promise<void> {
    try {
      const actorId = TenantContext.current().userId ?? null;
      const admins = (await this.members.assignable()).filter((p) => p.role === 'client_admin').map((p) => p.id);
      if (admins.length === 0) return;
      const notices = await this.db.withTenant(async (tx) => {
        // La fila se bloquea para que una asignación simultánea no deje un aviso «sin asesor» sin marcar
        const [a] = await tx.select({ ownerId: appointments.ownerId, status: appointments.status }).from(appointments).where(eq(appointments.id, appointmentId)).limit(1).for('share');
        if (!a || a.status !== 'scheduled' || (onlyIfOwnerless && a.ownerId !== null)) return [];
        return this.notifications.recordAppointment(tx, { type, appointmentId, actorId, recipients: admins });
      });
      await this.send(type, appointmentId, notices);
    } catch (e) {
      this.warn(appointmentId, e);
    }
  }

  private sendAfterCommit(type: AppointmentNoticeType, appointmentId: string, notices: CreatedNotice[]): void {
    if (notices.length === 0) return;
    this.db.afterCommit(() => void this.send(type, appointmentId, notices).catch((e: unknown) => this.warn(appointmentId, e)));
  }

  private async send(type: AppointmentNoticeType, appointmentId: string, notices: CreatedNotice[]): Promise<void> {
    if (notices.length === 0) return;
    const org = TenantContext.current().organizationId;
    const timeZone = (await this.directory.current()).timeZone;
    const found = await this.db.withTenant(async (tx) => {
      const saved = await tx.select({ id: notifications.id }).from(notifications).where(and(inArray(notifications.id, notices.map((n) => n.notificationId)), isNull(notifications.readAt)));
      const [a] = await tx
        .select({ startsAt: appointments.startsAt, contact: contacts.name })
        .from(appointments)
        .innerJoin(contacts, and(eq(contacts.organizationId, appointments.organizationId), eq(contacts.id, appointments.contactId)))
        .where(eq(appointments.id, appointmentId))
        .limit(1);
      return { saved: new Set(saved.map((s) => s.id)), a };
    });
    const real = notices.filter((n) => found.saved.has(n.notificationId));
    if (real.length === 0 || !found.a) return;
    this.realtime?.notify(org, real);
    await this.push?.notifyAppointment(real, { appointmentId, title: TITLE[type], body: `${found.a.contact} · ${formatWhen(found.a.startsAt, timeZone)}` });
  }

  private warn(appointmentId: string, e: unknown): void {
    this.log.warn({ appointment_id: appointmentId, err: e instanceof Error ? e.name : 'Error' }, 'no se pudo avisar de una cita');
  }
}
