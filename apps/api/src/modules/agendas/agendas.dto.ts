import { z } from 'zod';
import { weekSchema } from '../sla';

/** Tope provisional de agendas compartidas y de tipos de cita VIGENTES por empresa. */
export const MAX_AGENDAS = 50;
export const MAX_APPOINTMENT_TYPES = 50;

/** Nombre de una cosa de la empresa: una línea, sin caracteres de control. */
const line = (max: number) => z.string().trim().min(1).max(max).refine((v) => !/\p{Cc}/u.test(v), 'caracteres no permitidos');
/** Texto de un mensaje: admite saltos de línea, sin otros caracteres de control. */
const message = z.string().trim().min(1).max(1000).refine((v) => !/\p{Cc}/u.test(v.replace(/[\n\t]/g, '')), 'caracteres no permitidos');
const minutes = (min: number, max: number) => z.number().int().min(min).max(max);

// ── agendas compartidas ──────────────────────────────────────────────────────

export const createAgendaSchema = z
  .object({
    name: line(80),
    /** Cuántas citas a la vez admite (1 a 20). */
    capacity: minutes(1, 20).optional(),
    /** Minutos de descanso después de cada cita (0 a 60). */
    buffer_minutes: minutes(0, 60).optional(),
    /** Horario propio de la semana; nulo o ausente = hereda el de un departamento o el de la empresa. */
    days: weekSchema.nullable().optional(),
    /** Con horario heredado: el departamento cuyo horario se usa; nulo = el de la empresa. */
    inherit_queue_id: z.uuid().nullable().optional(),
  })
  .strict();
export type CreateAgendaDto = z.infer<typeof createAgendaSchema>;

export const updateAgendaSchema = z
  .object({ name: line(80).optional(), capacity: minutes(1, 20).optional(), buffer_minutes: minutes(0, 60).optional(), days: weekSchema.nullable().optional(), inherit_queue_id: z.uuid().nullable().optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'no hay nada que cambiar' });
export type UpdateAgendaDto = z.infer<typeof updateAgendaSchema>;

// ── tipos de cita ────────────────────────────────────────────────────────────

export const MODALITIES = ['in_person', 'video', 'phone', 'link'] as const;
/** «N minutos antes»: de 1 minuto a 30 días, hasta 5 y sin repetir. */
const offsets = z.array(z.number().int().min(1).max(43_200)).max(5).refine((l) => new Set(l).size === l.length, 'un mismo «minutos antes» no puede repetirse');

const typeFields = {
  name: line(60),
  /** Cómo se llama «lo que pasa» en los mensajes («fecha de pago», «entrega»…); nulo = «cita». */
  fact_name: line(40).nullable(),
  modality: z.enum(MODALITIES),
  /** Dirección, teléfono o enlace propios que se muestran en los mensajes. */
  location: line(300).nullable(),
  default_agenda_id: z.uuid().nullable(),
  duration_minutes: minutes(5, 1440),
  duration_min_minutes: minutes(5, 1440),
  duration_max_minutes: minutes(5, 1440),
  min_notice_minutes: minutes(0, 43_200),
  horizon_days: minutes(1, 365),
  max_active_per_contact: minutes(1, 20),
  confirmation_enabled: z.boolean(),
  confirmation_text: message.nullable(),
  reminder_text: message.nullable(),
  reminder_offsets: offsets,
  email_enabled: z.boolean(),
  ai_can_book: z.boolean(),
  ai_can_reschedule: z.boolean(),
  ai_can_cancel: z.boolean(),
  ai_min_notice_minutes: minutes(0, 43_200),
  ai_max_reschedules: minutes(0, 10),
  ai_cancel_requires_reason: z.boolean(),
};

export const createTypeSchema = z.object({ ...typeFields }).partial().required({ name: true }).strict();
export type CreateTypeDto = z.infer<typeof createTypeSchema>;

export const updateTypeSchema = z
  .object({ ...typeFields })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'no hay nada que cambiar' });
export type UpdateTypeDto = z.infer<typeof updateTypeSchema>;

export const listQuerySchema = z.object({ include_archived: z.enum(['1', 'true']).optional() }).strict();
export type ListQuery = z.infer<typeof listQuerySchema>;
