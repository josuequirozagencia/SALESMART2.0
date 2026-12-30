import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { humanOwner } from '../agent-seats';
import { agendas, appointmentCalendarEvents, appointments, appointmentTypes, channelAccounts, contacts, conversations, Database, type TenantTx } from '../../db';
import { ConflictError, ValidationError } from '../../errors';
import { addDays, instantAt, localDate } from '../../time/zone';
import { CalendarSyncService, meetUrlOf } from '../calendar';
import { OrgDirectoryService } from '../organizations';
import { AppointmentNoticesService } from './appointment-notices.service';
import { CONFIRMATION_DEFAULT, CONFIRMATION_DEFAULT_VIDEO, AppointmentsService, type BookingFacts } from './appointments.service';
import type { CreateAppointmentDto } from './appointments.dto';
import { BookingService, isBookingBusy, parseDay, type BookingRules } from './booking.service';

/** Cuánto espera la IA el enlace de la videollamada antes de contestar sin él (el sistema lo envía solo cuando llegue). */
export const AI_VIDEO_WAIT_MS = 8_000;
/** Tope de horas libres en una consulta. Es alto a propósito: con solo las primeras, el modelo decía «no disponible» de una hora libre que quedaba fuera de la lista. */
export const AI_SLOT_LIMIT = 300;
export const AI_MAX_DAYS = 7;

/** Qué agenda usa el agente (D12: la del agente manda). `owner` = la agenda personal de quien atiende la conversación; `shared` = una agenda compartida. */
export interface AiAgendaSetting {
  readonly mode: 'owner' | 'shared';
  readonly agendaId: string | null;
}

/** Por qué la IA no puede agendar. `transfer` = la conversación debe pasar a una persona (no hay agenda con la que ofrecer horarios). */
export type AiRefusal =
  | 'no_agenda'
  | 'type_not_allowed'
  | 'conversation_closed'
  | 'channel_off'
  | 'consent_revoked'
  | 'max_active'
  /** El cliente pide mover o cancelar la cita que ya tiene: agendarle otra dejaría las dos. */
  | 'has_appointment'
  | 'invalid_duration'
  | 'slot_unavailable'
  | 'busy'
  | 'video_unavailable'
  | 'invalid'
  // PR 7: cambiar una cita que el cliente ya tiene
  | 'not_found'
  | 'not_allowed'
  | 'too_close'
  | 'max_reschedules'
  | 'reason_required'
  | 'same_time';

export interface AiRefused {
  readonly status: 'refused';
  readonly reason: AiRefusal;
  readonly message: string;
  readonly transfer: boolean;
  /** Horas libres cercanas cuando la pedida no sirve. */
  readonly alternatives: Date[];
}

export type AiSlotsResult =
  | { readonly status: 'ok'; readonly timeZone: string; readonly typeName: string; readonly durationMinutes: number; readonly slots: Array<{ startsAt: Date; remaining: number }>; /** Hay más horas de las que caben en la lista. */ readonly more: boolean }
  | AiRefused;

export type AiBookResult =
  | {
      readonly status: 'booked';
      readonly created: boolean;
      readonly appointmentId: string;
      readonly startsAt: Date;
      readonly endsAt: Date;
      readonly typeName: string;
      readonly timeZone: string;
      readonly withAdvisor: boolean;
      readonly video: { state: 'none' | 'pending' | 'ready' | 'failed'; url: string | null } | null;
      /** Recordatorios del tipo que no se pudieron programar (caen fuera de la ventana de 24 h de WhatsApp: la IA no puede elegir una plantilla). */
      readonly droppedReminders: number;
    }
  | AiRefused;

/** Una cita del cliente que la IA podría cambiar, con lo que su tipo permite. */
export interface AiContactAppointment {
  readonly id: string;
  readonly typeName: string;
  readonly startsAt: Date;
  readonly canReschedule: boolean;
  readonly canCancel: boolean;
  readonly reasonRequired: boolean;
}

/** Una videollamada del cliente que aún no termina, con su enlace si Google ya lo entregó. */
export interface AiContactMeeting {
  readonly typeName: string;
  readonly startsAt: Date;
  readonly url: string | null;
  readonly state: 'ready' | 'pending' | 'failed';
}

export type AiRescheduleResult = { readonly status: 'rescheduled'; readonly appointmentId: string; readonly typeName: string; readonly previousStartsAt: Date; readonly startsAt: Date; readonly timeZone: string; readonly withAdvisor: boolean; readonly video: boolean; /** El enlace de siempre, si ya está listo. */ readonly videoUrl: string | null } | AiRefused;
export type AiCancelResult = { readonly status: 'cancelled'; readonly appointmentId: string; readonly typeName: string; readonly startsAt: Date; readonly timeZone: string } | AiRefused;

const refused = (reason: AiRefusal, message: string, o: { transfer?: boolean; alternatives?: Date[] } = {}): AiRefused => ({ status: 'refused', reason, message, transfer: o.transfer ?? false, alternatives: o.alternatives ?? [] });

const minutesText = (m: number): string => (m >= 120 && m % 60 === 0 ? `${m / 60} horas` : m === 60 ? '1 hora' : `${m} minutos`);

type TypeRow = typeof appointmentTypes.$inferSelect;
/** Las reglas de la IA: la anticipación es la mayor entre la general del tipo y la propia de la IA (D12). */
const rulesOf = (t: TypeRow): BookingRules => ({ minNoticeMinutes: Math.max(t.minNoticeMinutes, t.aiMinNoticeMinutes), horizonDays: t.horizonDays });

/**
 * La IA que agenda (V28, PR 6; ADR-79). Aquí vive lo que es propio de la IA: qué agenda y qué tipos usa, que cada regla del tipo se exija en el servidor (horario de atención, anticipación, horizonte, rejilla de
 * 15 minutos, máximo de citas activas por contacto, duración permitida), y qué se le contesta cuando algo no se puede. **Siempre agenda por el mismo camino que una persona** (`AppointmentsService.bookAs`: reserva
 * atómica con bloqueos, etiqueta, `Schedule` a Meta, etapa de cita, Google, recordatorios y hechos para las reglas): nunca escribe una cita por su cuenta. El modelo propone; el servidor decide.
 */
@Injectable()
export class AiBookingService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AppointmentsService) private readonly appointments: AppointmentsService,
    @Inject(BookingService) private readonly booking: BookingService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(AppointmentNoticesService) private readonly notices: AppointmentNoticesService,
    @Optional() @Inject(CalendarSyncService) private readonly calendar?: CalendarSyncService,
  ) {}

  /** La zona horaria de la empresa (se lee fuera de la transacción de negocio). */
  async timeZone(): Promise<string> {
    return (await this.directory.current()).timeZone;
  }

  // ------------------------------------------------------------------ horas libres

  /**
   * Las horas libres de un tipo, a partir de `from` y por `days` días completos (máximo 7), en la agenda del agente. Con `movingId` son las horas a las que se puede MOVER esa cita del cliente: su tipo, su
   * duración, su agenda y su asesor, sin que ella misma ocupe (las mismas reglas que `reschedule`, para no ofrecer una hora que luego se rechaza). Es de solo lectura. Sin conversación (el simulador) usa el horario de la empresa y, con
   * `queueId`, el del departamento.
   */
  async slots(p: { conversationId: string | null; queueId: string | null; typeId: string; allowedTypeIds: readonly string[]; agenda: AiAgendaSetting; from?: Date | null; fromDay?: string | null; until?: Date | null; days: number; durationMinutes: number | null; limit?: number; movingId?: string | null }): Promise<AiSlotsResult> {
    const timeZone = (await this.directory.current()).timeZone;
    const now = new Date();
    return this.db.withTenant(async (tx) => {
      let moving: { cur: typeof appointments.$inferSelect; type: TypeRow } | null = null;
      if (p.movingId && p.conversationId) {
        const conv = await this.conversation(tx, p.conversationId, false);
        if (!conv) return refused('conversation_closed', 'La conversación ya no está disponible');
        const found = await this.owned(tx, conv.contactId, p.movingId, p.allowedTypeIds, false);
        if ('status' in found) return found;
        moving = found;
      }
      const type = moving?.type ?? (await this.type(tx, p.typeId, p.allowedTypeIds));
      if ('status' in type) return type;
      const duration = moving?.cur.durationMinutes ?? p.durationMinutes ?? type.durationMinutes;
      if (!moving && (duration < type.durationMinMinutes || duration > type.durationMaxMinutes)) return refused('invalid_duration', `La duración de «${type.name}» debe estar entre ${type.durationMinMinutes} y ${type.durationMaxMinutes} minutos`);
      let owner: string | null = null;
      let queueId = p.queueId;
      if (p.conversationId) {
        const conv = await this.conversation(tx, p.conversationId, false);
        if (!conv) return refused('conversation_closed', 'La conversación ya no está disponible');
        owner = await humanOwner(tx, conv.ownerId); // ADR-101: un agente de IA no tiene agenda personal
        queueId = conv.queueId;
      }
      const target = moving ? { agendaId: moving.cur.agendaId, ownerId: moving.cur.ownerId } : await this.target(tx, p.agenda, owner, p.conversationId !== null);
      if ('status' in target) return target;
      // Días COMPLETOS del calendario de la empresa: cortar a «la hora de ahora» dejaba fuera la tarde del último día. Un día que ya pasó cuenta desde hoy
      const today = localDate(now, timeZone);
      const asked = p.fromDay ? parseDay(p.fromDay) : null;
      const firstDay = asked && instantAt(asked, 0, timeZone).getTime() > now.getTime() ? asked : today;
      const from = new Date(Math.max(now.getTime(), p.from?.getTime() ?? instantAt(firstDay, 0, timeZone).getTime()));
      const until = p.until ?? instantAt(addDays(firstDay, Math.min(Math.max(p.days, 1), AI_MAX_DAYS)), 0, timeZone);
      const limit = p.limit ?? AI_SLOT_LIMIT;
      const found = await this.booking.slots(tx, { agendaId: target.agendaId, ownerId: target.ownerId, queueId, timeZone }, rulesOf(type), duration, { from, until }, limit, now, moving?.cur.id);
      return { status: 'ok', timeZone, typeName: type.name, durationMinutes: duration, slots: found.map((s) => ({ startsAt: s.startsAt, remaining: s.remaining })), more: found.length >= limit };
    });
  }

  // ------------------------------------------------------------------ agendar

  /**
   * Agenda una cita de la conversación con las reglas del tipo. Repetir la misma `key` devuelve la misma cita (un reintento del turno no duplica). Con videollamada espera hasta 8 segundos el enlace de Meet.
   */
  async book(p: { conversationId: string; agentId: string; key: string; typeId: string; allowedTypeIds: readonly string[]; agenda: AiAgendaSetting; startsAt: Date; durationMinutes: number | null; notes: string | null; changing?: boolean }): Promise<AiBookResult> {
    const timeZone = (await this.directory.current()).timeZone;
    let made: { id: string; created: boolean; startsAt: Date; endsAt: Date; typeName: string; withAdvisor: boolean; video: boolean; droppedReminders: number } | AiRefused;
    try {
      made = await this.db.withTenant((tx) => this.bookIn(tx, p, timeZone));
    } catch (e) {
      return this.explain(e);
    }
    if ('status' in made) return made;
    // «Cita sin asesor» va a la administración: sus nombres son de identidad, así que sale después de confirmar
    if (made.created && !made.withAdvisor) await this.notices.unassigned(made.id);
    const video = made.video ? ((await this.calendar?.syncNow(made.id, AI_VIDEO_WAIT_MS)) ?? { state: 'pending' as const, url: null }) : null;
    return { status: 'booked', created: made.created, appointmentId: made.id, startsAt: made.startsAt, endsAt: made.endsAt, typeName: made.typeName, timeZone, withAdvisor: made.withAdvisor, video, droppedReminders: made.droppedReminders };
  }

  private async bookIn(tx: TenantTx, p: Parameters<AiBookingService['book']>[0], timeZone: string): Promise<{ id: string; created: boolean; startsAt: Date; endsAt: Date; typeName: string; withAdvisor: boolean; video: boolean; droppedReminders: number } | AiRefused> {
    const done = (a: typeof appointments.$inferSelect, typeName: string, created: boolean, droppedReminders: number) => ({ id: a.id, created, startsAt: a.startsAt, endsAt: new Date(a.startsAt.getTime() + a.durationMinutes * 60_000), typeName, withAdvisor: a.ownerId !== null, video: a.videoCall, droppedReminders });
    // Un reintento del mismo turno (la llave es la misma) devuelve la cita de siempre
    const [prior] = await tx.select().from(appointments).where(eq(appointments.idempotencyKey, p.key)).limit(1);
    if (prior) return done(prior, prior.kind, false, 0);

    const conv = await this.conversation(tx, p.conversationId, true);
    if (!conv) return refused('conversation_closed', 'La conversación ya no está disponible');
    if (conv.contactDeleted) return refused('conversation_closed', 'El contacto ya no está disponible');
    if (conv.consent === 'revoked') return refused('consent_revoked', 'El contacto pidió no recibir mensajes: no se le puede agendar una cita');
    if (conv.channelState !== 'active') return refused('channel_off', 'La conexión de esta conversación está desactivada: no se pueden enviar mensajes por ella');
    const type = await this.type(tx, p.typeId, p.allowedTypeIds);
    if ('status' in type) return type;
    const personId = await humanOwner(tx, conv.ownerId);
    const target = await this.target(tx, p.agenda, personId, true);
    if ('status' in target) return target;

    const duration = p.durationMinutes ?? type.durationMinutes;
    if (duration < type.durationMinMinutes || duration > type.durationMaxMinutes) return refused('invalid_duration', `La duración de «${type.name}» debe estar entre ${type.durationMinMinutes} y ${type.durationMaxMinutes} minutos`);
    if (p.changing) {
      // De cualquier tipo, también uno que el agente no maneja: pidió cambiar su cita, así que una nueva dejaría las dos en la agenda (y en Google)
      const mine = await tx
        .select({ typeId: appointments.typeId, canReschedule: appointmentTypes.aiCanReschedule, archivedAt: appointmentTypes.archivedAt })
        .from(appointments)
        .leftJoin(appointmentTypes, and(eq(appointmentTypes.organizationId, appointments.organizationId), eq(appointmentTypes.id, appointments.typeId)))
        .where(and(eq(appointments.contactId, conv.contactId), eq(appointments.status, 'scheduled'), gt(appointments.startsAt, new Date())));
      if (mine.length > 0) {
        const movable = mine.some((m) => m.canReschedule === true && m.archivedAt === null && m.typeId !== null && p.allowedTypeIds.includes(m.typeId));
        return movable
          ? refused('has_appointment', 'El cliente pidió cambiar la cita que ya tiene: no se le agenda otra, porque quedarían las dos')
          : refused('has_appointment', 'El cliente pidió cambiar la cita que ya tiene y esa cita no se puede mover por aquí: pasa la conversación a una persona', { transfer: true });
      }
    }
    const [active] = await tx
      .select({ n: sql<number>`count(*)::int`, next: sql<Date | null>`min(${appointments.startsAt})` })
      .from(appointments)
      .where(and(eq(appointments.contactId, conv.contactId), eq(appointments.typeId, type.id), eq(appointments.status, 'scheduled')));
    if ((active?.n ?? 0) >= type.maxActivePerContact) return refused('max_active', `El cliente ya tiene ${type.maxActivePerContact === 1 ? 'una cita' : `${type.maxActivePerContact} citas`} de «${type.name}» agendada${type.maxActivePerContact === 1 ? '' : 's'}: no se puede agendar otra`);

    const facts: BookingFacts = { conversationId: conv.id, contactId: conv.contactId, ownerId: personId, queueId: conv.queueId, channelId: conv.channelId, lastInboundAt: conv.lastInboundAt, provider: conv.provider, source: conv.source };
    // Recordatorios del tipo que SÍ pueden salir sin plantilla; los demás se descartan y se le dice a la IA
    const wanted = type.reminderOffsets;
    const offsets = this.appointments.reminderPlan(facts, p.startsAt, wanted, new Date());
    const video = type.modality === 'video';
    const input: CreateAppointmentDto = {
      conversation_id: conv.id,
      starts_at: p.startsAt.toISOString(),
      duration_minutes: duration,
      type_id: type.id,
      agenda_id: target.agendaId,
      ...(p.notes ? { notes: p.notes } : {}),
      reminders: offsets,
      ...(video ? { video_call: true } : {}),
      ...(type.confirmationEnabled ? { confirmation_text: type.confirmationText ?? (video ? CONFIRMATION_DEFAULT_VIDEO : CONFIRMATION_DEFAULT) } : {}),
    };
    const out = await this.appointments.bookAs(tx, { kind: 'ai', agentId: p.agentId }, p.key, input, facts, { type, agendaId: target.agendaId, timeZone, canForce: false, rules: rulesOf(type) });
    const row = out.appt ?? out.twin!;
    return done(row, type.name, out.appt !== null, Math.max(0, wanted.length - offsets.length));
  }

  // ------------------------------------------------------------------ citas que el cliente ya tiene (PR 7)

  /**
   * Las próximas citas del contacto de la conversación que el agente podría cambiar: de los tipos que tiene permitidos, vigentes, con alguna regla de IA que lo admita. Solo del contacto de ESTA
   * conversación (nunca de otro) y solo las que aún no empezaron. El orden (hora y luego id) es el que les da su código A1, A2…
   */
  async upcoming(p: { conversationId: string; allowedTypeIds: readonly string[]; limit?: number }): Promise<{ timeZone: string; items: AiContactAppointment[] }> {
    const timeZone = (await this.directory.current()).timeZone;
    if (p.allowedTypeIds.length === 0) return { timeZone, items: [] };
    const items = await this.db.withTenant(async (tx) => {
      const conv = await this.conversation(tx, p.conversationId, false);
      if (!conv || conv.contactDeleted) return [];
      const rows = await tx
        .select({ id: appointments.id, startsAt: appointments.startsAt, typeName: appointmentTypes.name, canReschedule: appointmentTypes.aiCanReschedule, canCancel: appointmentTypes.aiCanCancel, reasonRequired: appointmentTypes.aiCancelRequiresReason })
        .from(appointments)
        .innerJoin(appointmentTypes, and(eq(appointmentTypes.organizationId, appointments.organizationId), eq(appointmentTypes.id, appointments.typeId)))
        .where(and(eq(appointments.contactId, conv.contactId), eq(appointments.status, 'scheduled'), gt(appointments.startsAt, new Date()), inArray(appointments.typeId, [...p.allowedTypeIds]), isNull(appointmentTypes.archivedAt)))
        .orderBy(asc(appointments.startsAt), asc(appointments.id))
        .limit(Math.min(p.limit ?? 5, 10));
      return rows.filter((r) => r.canReschedule || r.canCancel);
    });
    return { timeZone, items };
  }

  /**
   * Las videollamadas del contacto de ESTA conversación que aún no terminan (también la que ya empezó: es cuando más se pide el enlace), de cualquier tipo: es de solo lectura y el cliente ya recibió ese
   * enlace al agendar, así que no depende de lo que el agente pueda agendar o cambiar.
   */
  async meetings(p: { conversationId: string; limit?: number }): Promise<{ timeZone: string; items: AiContactMeeting[] }> {
    const timeZone = (await this.directory.current()).timeZone;
    const items = await this.db.withTenant(async (tx) => {
      const conv = await this.conversation(tx, p.conversationId, false);
      if (!conv || conv.contactDeleted) return [];
      const rows = await tx
        .select({ typeName: appointments.kind, startsAt: appointments.startsAt, state: appointmentCalendarEvents.meetingState, url: appointmentCalendarEvents.meetingUrl })
        .from(appointments)
        .leftJoin(appointmentCalendarEvents, and(eq(appointmentCalendarEvents.organizationId, appointments.organizationId), eq(appointmentCalendarEvents.appointmentId, appointments.id)))
        .where(and(eq(appointments.contactId, conv.contactId), eq(appointments.status, 'scheduled'), eq(appointments.videoCall, true), sql`${appointments.startsAt} + make_interval(mins => ${appointments.durationMinutes}) > now()`))
        .orderBy(asc(appointments.startsAt), asc(appointments.id))
        .limit(Math.min(p.limit ?? 3, 10));
      return rows.map((r): AiContactMeeting => {
        const url = r.state === 'ready' ? meetUrlOf(r.url) : null;
        return { typeName: r.typeName, startsAt: r.startsAt, url, state: url ? 'ready' : r.state === 'failed' || r.state === 'ready' ? 'failed' : 'pending' };
      });
    });
    return { timeZone, items };
  }

  /**
   * Reprograma una cita que el cliente ya tiene. La cita tiene que ser de ESTE contacto y de un tipo que el agente tenga permitido (si no, «no encontré esa cita»: la misma respuesta para una cita de
   * otro contacto, de otra empresa o inexistente). Reglas del tipo para la IA: puede reprogramar, anticipación mínima (la cita actual no puede estar más cerca), máximo de reprogramaciones y, para la hora
   * nueva, las mismas reglas que al agendar. El asesor y la agenda no cambian.
   */
  async reschedule(p: { conversationId: string; appointmentId: string; allowedTypeIds: readonly string[]; startsAt: Date }): Promise<AiRescheduleResult> {
    const timeZone = (await this.directory.current()).timeZone;
    try {
      const made = await this.db.withTenant((tx) => this.rescheduleIn(tx, p, timeZone));
      if ('status' in made) return made;
      return { status: 'rescheduled', appointmentId: made.id, typeName: made.typeName, previousStartsAt: made.previous, startsAt: made.startsAt, timeZone, withAdvisor: made.withAdvisor, video: made.video, videoUrl: made.videoUrl };
    } catch (e) {
      return this.explain(e);
    }
  }

  private async rescheduleIn(tx: TenantTx, p: Parameters<AiBookingService['reschedule']>[0], timeZone: string): Promise<{ id: string; typeName: string; previous: Date; startsAt: Date; withAdvisor: boolean; video: boolean; videoUrl: string | null } | AiRefused> {
    const conv = await this.conversation(tx, p.conversationId, true);
    if (!conv) return refused('conversation_closed', 'La conversación ya no está disponible');
    if (conv.contactDeleted) return refused('conversation_closed', 'El contacto ya no está disponible');
    // Los recordatorios de la cita nueva salen por esta conversación: con el consentimiento retirado o la conexión apagada no se mueve nada por aquí
    if (conv.consent === 'revoked') return refused('consent_revoked', 'El contacto pidió no recibir mensajes: la cita solo la puede cambiar una persona', { transfer: true });
    if (conv.channelState !== 'active') return refused('channel_off', 'La conexión de esta conversación está desactivada: la cita solo la puede cambiar una persona', { transfer: true });
    const found = await this.owned(tx, conv.contactId, p.appointmentId, p.allowedTypeIds);
    if ('status' in found) return found;
    const { cur, type } = found;
    const now = Date.now();
    if (!type.aiCanReschedule) return refused('not_allowed', `Las citas de «${type.name}» no se pueden reprogramar por aquí: pasa la conversación a una persona`, { transfer: true });
    if (cur.startsAt.getTime() - now < type.aiMinNoticeMinutes * 60_000) return refused('too_close', `Falta menos de ${minutesText(type.aiMinNoticeMinutes)} para esa cita: ya no se puede cambiar por aquí, pasa la conversación a una persona`, { transfer: true });
    if (cur.rescheduleCount >= type.aiMaxReschedules) return refused('max_reschedules', `Esa cita ya se cambió ${cur.rescheduleCount} ${cur.rescheduleCount === 1 ? 'vez' : 'veces'}, que es lo máximo por aquí: pasa la conversación a una persona`, { transfer: true });
    if (Math.floor(cur.startsAt.getTime() / 60_000) === Math.floor(p.startsAt.getTime() / 60_000)) return refused('same_time', 'La cita ya está a esa hora: no hay nada que cambiar');
    const next = await this.appointments.rescheduleAi(tx, { cur, startsAt: p.startsAt, timeZone, queueId: conv.queueId, facts: { provider: conv.provider, source: conv.source, lastInboundAt: conv.lastInboundAt }, rules: rulesOf(type) });
    const [link] = next.videoCall ? await tx.select({ state: appointmentCalendarEvents.meetingState, url: appointmentCalendarEvents.meetingUrl }).from(appointmentCalendarEvents).where(eq(appointmentCalendarEvents.appointmentId, next.id)).limit(1) : [];
    const videoUrl = link?.state === 'ready' ? meetUrlOf(link.url) : null;
    return { id: next.id, typeName: type.name, previous: cur.startsAt, startsAt: next.startsAt, withAdvisor: next.ownerId !== null, video: next.videoCall, videoUrl };
  }

  /**
   * Cancela una cita que el cliente ya tiene (mismo alcance y mismas reglas de anticipación que reprogramar). Si el tipo exige motivo, sin él no se cancela y se le pide al cliente. No se puede deshacer.
   * Cancelar no manda nada al cliente, así que sigue siendo posible con el consentimiento retirado.
   */
  async cancel(p: { conversationId: string; appointmentId: string; allowedTypeIds: readonly string[]; reason: string }): Promise<AiCancelResult> {
    const timeZone = (await this.directory.current()).timeZone;
    try {
      const made = await this.db.withTenant((tx) => this.cancelIn(tx, p));
      if ('status' in made) return made;
      return { status: 'cancelled', appointmentId: made.id, typeName: made.typeName, startsAt: made.startsAt, timeZone };
    } catch (e) {
      return this.explain(e);
    }
  }

  private async cancelIn(tx: TenantTx, p: Parameters<AiBookingService['cancel']>[0]): Promise<{ id: string; typeName: string; startsAt: Date } | AiRefused> {
    const conv = await this.conversation(tx, p.conversationId, true);
    if (!conv) return refused('conversation_closed', 'La conversación ya no está disponible');
    if (conv.contactDeleted) return refused('conversation_closed', 'El contacto ya no está disponible');
    const found = await this.owned(tx, conv.contactId, p.appointmentId, p.allowedTypeIds);
    if ('status' in found) return found;
    const { cur, type } = found;
    if (!type.aiCanCancel) return refused('not_allowed', `Las citas de «${type.name}» no se pueden cancelar por aquí: pasa la conversación a una persona`, { transfer: true });
    if (cur.startsAt.getTime() - Date.now() < type.aiMinNoticeMinutes * 60_000) return refused('too_close', `Falta menos de ${minutesText(type.aiMinNoticeMinutes)} para esa cita: ya no se puede cancelar por aquí, pasa la conversación a una persona`, { transfer: true });
    const reason = p.reason.trim();
    if (type.aiCancelRequiresReason && reason === '') return refused('reason_required', 'Para cancelar esta cita hace falta el motivo: pregúntale al cliente por qué la cancela y vuelve a intentarlo');
    const next = await this.appointments.cancelAi(tx, { cur, reason: reason === '' ? 'Cancelada a pedido del cliente (agente de IA)' : reason });
    return { id: next.id, typeName: type.name, startsAt: next.startsAt };
  }

  /**
   * La cita, bloqueada, solo si es de este contacto, sigue agendada, no ha empezado y es de un tipo vigente que el agente tiene permitido. Todo lo demás responde igual («no encontré esa cita»): la IA no
   * puede saber si existe una cita de otro contacto o de otra empresa.
   */
  private async owned(tx: TenantTx, contactId: string, appointmentId: string, allowed: readonly string[], lock = true): Promise<{ cur: typeof appointments.$inferSelect; type: TypeRow } | AiRefused> {
    const missing = refused('not_found', 'No encontré esa cita entre las del cliente: usa uno de los códigos de la lista');
    const q = tx
      .select()
      .from(appointments)
      .where(and(eq(appointments.id, appointmentId), eq(appointments.contactId, contactId), eq(appointments.status, 'scheduled'), gt(appointments.startsAt, new Date())))
      .limit(1);
    const [cur] = lock ? await q.for('update') : await q;
    if (!cur || !cur.typeId || !allowed.includes(cur.typeId)) return missing;
    const [type] = await tx.select().from(appointmentTypes).where(and(eq(appointmentTypes.id, cur.typeId), isNull(appointmentTypes.archivedAt))).limit(1);
    return type ? { cur, type } : missing;
  }

  /** Los errores de agendar, dichos como la IA los necesita (con las horas libres cercanas cuando la hora no sirve). */
  private explain(e: unknown): AiRefused {
    if (isBookingBusy(e)) return refused('busy', 'Hay otra reserva en curso en esa agenda: vuelve a intentarlo en un momento');
    if (e instanceof ConflictError) {
      const alternatives = e.details.filter((d) => d.path === 'alternatives').map((d) => new Date(d.message));
      if (e.code === 'PERSON_BUSY' || e.code === 'AGENDA_FULL' || e.code === 'SLOT_UNAVAILABLE') return refused('slot_unavailable', e.message, { alternatives });
      if (e.code === 'VIDEO_CALL_UNAVAILABLE') return refused('video_unavailable', 'Este tipo de cita es una videollamada pero el calendario de Google no está conectado: la conversación debe pasar a una persona', { transfer: true });
      return refused('invalid', e.message);
    }
    if (e instanceof ValidationError) return refused('invalid', e.details[0]?.message ?? 'Los datos de la cita no son válidos');
    throw e;
  }

  // ------------------------------------------------------------------ piezas

  /** El tipo, si existe, está vigente, la IA puede agendarlo y el agente lo tiene permitido. Todo lo demás responde igual. */
  private async type(tx: TenantTx, typeId: string, allowed: readonly string[]): Promise<TypeRow | AiRefused> {
    const [t] = allowed.includes(typeId) ? await tx.select().from(appointmentTypes).where(and(eq(appointmentTypes.id, typeId), isNull(appointmentTypes.archivedAt), eq(appointmentTypes.aiCanBook, true))).limit(1) : [];
    return t ?? refused('type_not_allowed', 'Ese tipo de cita no está disponible para agendar');
  }

  /**
   * Dónde cae la cita. Agenda compartida: esa agenda (vigente) y, si la conversación tiene responsable, también él. Agenda del responsable: sin responsable no hay agenda con la que ofrecer horas y la
   * conversación debe pasar a una persona (D13). Sin conversación (simulador) la agenda personal es la de la empresa.
   */
  private async target(tx: TenantTx, agenda: AiAgendaSetting, ownerId: string | null, hasConversation: boolean): Promise<{ agendaId: string | null; ownerId: string | null } | AiRefused> {
    if (agenda.mode === 'shared') {
      const [a] = agenda.agendaId ? await tx.select({ id: agendas.id }).from(agendas).where(and(eq(agendas.id, agenda.agendaId), isNull(agendas.archivedAt))).limit(1) : [];
      return a ? { agendaId: a.id, ownerId } : refused('no_agenda', 'La agenda de este agente ya no existe: la conversación debe pasar a una persona', { transfer: true });
    }
    if (hasConversation && ownerId === null) return refused('no_agenda', 'Esta conversación todavía no tiene responsable, así que no hay una agenda con horas que ofrecer: la conversación debe pasar a una persona', { transfer: true });
    return { agendaId: null, ownerId };
  }

  /** La conversación con lo que hace falta para agendar; con `lock`, bloqueada hasta el fin de la transacción (como cuando agenda una persona). Cerrada o eliminada = no disponible. */
  private async conversation(tx: TenantTx, id: string, lock: boolean) {
    const q = tx
      .select({ id: conversations.id, status: conversations.status, contactId: conversations.contactId, ownerId: conversations.ownerId, queueId: conversations.queueId, channelId: conversations.channelAccountId, lastInboundAt: conversations.lastInboundAt, provider: channelAccounts.provider, channelStatus: channelAccounts.status, channelDeleted: channelAccounts.deletedAt, source: contacts.source, consent: contacts.consent, contactDeleted: contacts.deletedAt })
      .from(conversations)
      .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
      .innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId)))
      .where(and(eq(conversations.id, id), isNull(conversations.deletedAt)))
      .orderBy(asc(conversations.id))
      .limit(1);
    const [r] = lock ? await q.for('update', { of: conversations }) : await q;
    if (!r || r.status === 'closed') return null;
    return { ...r, channelState: r.channelDeleted !== null ? ('removed' as const) : r.channelStatus === 'active' ? ('active' as const) : ('disabled' as const), contactDeleted: r.contactDeleted !== null };
  }
}
