import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max).refine((v) => !/\p{Cc}/u.test(v.replace(/[\n\t]/g, '')), 'caracteres no permitidos');

/** `Idempotency-Key` de la petición: repetirla devuelve la misma cita (doble clic, reintento de red). */
export const idempotencyKeySchema = z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/, 'solo letras, números y _ . : -');

/** Instante con zona (ISO 8601 con offset o Z): la hora local de la empresa la convierte la interfaz. */
const instant = z.iso.datetime({ offset: true });
/** «N minutos antes»: de 1 minuto a 30 días. */
const offsets = z.array(z.number().int().min(1).max(43_200)).max(5).refine((l) => new Set(l).size === l.length, 'un mismo «minutos antes» no puede repetirse');
const params = z.record(z.string().max(100), z.string().max(1024)).refine((o) => Object.keys(o).length <= 20, 'demasiados valores');

export const createAppointmentSchema = z
  .object({
    conversation_id: z.uuid(),
    starts_at: instant,
    duration_minutes: z.number().int().min(5).max(1440).optional(),
    kind: text(60).optional(),
    /** Tipo de cita de la empresa (V28): fija el nombre, la duración por omisión y los textos de los mensajes; gana a `kind`. */
    type_id: z.uuid().optional(),
    /** Agenda compartida donde queda la cita; ausente = la del tipo o, sin ella, la personal de quien atiende; nulo = la agenda personal aunque el tipo tenga una por omisión. */
    agenda_id: z.uuid().nullable().optional(),
    notes: text(1000).optional(),
    /** Recordatorios: minutos antes de la cita. */
    reminders: offsets.optional(),
    /** Plantilla aprobada (y sus valores) para los recordatorios que caigan fuera de la ventana de 24 h. */
    reminder_template_id: z.uuid().optional(),
    reminder_params: params.optional(),
    /** ¿Crear la cita como evento en el Google Calendar de la empresa? Por omisión sí (si hay calendario conectado). */
    calendar_event: z.boolean().optional(),
    /** Videollamada con Google Meet (V28): exige el calendario conectado y el evento encendido. */
    video_call: z.boolean().optional(),
    /** Mensaje de confirmación al cliente, con variables ({{fecha}}, {{hora}}, {{enlace_videollamada}}…). Ausente o nulo = no se envía confirmación. */
    confirmation_text: z.string().trim().min(1).max(1000).refine((v) => !/\p{Cc}/u.test(v.replace(/[\n\t]/g, '')), 'caracteres no permitidos').nullable().optional(),
    /** Correos al cliente: confirmación, cambios de hora y recordatorios (ADR-106). Ausente = lo que diga el tipo de cita (encendidos si no hay tipo). */
    client_emails: z.boolean().optional(),
    /** Agendar aunque no haya cupo o quien atiende ya tenga otra cita (D14): solo un administrador, y queda auditado. */
    force: z.boolean().optional(),
  })
  .strict();
export type CreateAppointmentDto = z.infer<typeof createAppointmentSchema>;

export const updateAppointmentSchema = z
  .object({
    starts_at: instant.optional(),
    duration_minutes: z.number().int().min(5).max(1440).optional(),
    kind: text(60).optional(),
    notes: text(1000).nullable().optional(),
    reminders: offsets.optional(),
    reminder_template_id: z.uuid().nullable().optional(),
    reminder_params: params.optional(),
    calendar_event: z.boolean().optional(),
    /** Solo se puede AÑADIR la videollamada (`true`); para quitarla se cancela la cita y se vuelve a agendar. */
    video_call: z.boolean().optional(),
    /** Mover o alargar la cita aunque no haya cupo (D14): solo un administrador. */
    force: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'force'), { message: 'no hay nada que cambiar' });
export type UpdateAppointmentDto = z.infer<typeof updateAppointmentSchema>;

export const cancelAppointmentSchema = z.object({ reason: text(500) }).strict();
export type CancelAppointmentDto = z.infer<typeof cancelAppointmentSchema>;

/** Máximo de días que abarca una consulta de agenda. */
export const MAX_AGENDA_DAYS = 62;
export const listAppointmentsQuerySchema = z
  .object({
    from: instant.optional(),
    to: instant.optional(),
    owner_id: z.uuid().optional(),
    status: z.enum(['scheduled', 'completed', 'cancelled']).optional(),
    contact_id: z.uuid().optional(),
  })
  .strict();
export type ListAppointmentsQuery = z.infer<typeof listAppointmentsQuerySchema>;

/** Horas libres de un día: para una cita nueva de una conversación, o para reprogramar una existente (que no se pisa a sí misma y conserva su agenda). */
export const availabilityQuerySchema = z
  .object({
    conversation_id: z.uuid().optional(),
    appointment_id: z.uuid().optional(),
    /** Agenda compartida (solo con `conversation_id`); sin ella, la agenda personal de quien atiende. */
    agenda_id: z.uuid().optional(),
    /** Día en la zona horaria de la empresa. */
    date: z.iso.date(),
    duration_minutes: z.coerce.number().int().min(5).max(1440),
  })
  .strict()
  .refine((q) => (q.conversation_id === undefined) !== (q.appointment_id === undefined), { message: 'indica la conversación o la cita' })
  .refine((q) => q.agenda_id === undefined || q.conversation_id !== undefined, { message: 'la agenda de una cita existente no se elige aquí', path: ['agenda_id'] });
export type AvailabilityQuery = z.infer<typeof availabilityQuerySchema>;

export const optionsQuerySchema = z.object({ conversation_id: z.uuid() }).strict();
export type OptionsQuery = z.infer<typeof optionsQuerySchema>;
