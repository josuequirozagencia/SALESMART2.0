import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { uuidv7 } from '@sales-smart/shared';
import { and, asc, eq, gte, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';
import { isAgentSeat } from '../agent-seats';
import { agendas, appointmentCalendarEvents, appointmentTypes, appointmentReminders, appointments, auditLogs, calendarConnections, channelAccounts, contacts, conversations, Database, messages, messageTemplates, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { AttributionService } from '../attribution';
import { writeAudit } from '../audit';
import { CalendarSyncService, meetUrlOf } from '../calendar';
import { ContactOwnerChangedBus, type ContactOwnerChanged } from '../contacts';
import { CustomValuesService } from '../custom-fields';
import { DomainEventBus, type AppointmentEventType, type AppointmentFacts } from '../events';
import { BUILT_IN_VARIABLES, customKeysIn, resolveQuickReply, variablesIn } from '../quick-replies';
import { supportsTemplates } from '../conversations';
import { hasWindow, loadConversation, scopeOf, WINDOW_MS, type InboxAccess } from '../inbox';
import { OpportunitiesService } from '../opportunities';
import { OrgDirectoryService, OrgMembersService, pendingPerson } from '../organizations';
import { RealtimeService } from '../realtime';
import { ConversationOwnerBus, type ConversationOwned } from '../queues';
import { renderedText, TemplatesService, type TemplateView } from '../templates';
import { AppointmentMailService, EMAIL_DEFAULT_OFFSETS, type AppointmentEmailView } from './appointment-mail.service';
import { AppointmentAssignmentService } from './appointment-assignment.service';
import { AppointmentNoticesService } from './appointment-notices.service';
import { formatWhen, whenParts } from './appointment-text';
import { MAX_AGENDA_DAYS, type AvailabilityQuery, type CancelAppointmentDto, type CreateAppointmentDto, type ListAppointmentsQuery, type UpdateAppointmentDto } from './appointments.dto';
import { BookingService, isBookingBusy, parseDay, type BookingRules, type DayAvailability } from './booking.service';

/** Tope de recordatorios por cita (ADR-13): 3; 5 si la fuente es WhatsApp QR, Messenger o Instagram. Hoy solo existe WhatsApp oficial, pero la regla ya queda aplicada. */
export const REMINDER_LIMIT = 3;
export const REMINDER_LIMIT_EXTENDED = 5;
const EXTENDED_SOURCES: ReadonlySet<string> = new Set(['whatsapp_qr', 'evolution', 'waha', 'messenger', 'instagram']);
/** Margen antes de que cierre la ventana de 24 h en que todavía se confía en poder escribir con texto libre. */
export const WINDOW_MARGIN_MS = 60_000;
/** Un recordatorio que sale con más retraso que esto (p. ej. tras una caída del proceso) ya no se envía: «en 1 hora» llegaría desfasado. */
export const REMINDER_MAX_LATE_MS = 30 * 60_000;
export const REMINDER_BATCH = 50;
/** Las citas no se agendan en el pasado: se deja un minuto de tolerancia para el reloj del navegador. */
const PAST_TOLERANCE_MS = 60_000;

/** Variables propias de una cita en los mensajes de confirmación (además de las del contacto y `{{contact.<campo>}}`). */
export const APPOINTMENT_VARIABLES = ['fecha', 'hora', 'tipo', 'hecho', 'asesor', 'agenda', 'enlace_videollamada'] as const;
/** Textos de confirmación por omisión: la persona los edita en el formulario «Agendar». */
export const CONFIRMATION_DEFAULT = 'Tu cita quedó agendada para {{fecha}} a las {{hora}}.';
export const CONFIRMATION_DEFAULT_VIDEO = `${CONFIRMATION_DEFAULT}\nAquí está el enlace de la videollamada: {{enlace_videollamada}}`;
/** El mensaje corto que lleva solo el enlace cuando este llegó después de enviar la confirmación. */
export const CONFIRMATION_LINK_FOLLOWUP = 'Aquí está el enlace de tu videollamada: {{enlace_videollamada}}';
/** Cuánto se espera el enlace de Meta antes de enviar la confirmación sin él (llega aparte cuando esté listo). */
export const CONFIRMATION_WAIT_MS = 2 * 60_000;
/** Pasado este tiempo desde que se agendó, el enlace que llegue tarde ya no se manda aparte. */
export const CONFIRMATION_FOLLOWUP_MAX_MS = 30 * 60_000;
export const CONFIRMATION_BATCH = 20;

export interface ReminderView {
  id: string;
  offset_minutes: number;
  send_at: string;
  status: 'scheduled' | 'sent' | 'skipped' | 'failed' | 'cancelled';
  via: 'text' | 'template' | null;
  /** Por qué no salió (código). */
  reason: string | null;
  /** Estado de entrega del mensaje que se creó (`queued`, `sent`, `delivered`, `read`, `failed`); null si todavía no salió. */
  delivery: string | null;
}
export interface AppointmentView {
  id: string;
  contact: { id: string; name: string };
  conversation_id: string | null;
  owner: { id: string; name: string } | null;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  kind: string;
  /** El tipo de cita de la empresa (V28); nulo en las citas antiguas cuyo texto no corresponde a ningún tipo. */
  type: { id: string; name: string; modality: string } | null;
  /** La agenda compartida donde está la cita; nulo = la agenda personal de su asesor. */
  agenda: { id: string; name: string } | null;
  notes: string | null;
  status: 'scheduled' | 'completed' | 'cancelled';
  cancel_reason: string | null;
  created_at: string;
  reminders: ReminderView[];
  reminder_offsets: number[];
  reminder_template: { id: string; name: string } | null;
  can: { edit: boolean; cancel: boolean; complete: boolean };
  /** Google Calendar (67c): si esta cita se envía y cómo va. `state` null = todavía sin sincronizar (p. ej. no había calendario conectado). */
  calendar: { enabled: boolean; state: 'off' | 'pending' | 'synced' | 'failed' | 'gone' | null };
  /** Videollamada con Google Meet (V28): `state` `pending` mientras Google prepara el enlace, `ready` con la dirección, `failed` con el motivo (se puede reintentar). */
  video: { enabled: boolean; state: 'none' | 'pending' | 'ready' | 'failed'; url: string | null; error: string | null };
  /** Cómo va el mensaje de confirmación al cliente; null si no se pidió. */
  confirmation: { state: 'pending' | 'sent' | 'sent_awaiting_link' | 'skipped'; reason: string | null } | null;
  /** Los correos al cliente y cómo va cada uno (ADR-106). */
  emails: AppointmentEmailView[];
  /** Quién hizo qué (V28 PR 7): cómo se creó y si la IA la reprogramó o la canceló (para «Creada/Reprogramada/Cancelada por IA»). */
  origin: { created_via: 'manual' | 'ai' | 'automation' | 'form'; rescheduled_by_ai: boolean; cancelled_by_ai: boolean; reschedule_count: number };
}
export interface AppointmentOptions {
  timezone: string;
  /** Tope de recordatorios para esta conversación. */
  max_reminders: number;
  /** Falso en las cuentas conectadas con Zernio mientras no haya plantillas (82.4): los recordatorios solo pueden salir dentro de las 24 h. */
  templates_available: boolean;
  window: { open: boolean; expires_at: string | null };
  /** Plantillas aprobadas de la conexión (para los recordatorios fuera de la ventana de 24 h). */
  templates: Array<Pick<TemplateView, 'id' | 'name' | 'language' | 'category' | 'body' | 'variables'>>;
  blocked: 'unassigned' | 'not_owner' | 'channel_off' | null;
  /** La conversación no tiene asesor: solo se puede agendar en una agenda compartida y la cita queda sin asesor (V28; solo la administración). */
  needs_agenda: boolean;
  /** Estado del calendario de Google de la empresa, para el interruptor «Crear evento en Google Calendar». */
  calendar: { state: 'connected' | 'needs_reconnect' | 'pending_calendar' | 'none' };
  /** ¿Se puede ofrecer la videollamada de Google Meet? (calendario conectado). */
  video: { available: boolean };
  /** Textos de confirmación por omisión y las variables que admiten. */
  confirmation: { default_text: string; default_text_video: string; variables: string[] };
  /** Tipos de cita vigentes de la empresa y agendas compartidas vigentes (V28): con ellos se llena «Agendar». Sin tipos, la interfaz ofrece la lista de siempre. */
  types: Array<{ id: string; name: string; modality: string; duration_minutes: number; default_agenda_id: string | null; confirmation_enabled: boolean; email_enabled: boolean; confirmation_text: string | null; reminder_offsets: number[] }>;
  agendas: Array<{ id: string; name: string }>;
}
export interface AppointmentList {
  items: AppointmentView[];
  /** Zona horaria de la empresa: en ella se muestra la agenda. */
  timezone: string;
}

/** Quién consulta: con `appointments.view_all` ve y gestiona las de toda la empresa; sin él, solo las suyas (como responsable). */
export interface AppointmentScope {
  readonly userId: string;
  readonly viewAll: boolean;
}

type Row = typeof appointments.$inferSelect;
type TypeRow = typeof appointmentTypes.$inferSelect;

/** Quién agenda (V28, PR 6): una persona (con su alcance), la IA (el agente que atiende la conversación) o el visitante de un formulario público (ADR-104). Fija el origen de la auditoría, `created_by` y `created_via`. */
export type AppointmentActor = { readonly kind: 'user'; readonly userId: string } | { readonly kind: 'ai'; readonly agentId: string } | { readonly kind: 'form'; readonly formId: string };
const ACTOR_VIA = { user: 'manual', ai: 'ai', form: 'form' } as const;
const ACTOR_SOURCE = { user: 'manual', ai: 'ai', form: 'api' } as const;

/** Los hechos de la conversación con que se agenda: los da quien llama (una persona, con la conversación que puede ver, o la IA, con la que atiende). */
export interface BookingFacts {
  /** Nula solo en la cita de un formulario sin conexión de WhatsApp (ADR-104): sin conversación no hay recordatorios ni confirmación por chat. */
  readonly conversationId: string | null;
  readonly contactId: string;
  readonly ownerId: string | null;
  readonly queueId: string | null;
  readonly channelId: string | null;
  readonly lastInboundAt: Date | null;
  /** Proveedor de la conexión (`meta`, `evolution`, `zernio`…): decide si hay ventana de 24 h y plantillas. */
  readonly provider: string | null;
  /** Fuente del contacto (tope de recordatorios). */
  readonly source: string | null;
  /** El correo que dejó el cliente en un formulario (ADR-106); sin él se usa el de su ficha. */
  readonly clientEmail?: string | null;
}
const AUDIT = 'appointment';
/** Cómo se cuenta en la nota interna quién se hizo cargo de la conversación. */
const ADOPTED_BY: Record<ConversationOwned['how'], string> = { distributed: 'recibió', taken: 'tomó', accepted: 'aceptó', transferred: 'recibió' };
type Created = { appointment: AppointmentView; created: boolean };

export { formatWhen, whenParts } from './appointment-text';
export const reminderText = (kind: string, at: Date, timeZone: string): string => `Recordatorio: tienes una cita (${kind}) el ${formatWhen(at, timeZone)}. Si no puedes asistir, avísanos por aquí.`;

/**
 * Citas y recordatorios (M6.3, ADR-13/18/51; F13). La cita pertenece a quien atiende la conversación; con ella: etiqueta «Cita agendada», la oportunidad pasa a la etapa de cita
 * del pipeline (si la hay), el evento `Schedule` a Meta se encola por la CITA (aunque no haya etapa de cita) y los recordatorios quedan programados. El tope de recordatorios y la
 * regla de la ventana de 24 h se validan AQUÍ (la interfaz solo ayuda). Una cita no se borra: se cancela o se completa; cancelar o reprogramar cancela los recordatorios pendientes.
 * La empresa sale SIEMPRE de TenantContext; lo que la persona no ve responde 404.
 */
@Injectable()
export class AppointmentsService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttributionService) private readonly attribution: AttributionService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(BookingService) private readonly booking: BookingService,
    @Inject(AppointmentAssignmentService) private readonly assignment: AppointmentAssignmentService,
    @Inject(AppointmentNoticesService) private readonly notices: AppointmentNoticesService,
    @Inject(AppointmentMailService) private readonly mails: AppointmentMailService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    /** Google Calendar (67b, ADR-67): cada cambio de una cita se anota para reconciliarla con el calendario conectado. Opcional: sin el módulo de calendario no pasa nada. */
    @Optional() @Inject(CalendarSyncService) private readonly calendar?: CalendarSyncService,
    /** Traspaso de citas (V28, D15): cuando cambia el responsable de un contacto, sus citas abiertas pasan al nuevo. */
    @Optional() @Inject(ContactOwnerChangedBus) private readonly ownerChanged?: ContactOwnerChangedBus,
    /** Los hechos de las citas (V28, PR 5b): a ellos reaccionan las automatizaciones. */
    @Optional() @Inject(DomainEventBus) private readonly events?: DomainEventBus,
    /** Una cita sin asesor pasa a quien se hace cargo de la conversación (V28, PR 5b). */
    @Optional() @Inject(ConversationOwnerBus) private readonly conversationOwned?: ConversationOwnerBus,
  ) {}

  onModuleInit(): void {
    this.ownerChanged?.subscribe((tx, e) => this.followOwner(tx, e));
    this.conversationOwned?.subscribe((tx, e) => this.adoptOwnerless(tx, e));
  }

  /**
   * Las citas abiertas SIN asesor del contacto (agendadas en una agenda compartida antes de que nadie atendiera el chat) pasan a quien recibe, toma o acepta la conversación, siempre que atienda
   * a esa hora y no tenga otra cita: a diferencia del traspaso (D15), aquí no se crea ningún choque. Las que no puede atender siguen sin asesor y queda dicho en una nota interna.
   */
  private async adoptOwnerless(tx: TenantTx, e: ConversationOwned): Promise<void> {
    const rows = await tx
      .select({ id: appointments.id, ownerId: appointments.ownerId, conversationId: appointments.conversationId, calendarSync: appointments.calendarSync, startsAt: appointments.startsAt, durationMinutes: appointments.durationMinutes })
      .from(appointments)
      .where(and(eq(appointments.contactId, e.contactId), eq(appointments.status, 'scheduled'), isNull(appointments.ownerId)))
      .orderBy(asc(appointments.startsAt), asc(appointments.id))
      .for('update');
    if (rows.length === 0) return;
    await this.booking.lockPeople(tx, [e.userId]);
    const refused = new Set<'busy' | 'off_hours'>();
    for (const a of rows) {
      const fit = await this.booking.personFit(tx, { userId: e.userId, queueId: e.queueId, timeZone: e.timeZone, startsAt: a.startsAt, durationMinutes: a.durationMinutes, excludeId: a.id });
      if (fit === 'ok') await this.assignment.moveOwner(tx, a, e.userId, e.how === 'distributed' ? 'automation' : 'manual', `La cita que estaba sin asesor quedó con quien ${ADOPTED_BY[e.how]} la conversación.`);
      else refused.add(fit);
    }
    // Al aceptar no se repite la nota: ya quedó cuando la conversación le llegó
    if (refused.size === 0 || e.how === 'accepted') return;
    const [conv] = await tx.select({ channelId: conversations.channelAccountId }).from(conversations).where(eq(conversations.id, e.conversationId)).limit(1);
    if (!conv) return;
    const why = [refused.has('busy') ? 'ya tiene otra cita a esa hora' : '', refused.has('off_hours') ? 'no atiende a esa hora' : ''].filter(Boolean).join(' o ');
    await tx.insert(messages).values({ conversationId: e.conversationId, channelAccountId: conv.channelId, direction: 'out', senderType: 'system', kind: 'note', body: `Hay una cita de este contacto que sigue sin asesor: quien ${ADOPTED_BY[e.how]} la conversación ${why}.`, status: 'internal', sentAt: new Date() });
  }

  /**
   * Traspaso de citas (V28, D15). Dentro de la transacción que cambia al responsable del contacto: sus citas ABIERTAS pasan al nuevo responsable (auditado con el mismo origen), el evento de Google se
   * actualiza (el asesor va en su descripción), la persona recibe un aviso y, si ya tenía otra cita a esa hora, queda dicho en la nota interna y se avisa a la administración: NO se bloquea el
   * traspaso. Las ya cerradas no se tocan.
   */
  private async followOwner(tx: TenantTx, e: ContactOwnerChanged): Promise<void> {
    if (await isAgentSeat(tx, e.to)) return; // ADR-101: un agente de IA no atiende citas: las que había siguen con su asesor
    const rows = await tx
      .select({ id: appointments.id, ownerId: appointments.ownerId, conversationId: appointments.conversationId, calendarSync: appointments.calendarSync, startsAt: appointments.startsAt, durationMinutes: appointments.durationMinutes })
      .from(appointments)
      .where(and(eq(appointments.contactId, e.contactId), eq(appointments.status, 'scheduled'), sql`${appointments.ownerId} IS DISTINCT FROM ${e.to}`))
      .orderBy(asc(appointments.startsAt), asc(appointments.id))
      .for('update');
    for (const a of rows) {
      const [clash] = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(and(eq(appointments.ownerId, e.to), eq(appointments.status, 'scheduled'), ne(appointments.id, a.id), lt(appointments.startsAt, new Date(a.startsAt.getTime() + a.durationMinutes * 60_000)), sql`${appointments.startsAt} + make_interval(mins => ${appointments.durationMinutes}) > ${a.startsAt.toISOString()}::timestamptz`))
        .limit(1);
      await this.assignment.moveOwner(tx, a, e.to, e.source, `Una cita de este contacto pasó a su nuevo responsable.${clash ? ' Ojo: ya tenía otra cita a esa hora.' : ''}`);
      if (clash) this.notices.clashAfterCommit(a.id);
    }
  }

  // ------------------------------------------------------------------ opciones del formulario

  async options(access: InboxAccess, conversationId: string): Promise<AppointmentOptions> {
    const tz = (await this.directory.current()).timeZone;
    const base = await this.db.withTenant(async (tx) => {
      const scope = scopeOf(access);
      const { c, channel, contactSource } = await this.loadWithSource(tx, scope, conversationId);
      let blocked: AppointmentOptions['blocked'] = null;
      const agendaRows = await tx.select({ id: agendas.id, name: agendas.name }).from(agendas).where(isNull(agendas.archivedAt)).orderBy(asc(sql`lower(${agendas.name})`));
      // Sin asesor solo agenda la administración, y en una agenda compartida (V28): la cita queda sin asesor hasta que alguien lo ponga
      const needsAgenda = c.ownerId === null && scope.viewAll && agendaRows.length > 0;
      if (c.ownerId === null) blocked = needsAgenda ? (channel.state !== 'active' ? 'channel_off' : null) : 'unassigned';
      else if (c.ownerId !== scope.userId && !scope.viewAll) blocked = 'not_owner';
      else if (channel.state !== 'active') blocked = 'channel_off';
      const [cal] = await tx.select({ status: calendarConnections.status }).from(calendarConnections).limit(1);
      const calendar: AppointmentOptions['calendar']['state'] = !cal || cal.status === 'disconnected' ? 'none' : (cal.status as 'connected' | 'needs_reconnect' | 'pending_calendar');
      const types = await tx
        .select({ id: appointmentTypes.id, name: appointmentTypes.name, modality: appointmentTypes.modality, durationMinutes: appointmentTypes.durationMinutes, defaultAgendaId: appointmentTypes.defaultAgendaId, confirmationEnabled: appointmentTypes.confirmationEnabled, emailEnabled: appointmentTypes.emailEnabled, confirmationText: appointmentTypes.confirmationText, reminderOffsets: appointmentTypes.reminderOffsets })
        .from(appointmentTypes)
        .where(isNull(appointmentTypes.archivedAt))
        .orderBy(asc(sql`lower(${appointmentTypes.name})`));
      const end = c.lastInboundAt ? c.lastInboundAt.getTime() + WINDOW_MS : null;
      const open = end !== null && end > Date.now();
      // GoHighLevel no tiene la ventana de 24 h de WhatsApp oficial (M7.4): los recordatorios salen como texto cuando toque
      // Solo WhatsApp oficial tiene ventana de 24 h y plantillas: WhatsApp por QR y GoHighLevel envían texto cuando toque
      const noWindow = contactSource.provider !== null && !hasWindow(contactSource.provider);
      const templatesAvailable = channel.provider !== 'zernio';
      return { channelId: c.channelAccountId, noWindow, templatesAvailable, needsAgenda, blocked, calendar, types, agendas: agendaRows, max: this.limitFor(contactSource.provider, contactSource.source), window: noWindow ? { open: true, expires_at: null } : { open, expires_at: end !== null ? new Date(end).toISOString() : null } };
    });
    // Las plantillas existen solo en WhatsApp oficial: pedirlas de un canal QR o de GoHighLevel daba 404 y el formulario no cargaba
    const list = base.blocked === 'channel_off' || base.noWindow || !base.templatesAvailable ? { items: [] } : await this.templates.forChannel(base.channelId);
    return {
      timezone: tz,
      max_reminders: base.max,
      templates_available: base.templatesAvailable,
      window: base.window,
      templates: list.items.filter((t) => t.sendable).map((t) => ({ id: t.id, name: t.name, language: t.language, category: t.category, body: t.body, variables: t.variables })),
      blocked: base.blocked,
      needs_agenda: base.needsAgenda,
      calendar: { state: base.calendar },
      video: { available: base.calendar === 'connected' },
      confirmation: { default_text: CONFIRMATION_DEFAULT, default_text_video: CONFIRMATION_DEFAULT_VIDEO, variables: [...BUILT_IN_VARIABLES, ...APPOINTMENT_VARIABLES] },
      types: base.types.map((t) => ({ id: t.id, name: t.name, modality: t.modality, duration_minutes: t.durationMinutes, default_agenda_id: t.defaultAgendaId, confirmation_enabled: t.confirmationEnabled, email_enabled: t.emailEnabled, confirmation_text: t.confirmationText, reminder_offsets: t.reminderOffsets })),
      agendas: base.agendas,
    };
  }

  // ------------------------------------------------------------------ crear

  async create(access: InboxAccess, key: string, input: CreateAppointmentDto, canForce = false): Promise<Created> {
    // La zona horaria es de identidad: se lee ANTES de la transacción de negocio
    const timeZone = (await this.directory.current()).timeZone;
    const run = (): Promise<Created> => this.db.withTenant((tx) => this.createIn(tx, access, key, input, { timeZone, canForce }));
    try {
      const out = await run();
      // «Cita sin asesor» va a la administración: sus nombres son de identidad, así que sale después de confirmar
      if (out.created && out.appointment.owner === null) await this.notices.unassigned(out.appointment.id);
      return await this.hydrate(out);
    } catch (e) {
      // Dos peticiones con la misma llave a la vez: gana una y la otra devuelve lo mismo
      if (this.isKeyClash(e)) return this.hydrate(await this.db.withTenant((tx) => this.replay(tx, scopeOf(access), key, input)));
      throw this.bookingError(e);
    }
  }

  /** La espera del bloqueo de una reserva que venció se dice como lo que es: «hay otra reserva en curso». */
  private bookingError(e: unknown): unknown {
    return isBookingBusy(e) ? new ConflictError('AGENDA_BUSY', 'Hay otra reserva en curso en esa agenda: vuelve a intentarlo') : e;
  }

  // ------------------------------------------------------------------ horas libres

  /**
   * Las horas libres de un día para una cita nueva (de una conversación) o para reprogramar una que ya existe (no se pisa a sí misma). Solo dice libre u ocupado: nada de las citas ajenas.
   */
  async availability(access: InboxAccess, scope: AppointmentScope, q: AvailabilityQuery): Promise<DayAvailability & { timezone: string }> {
    const timeZone = (await this.directory.current()).timeZone;
    const date = parseDay(q.date);
    return this.db.withTenant(async (tx) => {
      let target: { agendaId: string | null; ownerId: string | null; conversationId: string | null; queueId: string | null };
      let excludeId: string | undefined;
      if (q.appointment_id) {
        const a = await this.visible(tx, scope, q.appointment_id);
        const conv = a.conversationId ? await this.conversationFacts(tx, a.conversationId) : null;
        target = { agendaId: a.agendaId, ownerId: a.ownerId, conversationId: a.conversationId, queueId: conv?.queueId ?? null };
        excludeId = a.id;
      } else {
        const { c } = await this.loadWithSource(tx, scopeOf(access), q.conversation_id!);
        const { agendaId } = await this.resolveBooking(tx, undefined, q.agenda_id ?? null);
        const ownerId = (await isAgentSeat(tx, c.ownerId)) ? scope.userId : c.ownerId;
        this.assertBookable(ownerId, agendaId, { userId: scope.userId, viewAll: access.viewAll });
        target = { agendaId, ownerId, conversationId: c.id, queueId: c.queueId };
      }
      const day = await this.booking.day(tx, { agendaId: target.agendaId, ownerId: target.ownerId, queueId: target.queueId, timeZone }, date, q.duration_minutes, new Date(), excludeId);
      return { timezone: timeZone, ...day };
    });
  }

  private async replay(tx: TenantTx, scope: { userId: string; viewAll: boolean }, key: string, input: CreateAppointmentDto): Promise<Created> {
    const [found] = await tx.select().from(appointments).where(eq(appointments.idempotencyKey, key)).limit(1);
    if (!found) throw new ConflictError('IDEMPOTENCY_CONFLICT', 'Esa llave ya se usó en otra operación');
    this.assertSameRequest(found, scope.userId, input);
    return { appointment: (await this.viewMany(tx, [found.id], scope))[0]!, created: false };
  }

  private async createIn(tx: TenantTx, access: InboxAccess, key: string, input: CreateAppointmentDto, o: { timeZone: string; canForce: boolean }): Promise<Created> {
    const scope = scopeOf(access);
    const [prior] = await tx.select().from(appointments).where(eq(appointments.idempotencyKey, key)).limit(1);
    if (prior) {
      this.assertSameRequest(prior, scope.userId, input);
      return { appointment: (await this.viewMany(tx, [prior.id], scope))[0]!, created: false };
    }

    const { c, channel, contactSource } = await this.loadWithSource(tx, scope, input.conversation_id, true);
    const { type, agendaId } = await this.resolveBooking(tx, input.type_id, input.agenda_id);
    // ADR-101: en un chat de la IA, quien agenda a mano es quien atiende la cita
    const ownerId = (await isAgentSeat(tx, c.ownerId)) ? scope.userId : c.ownerId;
    this.assertBookable(ownerId, agendaId, scope);
    if (channel.state !== 'active') throw new ConflictError('CHANNEL_DISABLED', 'La conexión de WhatsApp de esta conversación está desactivada: no se podrían enviar los recordatorios');

    const facts: BookingFacts = { conversationId: c.id, contactId: c.contactId, ownerId, queueId: c.queueId, channelId: c.channelAccountId, lastInboundAt: c.lastInboundAt, provider: contactSource.provider, source: contactSource.source };
    const made = await this.bookAs(tx, { kind: 'user', userId: scope.userId }, key, input, facts, { type, agendaId, timeZone: o.timeZone, canForce: o.canForce });
    if (made.twin) {
      this.assertSameRequest(made.twin, scope.userId, input);
      return { appointment: (await this.viewMany(tx, [made.twin.id], scope))[0]!, created: false };
    }
    return { appointment: (await this.viewMany(tx, [made.appt!.id], scope))[0]!, created: true };
  }

  /**
   * El NÚCLEO de agendar (V28, PR 6): lo comparten la persona y la IA. Quien llama ya comprobó lo suyo (alcance, responsable, conexión, consentimiento); aquí está lo común: recordatorios, videollamada,
   * confirmación, reserva atómica con sus bloqueos, la cita, los recordatorios, la auditoría con el origen del actor y los efectos de agendar (etiqueta, `Schedule` a Meta, etapa de cita, Google, hecho
   * para las reglas). Con `rules` (la IA y los formularios) se exige además horario, anticipación, horizonte y rejilla. Si otra petición con la MISMA llave ganó la carrera, devuelve esa cita en `twin`.
   */
  async bookAs(tx: TenantTx, actor: AppointmentActor, key: string, input: CreateAppointmentDto, f: BookingFacts, o: { type: TypeRow | null; agendaId: string | null; timeZone: string; canForce: boolean; rules?: BookingRules; days?: number[][][] | null; confirmationTemplate?: { id: string; params: Record<string, string> } }): Promise<{ appt: Row | null; twin: Row | null }> {
    const { type, agendaId } = o;
    const userId = actor.kind === 'user' ? actor.userId : null;
    const source = ACTOR_SOURCE[actor.kind];
    const now = new Date();
    const startsAt = new Date(input.starts_at);
    this.assertFuture(startsAt, now);
    const offsets = [...(input.reminders ?? [])].sort((a, b) => b - a);
    const tpl = await this.checkReminders(tx, { offsets, startsAt, now, channelId: f.channelId ?? '', lastInboundAt: f.lastInboundAt, noWindow: f.provider !== null && !hasWindow(f.provider), templatesAvailable: f.provider !== 'zernio', limit: this.limitFor(f.provider, f.source), templateId: input.reminder_template_id ?? null, params: input.reminder_params ?? {} });

    const video = input.video_call === true;
    if (video) await this.assertVideoAvailable(tx, input.calendar_event);
    const confirmation = input.confirmation_text ?? null;
    if (confirmation !== null) this.assertConfirmationText(confirmation, video);

    const durationMinutes = input.duration_minutes ?? type?.durationMinutes ?? 30;
    // La reserva es atómica (V28, D11/D14): se toman los bloqueos y solo entonces se mira si cabe. Mientras se esperaba, otra petición con la MISMA llave pudo crear la cita
    let twin: Row | undefined;
    const forced = await this.booking.reserve(tx, { agendaId, ownerId: f.ownerId, queueId: f.queueId, timeZone: o.timeZone, startsAt, durationMinutes, force: input.force === true, canForce: o.canForce, ...(o.rules ? { rules: o.rules } : {}), ...(o.days ? { days: o.days } : {}) }, async () => {
      [twin] = await tx.select().from(appointments).where(eq(appointments.idempotencyKey, key)).limit(1);
      return twin !== undefined;
    });
    if (twin) return { appt: null, twin };

    // Correos (ADR-106): a mano se respeta lo elegido al agendar (encendidos por omisión, con los recordatorios de la cita); la IA y los formularios usan los del tipo (sin el recorte de la ventana de WhatsApp) o los de siempre
    const emailOffsets = actor.kind === 'user' ? ((input.client_emails ?? type?.emailEnabled ?? true) ? offsets : null) : type?.emailEnabled === false ? null : type && type.reminderOffsets.length > 0 ? [...type.reminderOffsets].sort((x, y) => y - x) : [...EMAIL_DEFAULT_OFFSETS];
    const [a] = await tx
      .insert(appointments)
      .values({
        contactId: f.contactId,
        conversationId: f.conversationId,
        ownerId: f.ownerId,
        startsAt,
        durationMinutes,
        // El tipo de la empresa manda sobre el texto libre; sus mensajes se COPIAN a la cita (D17): editar el tipo después no cambia lo ya programado
        kind: type?.name ?? input.kind ?? 'Cita',
        typeId: type?.id ?? null,
        agendaId,
        reminderText: type?.reminderText ?? null,
        clientEmail: f.clientEmail ?? null,
        emailReminderOffsets: emailOffsets,
        notes: input.notes ?? null,
        reminderOffsets: offsets,
        reminderTemplateId: tpl ? input.reminder_template_id! : null,
        reminderParams: tpl ? (input.reminder_params ?? {}) : {},
        calendarSync: video || input.calendar_event !== false,
        videoCall: video,
        confirmationText: confirmation,
        confirmationState: confirmation !== null ? 'pending' : null,
        confirmationTemplateId: confirmation !== null ? (o.confirmationTemplate?.id ?? null) : null,
        confirmationParams: confirmation !== null ? (o.confirmationTemplate?.params ?? {}) : {},
        idempotencyKey: key,
        createdBy: userId,
        createdVia: ACTOR_VIA[actor.kind],
      })
      .returning();
    const appt = a!;
    await this.insertReminders(tx, appt.id, offsets, startsAt, now);
    await this.mails.booked(tx, appt, { offsets: emailOffsets }, now);
    await writeAudit(tx, { entityType: AUDIT, entityId: appt.id, newValue: { starts_at: startsAt.toISOString(), kind: appt.kind, type_id: appt.typeId, agenda_id: appt.agendaId, owner_id: appt.ownerId, reminders: offsets, video_call: video, confirmation: confirmation !== null, ...(actor.kind === 'ai' ? { agent_id: actor.agentId } : actor.kind === 'form' ? { form_id: actor.formId } : {}) }, source });
    if (forced) await writeAudit(tx, { entityType: AUDIT, entityId: appt.id, field: 'forced', newValue: forced, source });

    // Efectos de agendar (F13): etiqueta + Schedule a Meta por la CITA, y la oportunidad pasa a la etapa de cita
    await this.attribution.onAppointmentCreated(tx, { contactId: appt.contactId, appointmentId: appt.id, startsAt, queueId: f.queueId }, now);
    const oppId = await this.opportunities.moveToAppointmentStage(tx, appt.contactId, userId);
    if (oppId) await tx.update(appointments).set({ opportunityId: oppId }).where(eq(appointments.id, appt.id));
    await this.calendar?.markDirty(tx, appt.id, appt.calendarSync);
    if (f.conversationId) this.realtime?.touchHere(f.conversationId);
    // Al final: las condiciones de una regla ven ya la etiqueta y la etapa que dejó la cita
    await this.emit(tx, 'appointment_scheduled', appt);
    return { appt, twin: null };
  }

  /**
   * Los «N minutos antes» que SÍ pueden salir para una cita agendada sin elegir plantilla (la IA): los que caen en el futuro y, en WhatsApp oficial, dentro de la ventana de 24 h; con el tope del canal.
   * Los demás se descartan (quien llama lo dice): la IA no puede escoger una plantilla de Meta.
   */
  reminderPlan(f: Pick<BookingFacts, 'provider' | 'source' | 'lastInboundAt'>, startsAt: Date, offsets: readonly number[], now: Date): number[] {
    const windowEnd = f.provider !== null && !hasWindow(f.provider) ? Number.POSITIVE_INFINITY : f.lastInboundAt ? f.lastInboundAt.getTime() + WINDOW_MS - WINDOW_MARGIN_MS : Number.NEGATIVE_INFINITY;
    return [...offsets]
      .sort((a, b) => b - a)
      .filter((o) => startsAt.getTime() - o * 60_000 > now.getTime() && startsAt.getTime() - o * 60_000 <= windowEnd)
      .slice(0, this.limitFor(f.provider, f.source));
  }

  /** La cita tal como la ve la administración (sin recortar por persona): para quien agenda sin una persona delante (la IA). */
  async viewOne(tx: TenantTx, id: string): Promise<AppointmentView> {
    return (await this.viewMany(tx, [id], { userId: '', viewAll: true }))[0]!;
  }

  /** Quién puede agendar en esta conversación. Sin asesor, solo la administración y en una agenda compartida (V28): la personal es la de una persona. */
  private assertBookable(ownerId: string | null, agendaId: string | null, scope: { userId: string; viewAll: boolean }): void {
    if (ownerId === null) {
      if (scope.viewAll && agendaId !== null) return;
      throw new ConflictError('CONVERSATION_UNASSIGNED', scope.viewAll ? 'La conversación aún no tiene asesor: asígnala, o agenda en una agenda compartida' : 'La conversación aún no tiene asesor: asígnala o tómala antes de agendar');
    }
    if (ownerId !== scope.userId && !scope.viewAll) throw new ForbiddenError('NOT_OWNER', 'Solo quien tiene asignada la conversación, o un administrador, puede agendar la cita');
  }

  /** Anuncia el hecho de una cita dentro de la transacción que lo causa (V28, PR 5b). Cada reprogramación es un hecho distinto. */
  private async emit(tx: TenantTx, type: AppointmentEventType, a: Row): Promise<void> {
    await this.events?.emit(tx, {
      type,
      contactId: a.contactId,
      appointmentId: a.id,
      key: type === 'appointment_rescheduled' ? `${type}:${a.id}:${uuidv7()}` : `${type}:${a.id}`,
      typeId: a.typeId,
      agendaId: a.agendaId,
      ownerId: a.ownerId,
      createdVia: a.createdVia as AppointmentFacts['createdVia'],
      status: a.status as AppointmentFacts['status'],
    });
  }

  /**
   * El tipo y la agenda elegidos al agendar (V28). Un tipo archivado o de otra empresa responde igual que uno inexistente. Sin agenda en la petición se usa la del tipo si sigue vigente. Las reglas del
   * tipo (duración mínima y máxima, anticipación, horizonte, citas activas por contacto) son de las reservas automáticas y de la disponibilidad; una persona que agenda a mano no las encuentra como tope.
   */
  private async resolveBooking(tx: TenantTx, typeId: string | undefined, agendaId: string | null | undefined): Promise<{ type: typeof appointmentTypes.$inferSelect | null; agendaId: string | null }> {
    let type: typeof appointmentTypes.$inferSelect | null = null;
    if (typeId) {
      const [t] = await tx.select().from(appointmentTypes).where(and(eq(appointmentTypes.id, typeId), isNull(appointmentTypes.archivedAt))).limit(1);
      if (!t) throw new ValidationError([{ path: 'type_id', code: 'not_found', message: 'Ese tipo de cita no existe o está archivado' }]);
      type = t;
    }
    const wanted = agendaId === undefined ? (type?.defaultAgendaId ?? null) : agendaId;
    if (!wanted) return { type, agendaId: null };
    const [a] = await tx.select({ id: agendas.id }).from(agendas).where(and(eq(agendas.id, wanted), isNull(agendas.archivedAt))).limit(1);
    if (!a && agendaId) throw new ValidationError([{ path: 'agenda_id', code: 'not_found', message: 'Esa agenda no existe o está archivada' }]);
    return { type, agendaId: a?.id ?? null };
  }

  // ------------------------------------------------------------------ editar / reprogramar / cancelar / completar

  /** Cambia la cita. Si cambia la hora, los recordatorios o la plantilla, los pendientes se cancelan y se rehacen con la hora nueva. */
  async update(scope: AppointmentScope, id: string, input: UpdateAppointmentDto, canForce = false): Promise<AppointmentView> {
    const timeZone = (await this.directory.current()).timeZone;
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        const cur = await this.lock(tx, scope, id);
        if (cur.status !== 'scheduled') throw new ConflictError('APPOINTMENT_CLOSED', 'La cita ya está cerrada: no se puede cambiar');
        const now = new Date();
        const startsAt = input.starts_at ? new Date(input.starts_at) : cur.startsAt;
        if (input.starts_at) this.assertFuture(startsAt, now);
        const offsets = input.reminders ? [...input.reminders].sort((a, b) => b - a) : cur.reminderOffsets;
        // Videollamada: solo se puede AÑADIR; y mientras la tenga, el evento en Google no se puede apagar
        if (input.video_call === false && cur.videoCall) throw new ValidationError([{ path: 'video_call', code: 'cannot_remove', message: 'No se puede quitar la videollamada: cancela la cita y vuelve a agendarla' }]);
        const addVideo = input.video_call === true && !cur.videoCall;
        if (input.calendar_event === false && (cur.videoCall || addVideo)) throw new ValidationError([{ path: 'calendar_event', code: 'required_for_video', message: 'La videollamada necesita el evento en Google Calendar' }]);
        if (addVideo) await this.assertVideoAvailable(tx, input.calendar_event);
        const calendarNext = addVideo ? true : input.calendar_event;
        // Solo se exige cupo cuando la cita pasa a ocupar un tiempo que antes no ocupaba (moverla o alargarla): lo ya agendado no se toca
        const durationMinutes = input.duration_minutes ?? cur.durationMinutes;
        const grows = startsAt.getTime() < cur.startsAt.getTime() || startsAt.getTime() + durationMinutes * 60_000 > cur.startsAt.getTime() + cur.durationMinutes * 60_000;
        let forced: 'full' | 'person_busy' | null = null;
        if (grows) {
          const conv = cur.conversationId ? await this.conversationFacts(tx, cur.conversationId) : null;
          forced = await this.booking.reserve(tx, { agendaId: cur.agendaId, ownerId: cur.ownerId, queueId: conv?.queueId ?? null, timeZone, startsAt, durationMinutes, excludeId: id, force: input.force === true, canForce });
        }
        const rebuild = input.starts_at !== undefined || input.reminders !== undefined || input.reminder_template_id !== undefined || input.reminder_params !== undefined;
        const set: Partial<typeof appointments.$inferInsert> = {};
        const audits: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
        const change = (field: string, col: keyof typeof appointments.$inferInsert, before: unknown, next: unknown) => {
          if (next === undefined || JSON.stringify(next) === JSON.stringify(before)) return;
          (set as Record<string, unknown>)[col] = next;
          audits.push({ field, oldValue: before, newValue: next });
        };
        if (input.starts_at && startsAt.getTime() !== cur.startsAt.getTime()) {
          set.startsAt = startsAt;
          set.rescheduleCount = cur.rescheduleCount + 1;
          audits.push({ field: 'starts_at', oldValue: cur.startsAt.toISOString(), newValue: startsAt.toISOString() });
        }
        change('duration_minutes', 'durationMinutes', cur.durationMinutes, input.duration_minutes);
        change('kind', 'kind', cur.kind, input.kind);
        change('notes', 'notes', cur.notes, input.notes);
        change('calendar_sync', 'calendarSync', cur.calendarSync, calendarNext);
        if (addVideo) change('video_call', 'videoCall', false, true);
        if (rebuild) {
          const conv = cur.conversationId ? await this.conversationFacts(tx, cur.conversationId) : null;
          if (offsets.length > 0 && !conv) throw new ConflictError('APPOINTMENT_NO_CONVERSATION', 'La cita no tiene conversación: no se pueden programar recordatorios');
          const templateId = input.reminder_template_id !== undefined ? input.reminder_template_id : cur.reminderTemplateId;
          const params = input.reminder_params ?? cur.reminderParams;
          const useTemplate = conv && offsets.length > 0 ? await this.checkReminders(tx, { offsets, startsAt, now, channelId: conv.channelId, lastInboundAt: conv.lastInboundAt, noWindow: !hasWindow(conv.provider), templatesAvailable: conv.provider !== 'zernio', limit: this.limitFor(conv.provider, conv.source), templateId, params }) : false;
          change('reminders', 'reminderOffsets', cur.reminderOffsets, offsets);
          if (input.reminders && cur.emailReminderOffsets) set.emailReminderOffsets = offsets;
          set.reminderTemplateId = useTemplate ? templateId : null;
          set.reminderParams = useTemplate ? params : {};
        }
        if (audits.length === 0 && !rebuild) return (await this.viewMany(tx, [id], scope))[0]!;
        await tx.update(appointments).set({ ...set, updatedAt: now }).where(eq(appointments.id, id));
        if (rebuild) {
          await this.cancelPending(tx, id, 'rescheduled', now);
          await this.insertReminders(tx, id, offsets, startsAt, now);
          await this.mails.changed(tx, { ...cur, startsAt }, { moved: set.startsAt !== undefined, offsets: set.emailReminderOffsets ?? cur.emailReminderOffsets }, now);
        }
        for (const a of audits) await writeAudit(tx, { entityType: AUDIT, entityId: id, field: a.field, oldValue: a.oldValue, newValue: a.newValue, source: 'manual' });
        if (forced) await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'forced', newValue: forced, source: 'manual' });
        await this.calendar?.markDirty(tx, id, calendarNext ?? cur.calendarSync);
        if (cur.conversationId) this.realtime?.touchHere(cur.conversationId);
        if (set.startsAt) await this.emit(tx, 'appointment_rescheduled', { ...cur, startsAt });
        return (await this.viewMany(tx, [id], scope))[0]!;
      }).catch((e: unknown) => { throw this.bookingError(e); }),
    );
  }

  async cancel(scope: AppointmentScope, id: string, input: CancelAppointmentDto): Promise<AppointmentView> {
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        const cur = await this.lock(tx, scope, id);
        if (cur.status === 'cancelled') throw new ConflictError('APPOINTMENT_ALREADY_CANCELLED', 'La cita ya estaba cancelada');
        if (cur.status === 'completed') throw new ConflictError('APPOINTMENT_CLOSED', 'La cita ya se completó: no se puede cancelar');
        const now = new Date();
        await tx.update(appointments).set({ status: 'cancelled', cancelledAt: now, cancelledBy: scope.userId, cancelReason: input.reason, updatedAt: now }).where(eq(appointments.id, id));
        await this.cancelPending(tx, id, 'appointment_cancelled', now);
        await this.mails.closed(tx, id, 'appointment_cancelled', now);
        await this.closeConfirmation(tx, id, 'appointment_cancelled');
        await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'status', oldValue: 'scheduled', newValue: 'cancelled', source: 'manual' });
        await this.calendar?.markDirty(tx, id, cur.calendarSync);
        if (cur.conversationId) this.realtime?.touchHere(cur.conversationId);
        await this.emit(tx, 'appointment_cancelled', { ...cur, status: 'cancelled' });
        return (await this.viewMany(tx, [id], scope))[0]!;
      }),
    );
  }

  /**
   * La IA reprograma una cita de su contacto (V28, PR 7). `cur` es la cita YA bloqueada por quien llama, que además comprobó sus permisos y reglas. Aquí está lo que es de la cita: la reserva atómica en la
   * MISMA agenda y con el MISMO asesor (la IA nunca cambia al asesor), las reglas del tipo para la hora nueva, los recordatorios rehechos, el conteo de reprogramaciones, la auditoría con origen `ai`, Google,
   * el hecho para las reglas y el aviso al asesor. Lanza lo mismo que agendar si la hora nueva no cabe.
   */
  async rescheduleAi(tx: TenantTx, p: { cur: Row; startsAt: Date; timeZone: string; queueId: string | null; facts: Pick<BookingFacts, 'provider' | 'source' | 'lastInboundAt'> | null; rules: BookingRules }): Promise<Row> {
    const { cur } = p;
    const now = new Date();
    this.assertFuture(p.startsAt, now);
    await this.booking.reserve(tx, { agendaId: cur.agendaId, ownerId: cur.ownerId, queueId: p.queueId, timeZone: p.timeZone, startsAt: p.startsAt, durationMinutes: cur.durationMinutes, excludeId: cur.id, force: false, canForce: false, rules: p.rules });
    // Los recordatorios que salieron con una plantilla elegida por una persona se conservan; los demás, solo los que pueden salir sin plantilla con la hora nueva
    const offsets = cur.reminderTemplateId ? cur.reminderOffsets : p.facts ? this.reminderPlan(p.facts, p.startsAt, cur.reminderOffsets, now) : [];
    const [next] = await tx.update(appointments).set({ startsAt: p.startsAt, rescheduleCount: cur.rescheduleCount + 1, reminderOffsets: offsets, updatedAt: now }).where(eq(appointments.id, cur.id)).returning();
    await this.cancelPending(tx, cur.id, 'rescheduled', now);
    await this.insertReminders(tx, cur.id, offsets, p.startsAt, now);
    await this.mails.changed(tx, next!, { moved: p.startsAt.getTime() !== cur.startsAt.getTime(), offsets: cur.emailReminderOffsets }, now);
    await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'starts_at', oldValue: cur.startsAt.toISOString(), newValue: p.startsAt.toISOString(), source: 'ai' });
    await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'reschedule_count', oldValue: cur.rescheduleCount, newValue: cur.rescheduleCount + 1, source: 'ai' });
    await this.calendar?.markDirty(tx, cur.id, cur.calendarSync);
    if (cur.conversationId) this.realtime?.touchHere(cur.conversationId);
    await this.emit(tx, 'appointment_rescheduled', next!);
    if (cur.ownerId) await this.notices.changed(tx, { appointmentId: cur.id, userId: cur.ownerId });
    return next!;
  }

  /** La IA cancela una cita de su contacto (V28, PR 7): sin autor (`cancelled_by` nulo) y con el motivo. Lo que sigue es lo mismo que cuando cancela una persona. */
  async cancelAi(tx: TenantTx, p: { cur: Row; reason: string }): Promise<Row> {
    const { cur } = p;
    const now = new Date();
    const [next] = await tx.update(appointments).set({ status: 'cancelled', cancelledAt: now, cancelledBy: null, cancelReason: p.reason, updatedAt: now }).where(eq(appointments.id, cur.id)).returning();
    await this.cancelPending(tx, cur.id, 'appointment_cancelled', now);
    await this.mails.closed(tx, cur.id, 'appointment_cancelled', now);
    await this.closeConfirmation(tx, cur.id, 'appointment_cancelled');
    await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'status', oldValue: 'scheduled', newValue: 'cancelled', source: 'ai' });
    await this.calendar?.markDirty(tx, cur.id, cur.calendarSync);
    if (cur.conversationId) this.realtime?.touchHere(cur.conversationId);
    await this.emit(tx, 'appointment_cancelled', next!);
    if (cur.ownerId) await this.notices.changed(tx, { appointmentId: cur.id, userId: cur.ownerId });
    return next!;
  }

  async complete(scope: AppointmentScope, id: string): Promise<AppointmentView> {
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        const cur = await this.lock(tx, scope, id);
        if (cur.status !== 'scheduled') throw new ConflictError('APPOINTMENT_CLOSED', 'La cita ya está cerrada');
        const now = new Date();
        await tx.update(appointments).set({ status: 'completed', completedAt: now, updatedAt: now }).where(eq(appointments.id, id));
        await this.cancelPending(tx, id, 'appointment_completed', now);
        await this.mails.closed(tx, id, 'appointment_completed', now);
        await this.closeConfirmation(tx, id, 'appointment_completed');
        await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'status', oldValue: 'scheduled', newValue: 'completed', source: 'manual' });
        await this.calendar?.markDirty(tx, id, cur.calendarSync);
        await this.emit(tx, 'appointment_completed', { ...cur, status: 'completed' });
        return (await this.viewMany(tx, [id], scope))[0]!;
      }),
    );
  }

  // ------------------------------------------------------------------ consultas

  async list(scope: AppointmentScope, q: ListAppointmentsQuery): Promise<AppointmentList> {
    const timeZone = (await this.directory.current()).timeZone;
    const from = q.from ? new Date(q.from) : new Date(Date.now() - 24 * 3_600_000);
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 31 * 24 * 3_600_000);
    if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > MAX_AGENDA_DAYS * 24 * 3_600_000) {
      throw new ValidationError([{ path: 'to', code: 'invalid_range', message: `El rango debe ser positivo y de máximo ${MAX_AGENDA_DAYS} días` }]);
    }
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        const conds: SQL[] = [gte(appointments.startsAt, from), lt(appointments.startsAt, to)];
        if (!scope.viewAll) conds.push(eq(appointments.ownerId, scope.userId));
        else if (q.owner_id) conds.push(eq(appointments.ownerId, q.owner_id));
        if (q.status) conds.push(eq(appointments.status, q.status));
        if (q.contact_id) conds.push(eq(appointments.contactId, q.contact_id));
        const rows = await tx.select({ id: appointments.id }).from(appointments).where(and(...conds)).orderBy(asc(appointments.startsAt), asc(appointments.id)).limit(500);
        return { items: await this.viewMany(tx, rows.map((r) => r.id), scope), timezone: timeZone };
      }),
    );
  }

  async get(scope: AppointmentScope, id: string): Promise<AppointmentView> {
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        await this.visible(tx, scope, id);
        return (await this.viewMany(tx, [id], scope))[0]!;
      }),
    );
  }

  // ------------------------------------------------------------------ envío de recordatorios (tarea periódica)

  /**
   * Una pasada de la tarea (bajo el TenantContext de la empresa): envía los recordatorios que ya les toca. Cada uno va en su `SAVEPOINT`. El recordatorio se crea como mensaje
   * AUTOMÁTICO en cola (no es una respuesta humana: no detiene el SLA ni mueve la conversación); lo envía el despachador de siempre y su estado de entrega es el del mensaje.
   * Dentro de la ventana de 24 h va como texto; fuera, con la plantilla de la cita; sin plantilla, queda `skipped` con el motivo. Devuelve cuántos resolvió.
   */
  async runDue(now: Date, timeZone: string, batch = REMINDER_BATCH, orgName = ''): Promise<number> {
    // Los nombres de las personas son de identidad: se leen ANTES de la transacción de negocio (los de los asesores de lo que ya toca enviar)
    const owners = await this.db.withTenant(async (tx) =>
      tx
        .select({ ownerId: appointments.ownerId })
        .from(appointmentReminders)
        .innerJoin(appointments, and(eq(appointments.organizationId, appointmentReminders.organizationId), eq(appointments.id, appointmentReminders.appointmentId)))
        .where(and(eq(appointmentReminders.status, 'scheduled'), sql`${appointmentReminders.sendAt} <= ${now.toISOString()}::timestamptz`, sql`${appointments.reminderText} IS NOT NULL`))
        .limit(batch),
    );
    const names = owners.length === 0 ? new Map<string, { name: string }>() : await this.members.labels([...new Set(owners.flatMap((o) => (o.ownerId ? [o.ownerId] : [])))]);
    return this.db.withTenant(async (tx) => {
      const due = await tx
        .select({ r: appointmentReminders, a: appointments })
        .from(appointmentReminders)
        .innerJoin(appointments, and(eq(appointments.organizationId, appointmentReminders.organizationId), eq(appointments.id, appointmentReminders.appointmentId)))
        .where(and(eq(appointmentReminders.status, 'scheduled'), sql`${appointmentReminders.sendAt} <= ${now.toISOString()}::timestamptz`))
        .orderBy(asc(appointmentReminders.sendAt), asc(appointmentReminders.id))
        .limit(batch)
        .for('update', { skipLocked: true, of: appointmentReminders });
      let n = 0;
      for (const { r, a } of due) {
        await tx.execute(sql`SAVEPOINT reminder_one`);
        try {
          const outcome = await this.deliver(tx, r, a, now, timeZone, { orgName, advisor: (a.ownerId ? names.get(a.ownerId)?.name : undefined) ?? 'tu asesor' });
          await tx.update(appointmentReminders).set({ status: outcome.status, via: outcome.via ?? null, messageId: outcome.messageId ?? null, reason: outcome.reason ?? null, resolvedAt: now }).where(eq(appointmentReminders.id, r.id));
          await tx.execute(sql`RELEASE SAVEPOINT reminder_one`);
          if (a.conversationId) this.realtime?.touchHere(a.conversationId);
          n += 1;
        } catch {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT reminder_one`);
          // Un fallo inesperado no se reintenta sin fin: queda `failed` y la persona lo ve
          await tx.update(appointmentReminders).set({ status: 'failed', reason: 'error', resolvedAt: now }).where(eq(appointmentReminders.id, r.id));
          n += 1;
        }
      }
      return n;
    });
  }

  private async deliver(
    tx: TenantTx,
    r: typeof appointmentReminders.$inferSelect,
    a: Row,
    now: Date,
    tz: string,
    who: { orgName: string; advisor: string },
  ): Promise<{ status: 'sent' | 'skipped'; via?: 'text' | 'template'; messageId?: string; reason?: string }> {
    if (a.status !== 'scheduled') return { status: 'skipped', reason: 'appointment_closed' };
    if (a.startsAt.getTime() <= now.getTime()) return { status: 'skipped', reason: 'expired' };
    if (now.getTime() - r.sendAt.getTime() > REMINDER_MAX_LATE_MS) return { status: 'skipped', reason: 'late' };
    if (!a.conversationId) return { status: 'skipped', reason: 'no_conversation' };
    const conv = await this.conversationFacts(tx, a.conversationId);
    if (!conv || conv.channelState !== 'active') return { status: 'skipped', reason: 'channel_off' };
    // Un contacto que pidió no recibir mensajes no recibe recordatorios (V28, decisión 16)
    if (conv.consent === 'revoked') return { status: 'skipped', reason: 'consent_revoked' };

    const windowOpen = !hasWindow(conv.provider) || (conv.lastInboundAt !== null && conv.lastInboundAt.getTime() + WINDOW_MS - WINDOW_MARGIN_MS > now.getTime());
    let kind: 'text' | 'template';
    let body: string;
    let meta: Record<string, unknown> = {};
    if (windowOpen) {
      kind = 'text';
      if (a.reminderText) {
        // El texto del tipo (congelado al agendar) con los datos de HOY: el nombre del asesor puede haber cambiado tras un traspaso
        const out = await this.typedReminder(tx, a, tz, who);
        if (out.missing.length > 0) return { status: 'skipped', reason: 'missing_variable' };
        body = out.text;
      } else {
        body = reminderText(a.kind, a.startsAt, tz) + (await this.meetingLine(tx, a));
      }
    } else if (a.reminderTemplateId && supportsTemplates(conv.provider)) {
      try {
        const row = await this.templates.getSendable(tx, conv.channelId, a.reminderTemplateId);
        const p = this.templates.prepare(row, a.reminderParams);
        kind = 'template';
        body = renderedText(p.rendered);
        meta = { template: { id: row.id, name: row.name, language: row.language, category: row.category, buttons: p.rendered.buttons, send: p.send } };
      } catch {
        return { status: 'skipped', reason: 'template_unavailable' };
      }
    } else {
      return { status: 'skipped', reason: 'window_closed' };
    }
    const [m] = await tx
      .insert(messages)
      .values({ conversationId: a.conversationId, channelAccountId: conv.channelId, direction: 'out', senderType: 'automation', kind, body, meta, status: 'queued', sentAt: now, attempts: 0, nextAttemptAt: now })
      .returning({ id: messages.id });
    return { status: 'sent', via: kind, messageId: m!.id };
  }

  /** El recordatorio de un tipo de cita: su texto con las variables resueltas con lo que se sabe hoy (contacto, asesor, agenda, enlace de la videollamada). */
  private async typedReminder(tx: TenantTx, a: Row, tz: string, who: { orgName: string; advisor: string }): Promise<{ text: string; missing: string[] }> {
    const text = a.reminderText ?? '';
    const keys = customKeysIn(text);
    const custom = keys.length === 0 ? {} : Object.fromEntries(Object.entries((await this.custom.valuesFor(tx, 'contact', [a.contactId])).get(a.contactId) ?? {}).filter(([k]) => keys.includes(k)));
    const contact = await this.contactFacts(tx, a.contactId);
    const facts = await this.typeFacts(tx, a);
    const url = a.videoCall ? meetUrlOf((await tx.select({ url: appointmentCalendarEvents.meetingUrl }).from(appointmentCalendarEvents).where(eq(appointmentCalendarEvents.appointmentId, a.id)).limit(1))[0]?.url) : null;
    const parts = whenParts(a.startsAt, tz);
    return resolveQuickReply(text, { contactName: contact?.name ?? '', contactPhone: null, agentName: who.advisor, orgName: who.orgName, custom, extras: { fecha: parts.fecha, hora: parts.hora, tipo: a.kind, hecho: facts.fact, asesor: who.advisor, agenda: facts.agenda, enlace_videollamada: url } });
  }

  /** «Lo que pasa» según el tipo («fecha de pago»; «cita» si no lo nombra) y el nombre de la agenda compartida (nulo en una agenda personal). */
  private async typeFacts(tx: TenantTx, a: Row): Promise<{ fact: string; agenda: string | null }> {
    const [t] = a.typeId ? await tx.select({ fact: appointmentTypes.factName }).from(appointmentTypes).where(eq(appointmentTypes.id, a.typeId)).limit(1) : [];
    const [g] = a.agendaId ? await tx.select({ name: agendas.name }).from(agendas).where(eq(agendas.id, a.agendaId)).limit(1) : [];
    return { fact: t?.fact ?? 'cita', agenda: g?.name ?? null };
  }

  // ------------------------------------------------------------------ videollamada (Google Meet) y confirmación

  /** La videollamada necesita el evento en Google y el calendario conectado. */
  private async assertVideoAvailable(tx: TenantTx, calendarEvent: boolean | undefined): Promise<void> {
    if (calendarEvent === false) throw new ValidationError([{ path: 'calendar_event', code: 'required_for_video', message: 'La videollamada necesita crear el evento en Google Calendar' }]);
    const [cal] = await tx.select({ status: calendarConnections.status }).from(calendarConnections).limit(1);
    if (!cal || cal.status !== 'connected') throw new ConflictError('VIDEO_CALL_UNAVAILABLE', 'La videollamada necesita el calendario de Google conectado: conéctalo en Configuración › Google Calendar');
  }

  /** El texto de confirmación solo usa variables que existen; el enlace solo tiene sentido en una videollamada. */
  private assertConfirmationText(text: string, video: boolean): void {
    const allowed = new Set<string>([...BUILT_IN_VARIABLES, ...APPOINTMENT_VARIABLES]);
    const used = variablesIn(text);
    for (const v of used) {
      if (!allowed.has(v) && !v.startsWith('contact.')) throw new ValidationError([{ path: 'confirmation_text', code: 'unknown_variable', message: `La variable {{${v}}} no existe` }]);
    }
    if (!video && used.includes('enlace_videollamada')) throw new ValidationError([{ path: 'confirmation_text', code: 'no_video', message: 'El mensaje usa el enlace de la videollamada, pero la cita no es una videollamada' }]);
  }

  /** «Reintentar» la videollamada de una cita cuando Google no entregó el enlace. */
  async retryVideo(scope: AppointmentScope, id: string): Promise<AppointmentView> {
    return this.hydrate(
      await this.db.withTenant(async (tx) => {
        const cur = await this.lock(tx, scope, id);
        if (!cur.videoCall) throw new ConflictError('VIDEO_CALL_NOT_ENABLED', 'Esta cita no es una videollamada');
        if (cur.status !== 'scheduled') throw new ConflictError('APPOINTMENT_CLOSED', 'La cita ya está cerrada');
        const again = (await this.calendar?.retryMeeting(tx, id)) ?? false;
        if (!again) throw new ConflictError('VIDEO_RETRY_NOT_NEEDED', 'La videollamada no necesita reintentarse');
        await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'video_call', newValue: 'retry', source: 'manual' });
        if (cur.conversationId) this.realtime?.touchHere(cur.conversationId);
        return (await this.viewMany(tx, [id], scope))[0]!;
      }),
    );
  }

  /** Al cerrarse la cita (cancelada o completada) lo que seguía por enviarse de su confirmación ya no sale. */
  private async closeConfirmation(tx: TenantTx, appointmentId: string, reason: string): Promise<void> {
    await tx
      .update(appointments)
      .set({ confirmationState: sql`CASE WHEN ${appointments.confirmationState} = 'sent_awaiting_link' THEN 'sent' ELSE 'skipped' END`, confirmationReason: reason })
      .where(and(eq(appointments.id, appointmentId), inArray(appointments.confirmationState, ['pending', 'sent_awaiting_link'])));
  }

  /** Una línea de recordatorio con el enlace de la videollamada, si la cita lo tiene listo. */
  private async meetingLine(tx: TenantTx, a: Row): Promise<string> {
    if (!a.videoCall) return '';
    const [l] = await tx.select({ url: appointmentCalendarEvents.meetingUrl }).from(appointmentCalendarEvents).where(eq(appointmentCalendarEvents.appointmentId, a.id)).limit(1);
    const url = meetUrlOf(l?.url);
    return url ? `\nEnlace de la videollamada: ${url}` : '';
  }

  /**
   * Una pasada de la tarea de confirmaciones (bajo el TenantContext de la empresa): envía la confirmación de las citas recién agendadas. Con videollamada espera el enlace de Meta (hasta 2 minutos); si no llega,
   * sale sin esa línea y el enlace va aparte cuando esté listo. Cada cita va en su `SAVEPOINT`. `orgName` (identidad) se lee antes de la transacción, como la zona horaria.
   */
  async runConfirmations(now: Date, timeZone: string, orgName: string, batch = CONFIRMATION_BATCH): Promise<number> {
    const candidates = await this.db.withTenant(async (tx) =>
      tx.select({ id: appointments.id, ownerId: appointments.ownerId }).from(appointments).where(inArray(appointments.confirmationState, ['pending', 'sent_awaiting_link'])).orderBy(asc(appointments.createdAt)).limit(batch),
    );
    if (candidates.length === 0) return 0;
    // Los nombres son de identidad: se leen ANTES de la transacción de negocio
    const names = await this.members.labels([...new Set(candidates.flatMap((c) => (c.ownerId ? [c.ownerId] : [])))]);
    return this.db.withTenant(async (tx) => {
      const due: Array<{ a: Row; meetingState: string | null; meetingUrl: string | null }> = await tx
        .select({ a: appointments, meetingState: appointmentCalendarEvents.meetingState, meetingUrl: appointmentCalendarEvents.meetingUrl })
        .from(appointments)
        .leftJoin(appointmentCalendarEvents, and(eq(appointmentCalendarEvents.organizationId, appointments.organizationId), eq(appointmentCalendarEvents.appointmentId, appointments.id)))
        .where(and(inArray(appointments.id, candidates.map((c) => c.id)), inArray(appointments.confirmationState, ['pending', 'sent_awaiting_link'])))
        .orderBy(asc(appointments.createdAt), asc(appointments.id))
        .for('update', { skipLocked: true, of: appointments });
      let n = 0;
      for (const { a, meetingState, meetingUrl } of due) {
        await tx.execute(sql`SAVEPOINT confirmation_one`);
        try {
          const out = await this.confirm(tx, a, { state: meetingState ?? 'none', url: meetUrlOf(meetingUrl) }, now, timeZone, orgName, (a.ownerId ? names.get(a.ownerId)?.name : undefined) ?? 'tu asesor');
          if (out === 'wait') {
            await tx.execute(sql`RELEASE SAVEPOINT confirmation_one`);
            continue;
          }
          await tx.update(appointments).set({ confirmationState: out.state, confirmationReason: out.reason ?? null, ...(out.messageId ? { confirmationMessageId: out.messageId } : {}) }).where(eq(appointments.id, a.id));
          await tx.execute(sql`RELEASE SAVEPOINT confirmation_one`);
          if (a.conversationId) this.realtime?.touchHere(a.conversationId);
          n += 1;
        } catch {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT confirmation_one`);
          // Un fallo inesperado no se reintenta sin fin: la confirmación queda omitida y la persona lo ve
          await tx.update(appointments).set({ confirmationState: 'skipped', confirmationReason: 'error' }).where(eq(appointments.id, a.id));
          n += 1;
        }
      }
      return n;
    });
  }

  /** Decide qué hacer con la confirmación de UNA cita: esperar, enviarla (con o sin el enlace) u omitirla con su motivo. */
  private async confirm(
    tx: TenantTx,
    a: Row,
    meeting: { state: string; url: string | null },
    now: Date,
    tz: string,
    orgName: string,
    advisor: string,
  ): Promise<'wait' | { state: 'sent' | 'sent_awaiting_link' | 'skipped'; reason?: string; messageId?: string }> {
    const awaitingLink = a.confirmationState === 'sent_awaiting_link';
    if (a.status !== 'scheduled') return { state: awaitingLink ? 'sent' : 'skipped', reason: 'appointment_closed' };
    const url = a.videoCall && meeting.state === 'ready' ? meeting.url : null;
    const conv = a.conversationId ? await this.conversationFacts(tx, a.conversationId) : null;
    const contact = a.conversationId ? await this.contactFacts(tx, a.contactId) : null;
    const skip = async (reason: string, why: string): Promise<{ state: 'skipped' | 'sent'; reason: string }> => {
      if (conv && a.conversationId) await this.note(tx, a.conversationId, conv.channelId, `La confirmación de la cita no salió: ${why}.`, now);
      return { state: awaitingLink ? 'sent' : 'skipped', reason };
    };
    if (!conv || conv.channelState !== 'active') return { state: awaitingLink ? 'sent' : 'skipped', reason: 'channel_off' };
    if (conv.consent === 'revoked') return skip('consent_revoked', 'el contacto pidió no recibir mensajes');
    const windowOpen = !hasWindow(conv.provider) || (conv.lastInboundAt !== null && conv.lastInboundAt.getTime() + WINDOW_MS - WINDOW_MARGIN_MS > now.getTime());

    const facts = await this.typeFacts(tx, a);
    const extras = { fecha: whenParts(a.startsAt, tz).fecha, hora: whenParts(a.startsAt, tz).hora, tipo: a.kind, hecho: facts.fact, asesor: advisor, agenda: facts.agenda, enlace_videollamada: url } as const;
    const base = { contactName: contact?.name ?? '', contactPhone: null, agentName: advisor, orgName, extras };

    if (a.confirmationTemplateId) return this.confirmWithTemplate(tx, a, a.confirmationTemplateId, conv, { base, url, linkFailed: meeting.state === 'failed', now, skip });

    if (awaitingLink) {
      // Ya salió la confirmación sin el enlace: cuando está listo va aparte; si falló o pasó mucho tiempo, se da por terminada
      if (!url) return meeting.state === 'failed' || now.getTime() - a.createdAt.getTime() > CONFIRMATION_FOLLOWUP_MAX_MS ? { state: 'sent', reason: 'link_unavailable' } : 'wait';
      if (!windowOpen) return skip('window_closed', 'la ventana de 24 h de WhatsApp está cerrada');
      return { state: 'sent', messageId: await this.queueText(tx, a, conv, resolveQuickReply(CONFIRMATION_LINK_FOLLOWUP, { ...base, custom: {} }).text, now) };
    }

    const waitingForLink = a.videoCall && !url && meeting.state !== 'failed';
    if (waitingForLink && now.getTime() - a.createdAt.getTime() < CONFIRMATION_WAIT_MS) return 'wait';
    if (!windowOpen) return skip('window_closed', 'la ventana de 24 h de WhatsApp está cerrada');

    // Sin enlace, la línea que lo lleva no sale (el enlace llega aparte si Google todavía lo prepara)
    let text = a.confirmationText ?? CONFIRMATION_DEFAULT;
    if (!url) text = text.split('\n').filter((l) => !/\{\{\s*enlace_videollamada\s*\}\}/i.test(l)).join('\n').trim() || CONFIRMATION_DEFAULT;
    const keys = customKeysIn(text);
    const custom = keys.length === 0 ? {} : Object.fromEntries(Object.entries((await this.custom.valuesFor(tx, 'contact', [a.contactId])).get(a.contactId) ?? {}).filter(([k]) => keys.includes(k)));
    const out = resolveQuickReply(text, { ...base, custom });
    if (out.missing.length > 0) return skip('missing_variable', `falta el dato de ${out.missing.map((m) => `{{${m}}}`).join(', ')}`);
    const messageId = await this.queueText(tx, a, conv, out.text, now);
    return { state: a.videoCall && !url && meeting.state !== 'failed' ? 'sent_awaiting_link' : 'sent', messageId };
  }

  /**
   * La confirmación con una plantilla aprobada (ADR-104): la cita de un formulario por WhatsApp oficial nace sin un mensaje del cliente, así que no hay ventana de 24 h. Si la plantilla lleva el enlace de la
   * videollamada, espera a que Google lo entregue; sin él no sale (una plantilla no admite un hueco vacío) y el equipo lo ve en una nota interna.
   */
  private async confirmWithTemplate(
    tx: TenantTx,
    a: Row,
    templateId: string,
    conv: { channelId: string; provider: string },
    o: { base: Omit<Parameters<typeof resolveQuickReply>[1], 'custom'>; url: string | null; linkFailed: boolean; now: Date; skip: (reason: string, why: string) => Promise<{ state: 'skipped' | 'sent'; reason: string }> },
  ): Promise<'wait' | { state: 'sent' | 'skipped'; reason?: string; messageId?: string }> {
    const needsLink = Object.values(a.confirmationParams).some((v) => variablesIn(v).includes('enlace_videollamada'));
    if (needsLink && a.videoCall && !o.url && !o.linkFailed && o.now.getTime() - a.createdAt.getTime() < CONFIRMATION_FOLLOWUP_MAX_MS) return 'wait';
    const params: Record<string, string> = {};
    const missing: string[] = [];
    for (const [k, v] of Object.entries(a.confirmationParams)) {
      const r = resolveQuickReply(v, { ...o.base, custom: {} });
      missing.push(...r.missing);
      params[k] = r.text.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    if (missing.length > 0) return o.skip('missing_variable', `falta el dato de ${missing.map((m) => `{{${m}}}`).join(', ')}`);
    if (!supportsTemplates(conv.provider)) return o.skip('template_unavailable', 'la conexión no admite plantillas');
    try {
      const row = await this.templates.getSendable(tx, conv.channelId, templateId);
      const p = this.templates.prepare(row, params);
      const meta = { auto: 'appointment_confirmation', template: { id: row.id, name: row.name, language: row.language, category: row.category, buttons: p.rendered.buttons, send: p.send } };
      const [m] = await tx
        .insert(messages)
        .values({ conversationId: a.conversationId!, channelAccountId: conv.channelId, direction: 'out', senderType: 'automation', kind: 'template', body: renderedText(p.rendered), meta, status: 'queued', sentAt: o.now, attempts: 0, nextAttemptAt: o.now })
        .returning({ id: messages.id });
      return { state: 'sent', messageId: m!.id };
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof ConflictError || e instanceof ValidationError) return o.skip('template_unavailable', 'la plantilla ya no se puede enviar');
      throw e;
    }
  }

  private async contactFacts(tx: TenantTx, contactId: string): Promise<{ name: string } | null> {
    const [c] = await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    return c ? { name: c.name } : null;
  }

  /** El mensaje automático de una confirmación, en cola: lo envía el despachador de siempre (no es una respuesta humana: no detiene el SLA ni mueve la conversación). */
  private async queueText(tx: TenantTx, a: Row, conv: { channelId: string }, body: string, now: Date): Promise<string> {
    const [m] = await tx
      .insert(messages)
      .values({ conversationId: a.conversationId!, channelAccountId: conv.channelId, direction: 'out', senderType: 'automation', kind: 'text', body: body.slice(0, 2000), meta: { auto: 'appointment_confirmation' }, status: 'queued', sentAt: now, attempts: 0, nextAttemptAt: now })
      .returning({ id: messages.id });
    return m!.id;
  }

  /** Una nota interna del sistema en la conversación (la ve el equipo; nunca sale al cliente). */
  private async note(tx: TenantTx, conversationId: string, channelId: string, body: string, now: Date): Promise<void> {
    await tx.insert(messages).values({ conversationId, channelAccountId: channelId, direction: 'out', senderType: 'system', kind: 'note', body: body.slice(0, 2000), status: 'internal', sentAt: now });
  }

  // ------------------------------------------------------------------ internos

  private assertFuture(startsAt: Date, now: Date): void {
    if (startsAt.getTime() < now.getTime() - PAST_TOLERANCE_MS) throw new ValidationError([{ path: 'starts_at', code: 'in_past', message: 'La cita debe ser en el futuro' }]);
  }

  private limitFor(provider: string | null, source: string | null): number {
    return (provider && EXTENDED_SOURCES.has(provider)) || (source && EXTENDED_SOURCES.has(source)) ? REMINDER_LIMIT_EXTENDED : REMINDER_LIMIT;
  }

  /**
   * Valida los recordatorios: tope por fuente, que cada uno caiga en el futuro y, si alguno cae fuera de la ventana de 24 h de WhatsApp, que haya una plantilla aprobada y válida
   * (ADR-13/51). Devuelve true si se guardará la plantilla.
   */
  private async checkReminders(tx: TenantTx, p: { offsets: number[]; startsAt: Date; now: Date; channelId: string; lastInboundAt: Date | null; noWindow?: boolean; templatesAvailable: boolean; limit: number; templateId: string | null; params: Record<string, string> }): Promise<boolean> {
    if (p.offsets.length > p.limit) throw new ValidationError([{ path: 'reminders', code: 'too_many', message: `Máximo ${p.limit} recordatorios por cita en este canal` }]);
    for (const o of p.offsets) {
      if (p.startsAt.getTime() - o * 60_000 <= p.now.getTime()) throw new ValidationError([{ path: 'reminders', code: 'in_past', message: `El recordatorio de ${o} minutos antes ya habría pasado: quítalo o agenda la cita más adelante` }]);
    }
    const windowEnd = p.noWindow ? Number.POSITIVE_INFINITY : p.lastInboundAt ? p.lastInboundAt.getTime() + WINDOW_MS - WINDOW_MARGIN_MS : Number.NEGATIVE_INFINITY;
    const needsTemplate = p.offsets.some((o) => p.startsAt.getTime() - o * 60_000 > windowEnd);
    // Sin plantillas (Zernio hasta 82.4) un recordatorio fuera de la ventana no podría salir: se dice al agendar, no cuando ya no salió
    if (!p.templatesAvailable && (needsTemplate || p.templateId)) throw new ValidationError([{ path: 'reminders', code: 'no_templates', message: 'Por esta conexión todavía no hay plantillas: deja solo los recordatorios que salgan dentro de las 24 h del último mensaje del cliente' }]);
    if (!p.templateId) {
      if (needsTemplate) throw new ValidationError([{ path: 'reminder_template_id', code: 'required', message: 'Algún recordatorio saldría después de que se cierre la ventana de 24 h de WhatsApp: elige una plantilla aprobada para enviarlo' }]);
      return false;
    }
    const row = await this.templates.getSendable(tx, p.channelId, p.templateId);
    this.templates.prepare(row, p.params);
    return true;
  }

  private async insertReminders(tx: TenantTx, appointmentId: string, offsets: readonly number[], startsAt: Date, now: Date): Promise<void> {
    const rows = offsets.filter((o) => startsAt.getTime() - o * 60_000 > now.getTime()).map((o) => ({ appointmentId, offsetMinutes: o, sendAt: new Date(startsAt.getTime() - o * 60_000) }));
    if (rows.length > 0) await tx.insert(appointmentReminders).values(rows);
  }

  private async cancelPending(tx: TenantTx, appointmentId: string, reason: string, now: Date): Promise<void> {
    await tx.update(appointmentReminders).set({ status: 'cancelled', reason, resolvedAt: now }).where(and(eq(appointmentReminders.appointmentId, appointmentId), eq(appointmentReminders.status, 'scheduled')));
  }

  private async conversationFacts(tx: TenantTx, conversationId: string): Promise<{ channelId: string; queueId: string | null; channelState: 'active' | 'disabled' | 'removed'; provider: string; source: string | null; lastInboundAt: Date | null; consent: string } | null> {
    const [row] = await tx
      .select({ channelId: conversations.channelAccountId, queueId: conversations.queueId, lastInboundAt: conversations.lastInboundAt, status: channelAccounts.status, deletedAt: channelAccounts.deletedAt, provider: channelAccounts.provider, source: contacts.source, consent: contacts.consent })
      .from(conversations)
      .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
      .innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId)))
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!row) return null;
    const channelState = row.deletedAt !== null ? 'removed' : row.status === 'active' ? 'active' : 'disabled';
    return { channelId: row.channelId, queueId: row.queueId, channelState, provider: row.provider, source: row.source, lastInboundAt: row.lastInboundAt, consent: row.consent };
  }

  /** La conversación visible para esta persona, con el canal y la fuente del contacto (para el tope de recordatorios). */
  private async loadWithSource(tx: TenantTx, scope: ReturnType<typeof scopeOf>, conversationId: string, lock = false) {
    const loaded = await loadConversation(tx, scope, conversationId, lock);
    const [row] = await tx.select({ provider: channelAccounts.provider, source: contacts.source }).from(conversations).innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId))).innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId))).where(eq(conversations.id, conversationId)).limit(1);
    return { ...loaded, contactSource: { provider: row?.provider ?? null, source: row?.source ?? null } };
  }

  private assertSameRequest(found: Row, userId: string, input: CreateAppointmentDto): void {
    if (found.createdBy !== userId) throw new ConflictError('IDEMPOTENCY_CONFLICT', 'Esa llave ya se usó en otra operación');
    if (found.conversationId !== input.conversation_id || found.startsAt.getTime() !== new Date(input.starts_at).getTime()) throw new ConflictError('IDEMPOTENCY_MISMATCH', 'Esa llave ya se usó con otros datos');
  }

  private isKeyClash(e: unknown): boolean {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    return cause?.code === '23505' && cause.constraint === 'appointments_org_key_uq';
  }

  private async visible(tx: TenantTx, scope: AppointmentScope, id: string): Promise<Row> {
    const [a] = await tx.select().from(appointments).where(and(eq(appointments.id, id), scope.viewAll ? undefined : eq(appointments.ownerId, scope.userId))).limit(1);
    if (!a) throw new NotFoundError();
    return a;
  }

  private async lock(tx: TenantTx, scope: AppointmentScope, id: string): Promise<Row> {
    const [a] = await tx.select().from(appointments).where(and(eq(appointments.id, id), scope.viewAll ? undefined : eq(appointments.ownerId, scope.userId))).for('update').limit(1);
    if (!a) throw new NotFoundError();
    return a;
  }

  private async viewMany(tx: TenantTx, ids: readonly string[], scope: AppointmentScope): Promise<AppointmentView[]> {
    if (ids.length === 0) return [];
    const rows = await tx
      .select({ a: appointments, contactName: contacts.name })
      .from(appointments)
      .innerJoin(contacts, and(eq(contacts.organizationId, appointments.organizationId), eq(contacts.id, appointments.contactId)))
      .where(inArray(appointments.id, [...ids]));
    const reminders = await tx
      .select({ id: appointmentReminders.id, appointmentId: appointmentReminders.appointmentId, offsetMinutes: appointmentReminders.offsetMinutes, sendAt: appointmentReminders.sendAt, status: appointmentReminders.status, via: appointmentReminders.via, reason: appointmentReminders.reason, messageId: appointmentReminders.messageId })
      .from(appointmentReminders)
      .where(inArray(appointmentReminders.appointmentId, [...ids]))
      .orderBy(asc(appointmentReminders.sendAt), asc(appointmentReminders.offsetMinutes));
    // Estado de entrega: el del mensaje que se creó (consulta aparte; evita una unión que el compilador no resuelve bien)
    const messageIds = reminders.flatMap((x) => (x.messageId ? [x.messageId] : []));
    const delivery = new Map<string, string>();
    if (messageIds.length > 0) for (const m of await tx.select({ id: messages.id, status: messages.status }).from(messages).where(inArray(messages.id, messageIds))) delivery.set(m.id, m.status);
    const byAppt = new Map<string, ReminderView[]>();
    for (const x of reminders) {
      const list = byAppt.get(x.appointmentId) ?? [];
      list.push({ id: x.id, offset_minutes: x.offsetMinutes, send_at: x.sendAt.toISOString(), status: x.status as ReminderView['status'], via: x.via as ReminderView['via'], reason: x.reason, delivery: x.messageId ? (delivery.get(x.messageId) ?? null) : null });
      byAppt.set(x.appointmentId, list);
    }
    const templateIds = [...new Set(rows.flatMap((r) => (r.a.reminderTemplateId ? [r.a.reminderTemplateId] : [])))];
    const names = new Map<string, string>();
    if (templateIds.length > 0) {
      for (const t of await tx.select({ id: messageTemplates.id, name: messageTemplates.name }).from(messageTemplates).where(inArray(messageTemplates.id, templateIds))) names.set(t.id, t.name);
    }
    const links = new Map<string, string>();
    const meetings = new Map<string, { state: string; url: string | null; error: string | null; sync: string; lastError: string | null }>();
    for (const l of await tx.select({ appointmentId: appointmentCalendarEvents.appointmentId, state: appointmentCalendarEvents.syncState, meetingState: appointmentCalendarEvents.meetingState, meetingUrl: appointmentCalendarEvents.meetingUrl, meetingError: appointmentCalendarEvents.meetingError, lastError: appointmentCalendarEvents.lastError }).from(appointmentCalendarEvents).where(inArray(appointmentCalendarEvents.appointmentId, [...ids]))) {
      links.set(l.appointmentId, l.state);
      meetings.set(l.appointmentId, { state: l.meetingState, url: l.meetingUrl, error: l.meetingError, sync: l.state, lastError: l.lastError });
    }
    const typeIds = [...new Set(rows.flatMap((r) => (r.a.typeId ? [r.a.typeId] : [])))];
    const typeInfo = new Map<string, { id: string; name: string; modality: string }>();
    if (typeIds.length > 0) for (const t of await tx.select({ id: appointmentTypes.id, name: appointmentTypes.name, modality: appointmentTypes.modality }).from(appointmentTypes).where(inArray(appointmentTypes.id, typeIds))) typeInfo.set(t.id, t);
    const agendaIds = [...new Set(rows.flatMap((r) => (r.a.agendaId ? [r.a.agendaId] : [])))];
    const agendaInfo = new Map<string, { id: string; name: string }>();
    if (agendaIds.length > 0) for (const g of await tx.select({ id: agendas.id, name: agendas.name }).from(agendas).where(inArray(agendas.id, agendaIds))) agendaInfo.set(g.id, g);
    // Reprogramada por la IA = el último cambio de hora de la cita lo hizo ella (se lee de la auditoría; sin columna propia)
    const aiMoved = new Set<string>();
    const moved = rows.filter((r) => r.a.rescheduleCount > 0).map((r) => r.a.id);
    if (moved.length > 0) {
      const last = new Map<string, string>();
      for (const l of await tx.select({ id: auditLogs.entityId, source: auditLogs.source }).from(auditLogs).where(and(eq(auditLogs.entityType, AUDIT), eq(auditLogs.field, 'starts_at'), inArray(auditLogs.entityId, moved))).orderBy(asc(auditLogs.at), asc(auditLogs.id))) last.set(l.id, l.source);
      for (const [id, source] of last) if (source === 'ai') aiMoved.add(id);
    }
    const emails = await this.mails.viewsFor(tx, ids);
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows
      .map((r): AppointmentView => {
        const a = r.a;
        const open = a.status === 'scheduled';
        const mine = scope.viewAll || a.ownerId === scope.userId;
        return {
          id: a.id,
          contact: { id: a.contactId, name: r.contactName },
          conversation_id: a.conversationId,
          owner: pendingPerson(a.ownerId),
          starts_at: a.startsAt.toISOString(),
          ends_at: new Date(a.startsAt.getTime() + a.durationMinutes * 60_000).toISOString(),
          duration_minutes: a.durationMinutes,
          kind: a.kind,
          type: a.typeId ? (typeInfo.get(a.typeId) ?? null) : null,
          agenda: a.agendaId ? (agendaInfo.get(a.agendaId) ?? null) : null,
          notes: a.notes,
          status: a.status as AppointmentView['status'],
          cancel_reason: a.cancelReason,
          created_at: a.createdAt.toISOString(),
          reminders: byAppt.get(a.id) ?? [],
          reminder_offsets: a.reminderOffsets,
          reminder_template: a.reminderTemplateId ? { id: a.reminderTemplateId, name: names.get(a.reminderTemplateId) ?? '' } : null,
          can: { edit: open && mine, cancel: open && mine, complete: open && mine },
          calendar: { enabled: a.calendarSync, state: !a.calendarSync ? 'off' : ((links.get(a.id) as AppointmentView['calendar']['state'] | undefined) ?? null) },
          video: a.status === 'cancelled' ? { enabled: a.videoCall, state: 'none', url: null, error: null } : this.videoView(a.videoCall, meetings.get(a.id)),
          confirmation: a.confirmationState ? { state: a.confirmationState as NonNullable<AppointmentView['confirmation']>['state'], reason: a.confirmationReason } : null,
          // Una cita cancelada sin persona (`cancelled_by` nulo) la canceló la IA: ninguna otra cosa cancela sola
          emails: emails.get(a.id) ?? [],
          origin: { created_via: a.createdVia as AppointmentView['origin']['created_via'], rescheduled_by_ai: aiMoved.has(a.id), cancelled_by_ai: a.status === 'cancelled' && a.cancelledBy === null, reschedule_count: a.rescheduleCount },
        };
      })
      .sort((x, y) => (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0));
  }

  /** La videollamada de una cita para la pantalla. Sin enlace todavía = «preparando»; si el envío del evento falló, el motivo es ese. El enlace solo sale cuando es un enlace de Meta válido. */
  private videoView(enabled: boolean, m: { state: string; url: string | null; error: string | null; sync: string; lastError: string | null } | undefined): AppointmentView['video'] {
    if (!enabled) return { enabled: false, state: 'none', url: null, error: null };
    const url = meetUrlOf(m?.url);
    if (m?.state === 'ready' && url) return { enabled: true, state: 'ready', url, error: null };
    if (m?.state === 'failed') return { enabled: true, state: 'failed', url: null, error: m.error };
    if (m?.sync === 'failed') return { enabled: true, state: 'failed', url: null, error: m.lastError ?? 'No se pudo enviar el evento a Google' };
    return { enabled: true, state: 'pending', url: null, error: null };
  }

  private hydrate<T>(value: T): Promise<T> {
    return this.members.hydrate(value);
  }
}
