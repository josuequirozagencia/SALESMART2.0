import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { humanOwner } from '../agent-seats';
import { agendas, appointments, appointmentTypes, calendarConnections, channelAccounts, contacts, conversations, Database, messages, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { addDays, instantAt, localDate, type LocalDate } from '../../time/zone';
import { CalendarSyncService } from '../calendar';
import { OrgDirectoryService } from '../organizations';
import { AppointmentNoticesService } from './appointment-notices.service';
import { AppointmentsService, CONFIRMATION_DEFAULT, CONFIRMATION_DEFAULT_VIDEO, type BookingFacts } from './appointments.service';
import type { CreateAppointmentDto } from './appointments.dto';
import { BookingService, isBookingBusy, parseDay, type BookingRules } from './booking.service';

/** Días que se miran por consulta y cuántas veces se avanza si no hay nada libre. */
const PAGE_DAYS = 14;
const MAX_PAGES = 4;
/** Las horas se muestran cada media hora (cada 15 minutos si la cita dura menos). */
const STEP_MINUTES = 30;
/** Cuánto espera el visitante el enlace de la videollamada; si tarda más, le llega por WhatsApp. */
const VIDEO_WAIT_MS = 8_000;

/** Lo que el formulario tiene configurado. */
export interface FormAgenda {
  readonly typeId: string;
  readonly agendaId: string | null;
  /** El asesor fijo del formulario: sin agenda compartida, se ofrecen sus horas. */
  readonly ownerId: string | null;
  readonly queueId: string | null;
  /** Días y horas propios del formulario; null = los de la agenda. */
  readonly days: number[][][] | null;
}
type TypeRow = typeof appointmentTypes.$inferSelect;
interface Resolved {
  readonly type: TypeRow;
  readonly agendaId: string | null;
  /** Solo en la agenda personal. */
  readonly ownerId: string | null;
}
/** Lo que la página necesita saber de la cita antes de elegir la hora. */
export interface FormAgendaInfo {
  readonly typeName: string;
  readonly durationMinutes: number;
  readonly timeZone: string;
  readonly modality: TypeRow['modality'];
}
export interface FormSlots extends FormAgendaInfo {
  readonly days: Array<{ date: string; slots: string[] }>;
  /** Desde qué día seguir buscando; null = no hay más allá del horizonte del tipo. */
  readonly nextFrom: string | null;
}
export interface FormBooked extends FormAgendaInfo {
  readonly appointmentId: string;
  readonly startsAt: Date;
  readonly video: { state: 'none' | 'pending' | 'ready' | 'failed'; url: string | null } | null;
  /** Dirección, teléfono o enlace propio del tipo de cita. */
  readonly place: string | null;
  /** Saldrá una confirmación por WhatsApp. */
  readonly whatsapp: boolean;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const dayText = (d: LocalDate): string => `${d.y}-${pad(d.m)}-${pad(d.d)}`;
const rulesOf = (t: TypeRow): BookingRules => ({ minNoticeMinutes: t.minNoticeMinutes, horizonDays: t.horizonDays });
/** La llave de la cita sale del envío: un envío reserva a lo sumo una cita y repetirlo devuelve la misma. */
export const formBookingKey = (submissionId: string): string => `form:${submissionId}`;

/**
 * El visitante de un formulario público que agenda (ADR-104). Como la IA, **siempre reserva por el mismo camino que una persona** (`AppointmentsService.bookAs`: candados, etiqueta, `Schedule` a Meta, etapa de
 * cita, Google y recordatorios) y cumpliendo las reglas del tipo. De las citas ajenas solo sale «esta hora está libre». Corre dentro del `TenantContext` de quien llama (la empresa sale del token del formulario).
 */
@Injectable()
export class FormBookingService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AppointmentsService) private readonly appointments: AppointmentsService,
    @Inject(BookingService) private readonly booking: BookingService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(AppointmentNoticesService) private readonly notices: AppointmentNoticesService,
    @Optional() @Inject(CalendarSyncService) private readonly calendar?: CalendarSyncService,
  ) {}

  /** ¿Se puede agendar con esta configuración? Null si el tipo o la agenda se archivaron o no queda nadie a quien agendarle: el formulario sigue recibiendo leads sin calendario. */
  async info(a: FormAgenda): Promise<FormAgendaInfo | null> {
    const dir = await this.directory.current();
    const r = await this.db.withTenant((tx) => this.resolve(tx, a, dir.assignable));
    return r ? { typeName: r.type.name, durationMinutes: r.type.durationMinutes, timeZone: dir.timeZone, modality: r.type.modality } : null;
  }

  /** Lo que le falta a la configuración para poder ofrecer horas, dicho para quien edita el formulario. */
  async problem(tx: TenantTx, a: FormAgenda, assignable: ReadonlySet<string>): Promise<string | null> {
    if (await this.resolve(tx, a, assignable)) return null;
    const [t] = await tx.select({ id: appointmentTypes.id }).from(appointmentTypes).where(and(eq(appointmentTypes.id, a.typeId), isNull(appointmentTypes.archivedAt))).limit(1);
    if (!t) return 'El tipo de cita de la agenda está archivado: elige otro';
    return a.agendaId ? 'La agenda elegida está archivada: elige otra' : 'Elige una agenda compartida o un asesor fijo para ofrecer sus horas';
  }

  private async resolve(tx: TenantTx, a: FormAgenda, assignable: ReadonlySet<string>): Promise<Resolved | null> {
    const [type] = await tx.select().from(appointmentTypes).where(and(eq(appointmentTypes.id, a.typeId), isNull(appointmentTypes.archivedAt))).limit(1);
    if (!type) return null;
    const wanted = a.agendaId ?? type.defaultAgendaId;
    if (wanted) {
      const [g] = await tx.select({ id: agendas.id }).from(agendas).where(and(eq(agendas.id, wanted), isNull(agendas.archivedAt))).limit(1);
      if (g) return { type, agendaId: g.id, ownerId: null };
      if (a.agendaId) return null;
    }
    return a.ownerId && assignable.has(a.ownerId) ? { type, agendaId: null, ownerId: a.ownerId } : null;
  }

  /** Las horas libres desde un día (o desde hoy), agrupadas por día en la zona de la empresa. Si no hay ninguna en dos semanas, sigue buscando un poco más adelante. */
  async slots(a: FormAgenda, fromDay: string | null, now = new Date()): Promise<FormSlots> {
    const dir = await this.directory.current();
    const timeZone = dir.timeZone;
    const today = localDate(now, timeZone);
    let from: LocalDate = fromDay ? parseDay(fromDay) : today;
    if (dayText(from) < dayText(today)) from = today;
    return this.db.withTenant(async (tx) => {
      const r = await this.resolve(tx, a, dir.assignable);
      if (!r) throw new NotFoundError();
      const horizon = now.getTime() + r.type.horizonDays * 86_400_000;
      const days = new Map<string, Date[]>();
      let next: LocalDate | null = from;
      for (let i = 0; i < MAX_PAGES && next !== null && days.size === 0; i++) {
        const start = instantAt(next, 0, timeZone);
        const end = addDays(next, PAGE_DAYS);
        const until = instantAt(end, 0, timeZone);
        const found = start.getTime() >= horizon ? [] : await this.booking.slots(tx, { agendaId: r.agendaId, ownerId: r.ownerId, queueId: a.queueId, timeZone, days: a.days }, rulesOf(r.type), r.type.durationMinutes, { from: start, until }, PAGE_DAYS * 96, now);
        for (const s of found) {
          const day = dayText(localDate(s.startsAt, timeZone));
          days.set(day, [...(days.get(day) ?? []), s.startsAt]);
        }
        next = until.getTime() < horizon ? end : null;
      }
      return {
        typeName: r.type.name,
        durationMinutes: r.type.durationMinutes,
        timeZone,
        modality: r.type.modality,
        days: [...days].map(([date, all]) => {
          // Menos horas que elegir: las de en punto y y media, salvo que ese día no haya ninguna o la cita sea más corta
          const round = r.type.durationMinutes < STEP_MINUTES ? all : all.filter((d) => localDate(d, timeZone).minutes % STEP_MINUTES === 0);
          return { date, slots: (round.length > 0 ? round : all).map((d) => d.toISOString()) };
        }),
        nextFrom: next ? dayText(next) : null,
      };
    });
  }

  /**
   * Reserva la hora para el contacto de un envío. `openConversation` abre (o reutiliza) la conversación por la que saldrá la confirmación, dentro de la misma transacción; sin ella la cita queda enlazada a la
   * conversación abierta más reciente del contacto, si la hay. En una agenda compartida atiende el responsable del contacto si puede a esa hora; si no, la cita queda sin asesor y se avisa a la administración.
   */
  async book(p: {
    agenda: FormAgenda;
    formId: string;
    submissionId: string;
    contactId: string;
    /** El correo que dejó en este envío: a él van los correos de la cita, aunque su ficha tenga otro. */
    email?: string | null;
    startsAt: Date;
    confirm: { template: { id: string; params: Record<string, string> } | null; openConversation: (tx: TenantTx, ownerId: string | null) => Promise<string | null> } | null;
  }): Promise<FormBooked> {
    const dir = await this.directory.current();
    let made: { row: typeof appointments.$inferSelect; type: TypeRow; created: boolean };
    try {
      made = await this.attempt(p, dir, true);
    } catch (e) {
      // El responsable del contacto está ocupado, pero la agenda compartida tiene cupo: la hora que vio el visitante se respeta y la cita queda sin asesor
      if (!(e instanceof ConflictError && e.code === 'PERSON_BUSY')) throw this.explain(e);
      made = await this.attempt(p, dir, false).catch((again: unknown) => {
        throw this.explain(again);
      });
    }
    const { row, type } = made;
    if (made.created && row.ownerId === null) await this.notices.unassigned(row.id);
    const video = row.videoCall ? ((await this.calendar?.syncNow(row.id, VIDEO_WAIT_MS)) ?? { state: 'pending' as const, url: null }) : type.modality === 'video' ? { state: 'failed' as const, url: null } : null;
    return { appointmentId: row.id, typeName: type.name, durationMinutes: row.durationMinutes, timeZone: dir.timeZone, modality: type.modality, startsAt: row.startsAt, video, place: type.modality === 'video' ? null : type.location, whatsapp: row.confirmationState !== null && row.confirmationState !== 'skipped' };
  }

  private attempt(p: Parameters<FormBookingService['book']>[0], dir: { timeZone: string; assignable: ReadonlySet<string> }, withOwner: boolean): Promise<{ row: typeof appointments.$inferSelect; type: TypeRow; created: boolean }> {
    return this.db.withTenant((tx) => this.bookIn(tx, p, dir, withOwner));
  }

  private async bookIn(tx: TenantTx, p: Parameters<FormBookingService['book']>[0], dir: { timeZone: string; assignable: ReadonlySet<string> }, withOwner: boolean): Promise<{ row: typeof appointments.$inferSelect; type: TypeRow; created: boolean }> {
    const key = formBookingKey(p.submissionId);
    const r = await this.resolve(tx, p.agenda, dir.assignable);
    if (!r) throw new ConflictError('BOOKING_UNAVAILABLE', 'La agenda de este formulario no está disponible por ahora');
    const { type } = r;
    // Dos reservas del mismo contacto a la vez se ponen en fila: así el máximo de citas activas no se puede saltar
    const [contact] = await tx.select({ ownerId: contacts.ownerId, source: contacts.source }).from(contacts).where(and(eq(contacts.id, p.contactId), isNull(contacts.deletedAt))).limit(1).for('update');
    if (!contact) throw new NotFoundError();
    const [prior] = await tx.select().from(appointments).where(eq(appointments.idempotencyKey, key)).limit(1);
    if (prior) return { row: prior, type, created: false };
    const [active] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(appointments)
      .where(and(eq(appointments.contactId, p.contactId), eq(appointments.typeId, type.id), eq(appointments.status, 'scheduled'), sql`${appointments.startsAt} > now()`));
    if ((active?.n ?? 0) >= type.maxActivePerContact) throw new ConflictError('ALREADY_BOOKED', 'Ya tienes una cita agendada. Si necesitas cambiarla, escríbenos');

    const lead = await humanOwner(tx, contact.ownerId); // ADR-101: un agente de IA no atiende citas
    let ownerId = r.ownerId;
    if (r.agendaId && withOwner && lead && dir.assignable.has(lead)) {
      const fit = await this.booking.personFit(tx, { userId: lead, queueId: p.agenda.queueId, timeZone: dir.timeZone, startsAt: p.startsAt, durationMinutes: type.durationMinutes });
      if (fit === 'ok') ownerId = lead;
    }

    const opened = p.confirm ? await p.confirm.openConversation(tx, ownerId ?? lead) : null;
    const conv = await this.conversation(tx, p.contactId, opened);
    const facts: BookingFacts = { conversationId: conv?.id ?? null, contactId: p.contactId, ownerId, queueId: conv?.queueId ?? p.agenda.queueId, channelId: conv?.channelId ?? null, lastInboundAt: conv?.lastInboundAt ?? null, provider: conv?.provider ?? null, source: contact.source, clientEmail: p.email ?? null };

    // Sin Google conectado la cita se guarda igual (el lead no se pierde), sin videollamada, y el equipo lo ve en la conversación
    const wantsVideo = type.modality === 'video';
    const video = wantsVideo && (await this.googleReady(tx));
    let text: string | null = opened ? (type.confirmationText ?? (video ? CONFIRMATION_DEFAULT_VIDEO : CONFIRMATION_DEFAULT)) : null;
    if (text && !video) text = text.split('\n').filter((l) => !/\{\{\s*enlace_videollamada\s*\}\}/i.test(l)).join('\n').trim() || CONFIRMATION_DEFAULT;
    const input: CreateAppointmentDto = {
      conversation_id: conv?.id ?? '',
      starts_at: p.startsAt.toISOString(),
      duration_minutes: type.durationMinutes,
      type_id: type.id,
      agenda_id: r.agendaId,
      reminders: this.appointments.reminderPlan(facts, p.startsAt, type.reminderOffsets, new Date()),
      ...(video ? { video_call: true } : {}),
      ...(text ? { confirmation_text: text } : {}),
    };
    const out = await this.appointments.bookAs(tx, { kind: 'form', formId: p.formId }, key, input, facts, { type, agendaId: r.agendaId, timeZone: dir.timeZone, canForce: false, rules: rulesOf(type), days: p.agenda.days, ...(opened && p.confirm?.template ? { confirmationTemplate: p.confirm.template } : {}) });
    if (out.appt && conv && wantsVideo && !video) {
      await tx.insert(messages).values({ conversationId: conv.id, channelAccountId: conv.channelId, direction: 'out', senderType: 'system', kind: 'note', body: 'El cliente agendó una videollamada desde el formulario, pero Google Calendar no está conectado: envíale el enlace de la reunión.', status: 'internal', sentAt: new Date() });
    }
    return { row: out.appt ?? out.twin!, type, created: out.appt !== null };
  }

  private async googleReady(tx: TenantTx): Promise<boolean> {
    const [cal] = await tx.select({ status: calendarConnections.status }).from(calendarConnections).limit(1);
    return cal?.status === 'connected';
  }

  private async conversation(tx: TenantTx, contactId: string, id: string | null): Promise<{ id: string; queueId: string | null; channelId: string; lastInboundAt: Date | null; provider: string } | null> {
    const [c] = await tx
      .select({ id: conversations.id, queueId: conversations.queueId, channelId: conversations.channelAccountId, lastInboundAt: conversations.lastInboundAt, provider: channelAccounts.provider })
      .from(conversations)
      .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
      .where(id ? eq(conversations.id, id) : and(eq(conversations.contactId, contactId), ne(conversations.status, 'closed'), isNull(conversations.deletedAt), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active')))
      .orderBy(desc(conversations.lastMessageAt))
      .limit(1);
    return c ?? null;
  }

  /** Los errores de la reserva dichos para un visitante: nada de «quien atiende» ni de reglas internas; las horas libres cercanas se conservan. */
  private explain(e: unknown): unknown {
    if (isBookingBusy(e)) return new ConflictError('BOOKING_BUSY', 'Otra persona está reservando en este momento: inténtalo de nuevo');
    if (e instanceof ConflictError && (e.code === 'PERSON_BUSY' || e.code === 'AGENDA_FULL' || e.code === 'SLOT_UNAVAILABLE')) {
      return new ConflictError('SLOT_TAKEN', 'Esa hora ya no está disponible: elige otra', e.details.filter((d) => d.path === 'alternatives'));
    }
    if (e instanceof ValidationError) return new ConflictError('SLOT_TAKEN', 'Esa hora ya no está disponible: elige otra');
    return e;
  }
}
