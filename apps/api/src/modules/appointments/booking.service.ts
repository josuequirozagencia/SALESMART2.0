import { Inject, Injectable } from '@nestjs/common';
import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { agendas, appointments, withLockTimeout, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, ValidationError } from '../../errors';
import { addDays, instantAt, localDate, type LocalDate } from '../../time/zone';
import { openWindows, SlaService, weekFromJson, type Calendar } from '../sla';
import { clashOf, fits, freeSlots, nearestSlots, type AvailabilityInput, type BusyBlock, type NoFit, type Slot } from './availability';

const MIN = 60_000;
const DAY = 86_400_000;
/** Cuánto espera una reserva a que termine otra sobre la misma agenda o persona antes de pedir que se reintente. */
export const BOOKING_LOCK_TIMEOUT_MS = 5_000;
/** El mayor relleno entre citas que admite una agenda: se suma al buscar las citas que pueden pisar una ventana. */
const MAX_BUFFER_MINUTES = 60;
/** Dónde se buscan las alternativas cuando la hora pedida está ocupada: desde un día antes hasta una semana después. */
const ALTERNATIVES_BEFORE_MS = DAY;
const ALTERNATIVES_AFTER_MS = 7 * DAY;
export const ALTERNATIVES = 3;
/** Una persona que agenda a mano no tiene horizonte ni anticipación: el núcleo pide un número y este (un siglo) no estorba. */
const MANUAL_HORIZON_DAYS = 36_600;

/** Lo que define dónde cae una cita: la agenda compartida (o la personal) y quién la atiende. */
export interface BookingTarget {
  readonly agendaId: string | null;
  readonly ownerId: string | null;
  /** El departamento de la conversación: su horario vale para la agenda personal sin horario propio. */
  readonly queueId: string | null;
  readonly timeZone: string;
  /** Horario que reemplaza al de la agenda o la persona (el de un formulario, ADR-104): los feriados y las citas ya tomadas siguen contando. */
  readonly days?: number[][][] | null;
}

/** Las reglas del tipo de cita que se exigen en una reserva AUTOMÁTICA (la IA): anticipación mínima y horizonte. Además exigen horario de atención y rejilla de 15 minutos. */
export interface BookingRules {
  readonly minNoticeMinutes: number;
  readonly horizonDays: number;
}

const NO_FIT_TEXT: Record<Exclude<NoFit, 'full' | 'person_busy'>, string> = {
  invalid: 'Esa hora no es válida',
  off_grid: 'Esa hora no cae en la rejilla de horas que se ofrecen (en punto, y cuarto, y media o menos cuarto)',
  notice: 'Esa hora queda demasiado cerca: no alcanza la anticipación mínima para agendar',
  horizon: 'Esa hora queda más lejos de lo que se permite agendar',
  closed: 'Esa hora está fuera del horario de atención',
};

export interface BookingCheck extends BookingTarget {
  readonly startsAt: Date;
  readonly durationMinutes: number;
  /** Al reprogramar, la cita misma no se pisa. */
  readonly excludeId?: string;
  /** El administrador confirmó que se agende aunque no haya cupo (D14). */
  readonly force: boolean;
  readonly canForce: boolean;
  /** Solo para reservas automáticas: además de los choques se exige horario, anticipación, horizonte y rejilla. A mano no se pasa (D14: solo choques). */
  readonly rules?: BookingRules;
}

export interface DayAvailability {
  date: string;
  duration_minutes: number;
  agenda_id: string | null;
  /** Tramos en que se atiende ese día (para avisar si se agenda fuera de horario). */
  windows: Array<{ from: string; to: string }>;
  slots: Array<{ starts_at: string; remaining: number }>;
}

interface Resource {
  readonly capacity: number;
  readonly bufferMinutes: number;
  readonly agendaDays: number[][][] | null;
  readonly inheritQueueId: string | null;
}

/**
 * Reservas con disponibilidad (V28, PR 5; ADR-79, D11/D14). Aquí vive la lectura de las citas que ocupan, el calendario de cada agenda y el BLOQUEO que vuelve atómica la reserva:
 * `pg_advisory_xact_lock` por empresa + agenda y por empresa + persona, en orden fijo, y recién entonces se comprueba y se guarda. La agenda personal es la persona (capacidad 1,
 * ocupada por TODAS sus citas); en una agenda compartida cuentan su cupo y su descanso y, además, la persona asignada no puede estar en dos sitios.
 * Solo se exigen los CHOQUES: el horario de atención solo se muestra (horas libres y aviso). Todo va dentro de la transacción y el TenantContext de quien llama.
 */
@Injectable()
export class BookingService {
  constructor(@Inject(SlaService) private readonly sla: SlaService) {}

  /**
   * Toma los bloqueos de lo que esta cita ocupa y comprueba que quepa. Devuelve el motivo si no cabe y quien llama decidió forzarlo (para auditarlo); null si cabe.
   * `afterLock` corre con los bloqueos tomados y ANTES de comprobar: si devuelve true (la misma petición ya creó la cita) no se comprueba nada.
   */
  async reserve(tx: TenantTx, p: BookingCheck, afterLock?: () => Promise<boolean>): Promise<'full' | 'person_busy' | null> {
    await this.lock(tx, [...(p.agendaId ? [`appt:agenda:${p.agendaId}`] : []), ...(p.ownerId ? [`appt:person:${p.ownerId}`] : [])]);
    if (afterLock && (await afterLock())) return null;
    const resource = await this.resource(tx, p.agendaId);
    const input = await this.input(tx, p, resource, { from: p.startsAt, until: new Date(p.startsAt.getTime() + p.durationMinutes * MIN) }, p.durationMinutes, p.excludeId, p.rules);
    if (p.rules) {
      const fit = fits({ ...input, now: new Date() }, p.startsAt, { requireGrid: true });
      if (!fit.ok && fit.reason !== 'full' && fit.reason !== 'person_busy') {
        const message = NO_FIT_TEXT[fit.reason];
        const options = await this.alternatives(tx, p, resource);
        throw new ConflictError('SLOT_UNAVAILABLE', message, [{ path: 'starts_at', code: fit.reason, message }, ...options.map((d) => ({ path: 'alternatives', code: 'free', message: d.toISOString() }))]);
      }
    }
    const found = clashOf(input, p.startsAt);
    if (!found) return null;
    // En la agenda personal el «cupo» es la persona: llenarlo es que ya tiene otra cita
    const clash = p.agendaId === null ? 'person_busy' : found;
    if (p.force) {
      if (!p.canForce) throw new ForbiddenError('FORCE_NOT_ALLOWED', 'Solo un administrador puede agendar sin cupo');
      return clash;
    }
    const person = clash === 'person_busy';
    const message = person ? 'Quien atiende ya tiene otra cita a esa hora' : 'Esa agenda ya está llena a esa hora';
    const options = await this.alternatives(tx, p, resource);
    throw new ConflictError(person ? 'PERSON_BUSY' : 'AGENDA_FULL', message, [
      { path: 'starts_at', code: clash, message },
      ...options.map((d) => ({ path: 'alternatives', code: 'free', message: d.toISOString() })),
    ]);
  }

  /** Los candados de reserva de unas personas, hasta el fin de la transacción: mientras se decide a quién darle una cita, nadie les agenda otra. */
  async lockPeople(tx: TenantTx, userIds: readonly string[]): Promise<void> {
    await this.lock(tx, userIds.map((u) => `appt:person:${u}`));
  }

  /**
   * ¿Puede esta persona atender ese tramo? Tiene que caer entero en su horario (el propio; si no, el del departamento o el de la empresa, con sus feriados) y no tener otra cita a esa hora.
   * Se llama con su candado tomado (`lockPeople`).
   */
  async personFit(tx: TenantTx, p: { userId: string; queueId: string | null; timeZone: string; startsAt: Date; durationMinutes: number; excludeId?: string }): Promise<'ok' | 'busy' | 'off_hours'> {
    const calendar = await this.sla.personCalendar(tx, p.userId, p.queueId, p.timeZone);
    const base = { calendar, now: new Date(0), durationMinutes: p.durationMinutes, capacity: 1, bufferMinutes: 0, minNoticeMinutes: 0, horizonDays: MANUAL_HORIZON_DAYS, booked: [] };
    if (!fits(base, p.startsAt).ok) return 'off_hours';
    const booked = await this.busy(tx, eq(appointments.ownerId, p.userId), { from: p.startsAt, until: new Date(p.startsAt.getTime() + p.durationMinutes * MIN) }, p.excludeId);
    return clashOf({ ...base, booked }, p.startsAt) ? 'busy' : 'ok';
  }

  /** Las horas libres (rejilla de 15 minutos) entre dos instantes con las reglas de un tipo: las más tempranas primero. Solo dice libre u ocupado. */
  async slots(tx: TenantTx, target: BookingTarget, rules: BookingRules, durationMinutes: number, window: { from: Date; until: Date }, limit: number, now: Date, excludeId?: string): Promise<Slot[]> {
    const resource = await this.resource(tx, target.agendaId);
    const input = { ...(await this.input(tx, target, resource, { from: window.from, until: new Date(window.until.getTime() + durationMinutes * MIN) }, durationMinutes, excludeId, rules)), now };
    return freeSlots(input, { from: window.from, until: window.until, limit });
  }

  /** Las horas libres de un día (en la zona de la empresa) y sus tramos de atención. No dice nada de las citas que ocupan: solo libre u ocupado. */
  async day(tx: TenantTx, target: BookingTarget, date: LocalDate, durationMinutes: number, now: Date, excludeId?: string): Promise<DayAvailability> {
    const resource = await this.resource(tx, target.agendaId);
    const from = instantAt(date, 0, target.timeZone);
    const until = instantAt(addDays(date, 1), 0, target.timeZone);
    const input = { ...(await this.input(tx, target, resource, { from, until: new Date(until.getTime() + durationMinutes * MIN) }, durationMinutes, excludeId)), now };
    const pad = (n: number): string => String(n).padStart(2, '0');
    return {
      date: `${date.y}-${pad(date.m)}-${pad(date.d)}`,
      duration_minutes: durationMinutes,
      agenda_id: target.agendaId,
      windows: openWindows(input.calendar, from, until).map(([a, b]) => ({ from: a.toISOString(), to: b.toISOString() })),
      slots: freeSlots(input, { from, until }).map((s) => ({ starts_at: s.startsAt.toISOString(), remaining: s.remaining })),
    };
  }

  /** La agenda compartida elegida: archivada, inexistente o de otra empresa responden igual. */
  private async resource(tx: TenantTx, agendaId: string | null): Promise<Resource> {
    if (!agendaId) return { capacity: 1, bufferMinutes: 0, agendaDays: null, inheritQueueId: null };
    // Una agenda archivada con citas no existe (no se puede archivar con citas por venir), así que aquí vale también para las ya agendadas
    const [a] = await tx.select({ capacity: agendas.capacity, bufferMinutes: agendas.bufferMinutes, days: agendas.days, inheritQueueId: agendas.inheritQueueId }).from(agendas).where(eq(agendas.id, agendaId)).limit(1);
    if (!a) throw new ValidationError([{ path: 'agenda_id', code: 'not_found', message: 'Esa agenda no existe o está archivada' }]);
    return { capacity: a.capacity, bufferMinutes: a.bufferMinutes, agendaDays: a.days, inheritQueueId: a.inheritQueueId };
  }

  private async calendar(tx: TenantTx, t: BookingTarget, resource: Resource): Promise<Calendar> {
    const own = await this.agendaCalendar(tx, t, resource);
    return t.days ? { ...own, week: weekFromJson(t.days) } : own;
  }

  private async agendaCalendar(tx: TenantTx, t: BookingTarget, resource: Resource): Promise<Calendar> {
    if (t.agendaId) {
      const base = (await this.sla.calendars(tx, t.timeZone)).forQueue(resource.inheritQueueId);
      return resource.agendaDays ? { ...base, week: weekFromJson(resource.agendaDays) } : base;
    }
    if (t.ownerId) return this.sla.personCalendar(tx, t.ownerId, t.queueId, t.timeZone);
    return (await this.sla.calendars(tx, t.timeZone)).forQueue(t.queueId);
  }

  private async input(tx: TenantTx, t: BookingTarget, resource: Resource, window: { from: Date; until: Date }, durationMinutes: number, excludeId?: string, rules?: BookingRules): Promise<AvailabilityInput> {
    const personal = t.agendaId === null;
    const owned = t.ownerId ? await this.busy(tx, eq(appointments.ownerId, t.ownerId), window, excludeId) : [];
    const booked = personal ? owned : await this.busy(tx, eq(appointments.agendaId, t.agendaId), window, excludeId);
    return {
      calendar: await this.calendar(tx, t, resource),
      now: new Date(0),
      durationMinutes,
      capacity: resource.capacity,
      bufferMinutes: resource.bufferMinutes,
      minNoticeMinutes: rules?.minNoticeMinutes ?? 0,
      horizonDays: rules?.horizonDays ?? MANUAL_HORIZON_DAYS,
      booked,
      ...(personal ? {} : { personBusy: owned }),
    };
  }

  /** Las citas ACTIVAS (agendadas) que pueden pisar la ventana; las canceladas y completadas no ocupan. */
  private async busy(tx: TenantTx, which: SQL, window: { from: Date; until: Date }, excludeId?: string): Promise<BusyBlock[]> {
    const rows = await tx
      .select({ startsAt: appointments.startsAt, durationMinutes: appointments.durationMinutes })
      .from(appointments)
      .where(
        and(
          which,
          eq(appointments.status, 'scheduled'),
          excludeId ? ne(appointments.id, excludeId) : undefined,
          sql`${appointments.startsAt} < ${new Date(window.until.getTime() + MAX_BUFFER_MINUTES * MIN).toISOString()}::timestamptz`,
          sql`${appointments.startsAt} + make_interval(mins => ${appointments.durationMinutes} + ${MAX_BUFFER_MINUTES}) > ${window.from.toISOString()}::timestamptz`,
        ),
      );
    return rows.map((r) => ({ startsAt: r.startsAt, endsAt: new Date(r.startsAt.getTime() + r.durationMinutes * MIN) }));
  }

  /** Las horas libres más cercanas a la pedida (horario de atención incluido), nunca en el pasado. */
  private async alternatives(tx: TenantTx, p: BookingCheck, resource: Resource): Promise<Date[]> {
    const now = new Date();
    const from = new Date(Math.max(now.getTime(), p.startsAt.getTime() - ALTERNATIVES_BEFORE_MS));
    const until = new Date(Math.max(from.getTime(), p.startsAt.getTime()) + ALTERNATIVES_AFTER_MS);
    const input = { ...(await this.input(tx, p, resource, { from, until: new Date(until.getTime() + p.durationMinutes * MIN) }, p.durationMinutes, p.excludeId, p.rules)), now };
    return nearestSlots(input, p.startsAt, ALTERNATIVES, { from, until }).map((s) => s.startsAt);
  }

  private async lock(tx: TenantTx, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await withLockTimeout(tx, BOOKING_LOCK_TIMEOUT_MS, async () => {
      // En orden fijo: dos reservas que toman los mismos bloqueos nunca se esperan en cruz
      for (const k of [...keys].sort()) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${k}::text || ':' || app_org()::text), 0))`);
    });
  }
}

/** ¿Venció la espera del bloqueo de una reserva? (`lock_not_available`). */
export function isBookingBusy(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string } } | null)?.cause;
  return cause?.code === '55P03' || (e as { code?: string } | null)?.code === '55P03';
}

/** Las fechas «AAAA-MM-DD» que llegan de la pantalla, como día del calendario. */
export function parseDay(text: string): LocalDate {
  const [y, m, d] = text.split('-').map(Number) as [number, number, number];
  const day = { y, m, d };
  const back = localDate(instantAt(day, 12 * 60, 'UTC'), 'UTC');
  if (back.y !== y || back.m !== m || back.d !== d) throw new ValidationError([{ path: 'date', code: 'invalid', message: 'Esa fecha no existe' }]);
  return day;
}
