import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { appointmentCalendarEvents, appointmentEmails, appointments, appointmentTypes, contacts, Database, organizationProfiles, type TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { MAIL_PROVIDER, type AppointmentMail, type MailProvider } from '../../mail';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { meetUrlOf } from '../calendar';
import { whenParts } from './appointment-text';

/** Los recordatorios por correo de una cita que agendó la IA o un formulario cuando su tipo no dice cuáles: un día antes y una hora antes. */
export const EMAIL_DEFAULT_OFFSETS: readonly number[] = [1440, 60];
export const EMAIL_BATCH = 20;
export const EMAIL_MAX_ATTEMPTS = 5;
/** Espera después de cada intento fallido. */
const BACKOFF_MS = [2, 10, 30, 120].map((m) => m * 60_000);
/** Mientras un correo se está enviando, nadie más lo toma. Si el proceso se cae, se vuelve a intentar con la MISMA llave (el proveedor no lo entrega dos veces). */
const LEASE_MS = 3 * 60_000;
/** Cuánto se espera el enlace de Meet antes de enviar la confirmación sin él. */
export const EMAIL_VIDEO_WAIT_MS = 10 * 60_000;
const VIDEO_RECHECK_MS = 20_000;
/** Más tarde que esto, el correo ya no ayuda. */
const MAX_LATE_MS = { reminder: 6 * 60 * 60_000, confirmation: 24 * 60 * 60_000, rescheduled: 24 * 60 * 60_000 } as const;

type Row = typeof appointments.$inferSelect;
type EmailRow = typeof appointmentEmails.$inferSelect;
export interface AppointmentEmailView {
  kind: 'confirmation' | 'rescheduled' | 'reminder';
  offset_minutes: number | null;
  send_at: string;
  status: 'scheduled' | 'sent' | 'skipped' | 'failed' | 'cancelled';
  /** Por qué no salió (código). */
  reason: string | null;
}
type Ready = { row: EmailRow; mail: AppointmentMail };

/** Solo el primer nombre y solo si es un nombre: lo escribió el cliente en un formulario público y no puede llevar enlaces ni frases a un tercero. */
export function safeFirstName(name: string | null | undefined): string | null {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  return /^\p{L}[\p{L}'’-]{1,19}$/u.test(first) ? first : null;
}

/** «hora de Ecuador»: el cliente puede estar en otro país. */
export function zoneText(at: Date, timeZone: string): string {
  const name = new Intl.DateTimeFormat('es-EC', { timeZone, timeZoneName: 'long' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value;
  return name ?? timeZone;
}

/**
 * Correos de una cita al cliente (ADR-106): confirmación, aviso de cambio de hora y recordatorios. Se programan en la MISMA transacción que la cita y los envía una tarea: el correo nunca frena ni deshace una
 * cita. Todo se resuelve al enviar (dirección, enlace de la videollamada, hora), así que un dato corregido a tiempo sale bien. Ni la dirección ni el texto van al registro ni a la auditoría.
 */
@Injectable()
export class AppointmentMailService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  get available(): boolean {
    return this.mail.available;
  }

  /** Al agendar. `offsets` nulo = esta cita no manda correos. */
  async booked(tx: TenantTx, a: Pick<Row, 'id' | 'startsAt'>, p: { offsets: readonly number[] | null }, now: Date): Promise<void> {
    if (!this.mail.available || p.offsets === null) return;
    await this.insert(tx, a, 'confirmation', p.offsets, now);
  }

  /** La cita cambió de hora o de recordatorios: se rehacen los pendientes y, si cambió la hora, se avisa al cliente. */
  async changed(tx: TenantTx, a: Pick<Row, 'id' | 'startsAt'>, p: { moved: boolean; offsets: readonly number[] | null }, now: Date): Promise<void> {
    const pending = await tx.select().from(appointmentEmails).where(and(eq(appointmentEmails.appointmentId, a.id), eq(appointmentEmails.status, 'scheduled')));
    // Un aviso que todavía no se intentó sale con la hora nueva (se redacta al enviar): no hace falta mandar dos
    const fresh = pending.find((e) => e.kind !== 'reminder' && e.attempts === 0);
    const drop = pending.filter((e) => e.kind === 'reminder' || (p.moved && e.id !== fresh?.id)).map((e) => e.id);
    if (drop.length > 0) await tx.update(appointmentEmails).set({ status: 'cancelled', reason: 'rescheduled', resolvedAt: now }).where(inArray(appointmentEmails.id, drop));
    if (!this.mail.available || p.offsets === null) return;
    await this.insert(tx, a, p.moved && !fresh ? 'rescheduled' : null, p.offsets, now);
  }

  /** La cita se canceló o se completó: no sale nada más. */
  async closed(tx: TenantTx, appointmentId: string, reason: string, now: Date): Promise<void> {
    await tx.update(appointmentEmails).set({ status: 'cancelled', reason, resolvedAt: now }).where(and(eq(appointmentEmails.appointmentId, appointmentId), eq(appointmentEmails.status, 'scheduled')));
  }

  async viewsFor(tx: TenantTx, ids: readonly string[]): Promise<Map<string, AppointmentEmailView[]>> {
    const out = new Map<string, AppointmentEmailView[]>();
    if (ids.length === 0) return out;
    for (const e of await tx.select().from(appointmentEmails).where(inArray(appointmentEmails.appointmentId, [...ids])).orderBy(asc(appointmentEmails.sendAt), asc(appointmentEmails.id))) {
      const list = out.get(e.appointmentId) ?? [];
      list.push({ kind: e.kind as AppointmentEmailView['kind'], offset_minutes: e.offsetMinutes, send_at: e.sendAt.toISOString(), status: e.status as AppointmentEmailView['status'], reason: e.reason });
      out.set(e.appointmentId, list);
    }
    return out;
  }

  /** Envía lo que ya toca en la empresa del contexto. Devuelve cuántos atendió. */
  async runDue(now: Date, org: { name: string; timeZone: string }, batch = EMAIL_BATCH): Promise<number> {
    if (!this.mail.available) return 0;
    const { ready, taken } = await this.db.withTenant((tx) => this.claim(tx, now, org, batch));
    // Fuera de la transacción: el proveedor puede tardar y no debe retener bloqueos
    for (const r of ready) {
      let ok = true;
      try {
        await this.mail.sendAppointment(r.mail);
      } catch (e) {
        ok = false;
        this.log.warn({ org_id: TenantContext.current().organizationId, appointment_id: r.row.appointmentId, kind: r.row.kind, attempt: r.row.attempts + 1, err: e instanceof Error ? e.message : 'error' }, 'correo de cita: no salió');
      }
      await this.db.withTenant((tx) => this.settle(tx, r.row, ok, now));
    }
    return taken;
  }

  private async insert(tx: TenantTx, a: Pick<Row, 'id' | 'startsAt'>, notice: 'confirmation' | 'rescheduled' | null, offsets: readonly number[], now: Date): Promise<void> {
    const rows: Array<typeof appointmentEmails.$inferInsert> = notice ? [{ appointmentId: a.id, kind: notice, sendAt: now, nextAttemptAt: now }] : [];
    for (const o of offsets) {
      const at = new Date(a.startsAt.getTime() - o * 60_000);
      if (at.getTime() > now.getTime()) rows.push({ appointmentId: a.id, kind: 'reminder', offsetMinutes: o, sendAt: at, nextAttemptAt: at });
    }
    if (rows.length > 0) await tx.insert(appointmentEmails).values(rows);
  }

  private async claim(tx: TenantTx, now: Date, org: { name: string; timeZone: string }, batch: number): Promise<{ ready: Ready[]; taken: number }> {
    const due = await tx
      .select()
      .from(appointmentEmails)
      .where(and(eq(appointmentEmails.status, 'scheduled'), lte(appointmentEmails.nextAttemptAt, now)))
      .orderBy(asc(appointmentEmails.nextAttemptAt), asc(appointmentEmails.id))
      .limit(batch)
      .for('update', { skipLocked: true });
    if (due.length === 0) return { ready: [], taken: 0 };
    const [profile] = await tx.select({ email: organizationProfiles.contactEmail }).from(organizationProfiles).limit(1);
    const ready: Ready[] = [];
    for (const row of due) {
      const end = async (status: 'skipped' | 'failed', reason: string): Promise<void> => {
        await tx.update(appointmentEmails).set({ status, reason, resolvedAt: now }).where(eq(appointmentEmails.id, row.id));
      };
      // El último intento quedó a medias (el proceso se cayó mientras enviaba)
      if (row.attempts >= EMAIL_MAX_ATTEMPTS) { await end('failed', 'send_failed'); continue; }
      const [x] = await tx
        .select({ a: appointments, name: contacts.name, email: contacts.email, consent: contacts.consent, deletedAt: contacts.deletedAt })
        .from(appointments)
        .innerJoin(contacts, and(eq(contacts.organizationId, appointments.organizationId), eq(contacts.id, appointments.contactId)))
        .where(eq(appointments.id, row.appointmentId))
        .limit(1);
      const to = x?.a.clientEmail ?? x?.email ?? null;
      const why = !x || x.deletedAt ? 'contact_deleted'
        : x.a.status !== 'scheduled' ? 'appointment_closed'
        : x.consent === 'revoked' ? 'consent_revoked'
        : !to ? 'no_email'
        : x.a.startsAt.getTime() <= now.getTime() || now.getTime() - row.sendAt.getTime() > MAX_LATE_MS[row.kind as keyof typeof MAX_LATE_MS] ? 'too_late'
        : null;
      if (why || !x || !to) { await end('skipped', why ?? 'contact_deleted'); continue; }
      const [link] = x.a.videoCall ? await tx.select({ url: appointmentCalendarEvents.meetingUrl }).from(appointmentCalendarEvents).where(eq(appointmentCalendarEvents.appointmentId, x.a.id)).limit(1) : [];
      const url = meetUrlOf(link?.url);
      const [type] = x.a.typeId && !x.a.videoCall ? await tx.select({ location: appointmentTypes.location }).from(appointmentTypes).where(eq(appointmentTypes.id, x.a.typeId)).limit(1) : [];
      if (x.a.videoCall && !url && row.kind !== 'reminder' && now.getTime() - row.sendAt.getTime() < EMAIL_VIDEO_WAIT_MS) {
        await tx.update(appointmentEmails).set({ nextAttemptAt: new Date(now.getTime() + VIDEO_RECHECK_MS) }).where(eq(appointmentEmails.id, row.id));
        continue;
      }
      await tx.update(appointmentEmails).set({ attempts: row.attempts + 1, nextAttemptAt: new Date(now.getTime() + LEASE_MS) }).where(eq(appointmentEmails.id, row.id));
      const when = whenParts(x.a.startsAt, org.timeZone);
      ready.push({
        row,
        mail: {
          to,
          kind: row.kind as AppointmentMail['kind'],
          organizationName: org.name,
          replyTo: profile?.email ?? null,
          firstName: safeFirstName(x.name),
          appointmentName: x.a.kind,
          dateText: when.fecha,
          timeText: when.hora,
          zoneText: zoneText(x.a.startsAt, org.timeZone),
          durationMinutes: x.a.durationMinutes,
          meetingUrl: url,
          meetingPending: x.a.videoCall && !url,
          place: type?.location ?? null,
          idempotencyKey: `appointment-email/${row.id}`,
        },
      });
    }
    return { ready, taken: due.length };
  }

  private async settle(tx: TenantTx, row: EmailRow, ok: boolean, now: Date): Promise<void> {
    const attempts = row.attempts + 1;
    const done = ok || attempts >= EMAIL_MAX_ATTEMPTS;
    await tx
      .update(appointmentEmails)
      .set(done ? { status: ok ? 'sent' : 'failed', reason: ok ? null : 'send_failed', resolvedAt: now } : { nextAttemptAt: new Date(now.getTime() + (BACKOFF_MS[attempts - 1] ?? BACKOFF_MS.at(-1)!)) })
      // Si la cita se canceló mientras salía el correo, queda cancelado
      .where(and(eq(appointmentEmails.id, row.id), eq(appointmentEmails.status, 'scheduled')));
  }
}
