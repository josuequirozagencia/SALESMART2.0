import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable } from './helpers';
import { users } from './identity';
import { queues } from './queues';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Agendas y tipos de cita (V28, ADR-79). TABLAS DE NEGOCIO (tenant): `organization_id` + RLS FORZADA, solo `app_rw` y SIN DELETE: se archivan.
 * La agenda PERSONAL de cada asesor es implícita (una cita sin `agenda_id` pertenece a la de su asesor, capacidad 1); aquí solo viven las COMPARTIDAS, que crea el
 * administrador. El horario de una agenda compartida es propio (`days`, la misma forma que `business_hours.days`) o hereda el de un departamento o el de la empresa.
 */
export const agendas = tenantTable(
  'agendas',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    /** Cuántas citas a la vez admite (1 a 20). */
    capacity: integer('capacity').notNull().default(1),
    /** Minutos de descanso que se reservan después de cada cita (0 a 60). */
    bufferMinutes: integer('buffer_minutes').notNull().default(0),
    /** Siete arreglos (domingo = 0) de tramos [inicio, fin] en minutos desde la medianoche local; nulo = hereda el horario. */
    days: jsonb('days').$type<number[][][]>(),
    /** Con `days` nulo: el departamento cuyo horario se hereda; nulo = el de la empresa. */
    inheritQueueId: uuid('inherit_queue_id'),
    archivedAt: ts('archived_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agendas_inherit_queue_fk', columns: [t['organizationId']!, t['inheritQueueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    check('agendas_name_len', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 80`),
    check('agendas_capacity_valid', sql`${t['capacity']!} BETWEEN 1 AND 20`),
    check('agendas_buffer_valid', sql`${t['bufferMinutes']!} BETWEEN 0 AND 60`),
    check('agendas_days_shape', sql`${t['days']!} IS NULL OR (jsonb_typeof(${t['days']!}) = 'array' AND jsonb_array_length(${t['days']!}) = 7)`),
    // Con horario propio no hay herencia
    check('agendas_inherit_consistent', sql`${t['inheritQueueId']!} IS NULL OR ${t['days']!} IS NULL`),
    uniqueIndex('agendas_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['archivedAt']!} IS NULL`),
    index('agendas_org_idx').on(t['organizationId']!, t['archivedAt']!),
  ],
);

/**
 * Tipo de cita: reemplaza la lista fija de «Agendar». Guarda cómo es la cita (modalidad, duración, límites), qué mensajes salen (confirmación y recordatorio, con variables) y
 * qué puede hacer con ella la IA. El texto de los mensajes se COPIA a la cita al agendar (D17): editar el tipo no cambia lo ya programado.
 */
export const appointmentTypes = tenantTable(
  'appointment_types',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    /** Cómo se llama «lo que pasa» en los mensajes (p. ej. «fecha de pago», «entrega»); nulo = «cita». */
    factName: text('fact_name'),
    /** in_person | video | phone | link. */
    modality: text('modality').notNull().default('in_person'),
    /** Dirección, teléfono o enlace propios que se muestran en los mensajes (texto libre). */
    location: text('location'),
    defaultAgendaId: uuid('default_agenda_id'),
    durationMinutes: integer('duration_minutes').notNull().default(30),
    durationMinMinutes: integer('duration_min_minutes').notNull().default(15),
    durationMaxMinutes: integer('duration_max_minutes').notNull().default(120),
    minNoticeMinutes: integer('min_notice_minutes').notNull().default(60),
    horizonDays: integer('horizon_days').notNull().default(14),
    /** Cuántas citas activas puede tener un contacto de este tipo a la vez. */
    maxActivePerContact: integer('max_active_per_contact').notNull().default(1),
    /** Mensaje de confirmación al agendar: encendido por omisión; la persona lo desmarca por cita. */
    confirmationEnabled: boolean('confirmation_enabled').notNull().default(true),
    confirmationText: text('confirmation_text'),
    /** Texto de los recordatorios (nulo = el texto fijo de siempre). */
    reminderText: text('reminder_text'),
    /** Los «N minutos antes» iniciales de las citas de este tipo. */
    reminderOffsets: jsonb('reminder_offsets').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
    /** Correos al cliente (ADR-106): confirmación, cambio de hora y recordatorios. */
    emailEnabled: boolean('email_enabled').notNull().default(true),
    aiCanBook: boolean('ai_can_book').notNull().default(false),
    aiCanReschedule: boolean('ai_can_reschedule').notNull().default(false),
    aiCanCancel: boolean('ai_can_cancel').notNull().default(false),
    /** Anticipación mínima con la que la IA puede cambiar o cancelar. */
    aiMinNoticeMinutes: integer('ai_min_notice_minutes').notNull().default(120),
    aiMaxReschedules: integer('ai_max_reschedules').notNull().default(2),
    aiCancelRequiresReason: boolean('ai_cancel_requires_reason').notNull().default(true),
    archivedAt: ts('archived_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'appointment_types_agenda_fk', columns: [t['organizationId']!, t['defaultAgendaId']!], foreignColumns: [agendas.organizationId, agendas.id] }),
    check('appointment_types_name_len', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('appointment_types_fact_len', sql`${t['factName']!} IS NULL OR length(btrim(${t['factName']!})) BETWEEN 1 AND 40`),
    check('appointment_types_modality_valid', sql`${t['modality']!} IN ('in_person', 'video', 'phone', 'link')`),
    check('appointment_types_location_len', sql`${t['location']!} IS NULL OR length(btrim(${t['location']!})) BETWEEN 1 AND 300`),
    check('appointment_types_duration_valid', sql`${t['durationMinMinutes']!} BETWEEN 5 AND 1440 AND ${t['durationMaxMinutes']!} BETWEEN ${t['durationMinMinutes']!} AND 1440 AND ${t['durationMinutes']!} BETWEEN ${t['durationMinMinutes']!} AND ${t['durationMaxMinutes']!}`),
    check('appointment_types_notice_valid', sql`${t['minNoticeMinutes']!} BETWEEN 0 AND 43200 AND ${t['horizonDays']!} BETWEEN 1 AND 365`),
    check('appointment_types_active_valid', sql`${t['maxActivePerContact']!} BETWEEN 1 AND 20`),
    check('appointment_types_texts_len', sql`(${t['confirmationText']!} IS NULL OR length(btrim(${t['confirmationText']!})) BETWEEN 1 AND 1000) AND (${t['reminderText']!} IS NULL OR length(btrim(${t['reminderText']!})) BETWEEN 1 AND 1000)`),
    check('appointment_types_offsets_shape', sql`jsonb_typeof(${t['reminderOffsets']!}) = 'array' AND jsonb_array_length(${t['reminderOffsets']!}) <= 5`),
    check('appointment_types_ai_valid', sql`${t['aiMinNoticeMinutes']!} BETWEEN 0 AND 43200 AND ${t['aiMaxReschedules']!} BETWEEN 0 AND 10`),
    uniqueIndex('appointment_types_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['archivedAt']!} IS NULL`),
    index('appointment_types_org_idx').on(t['organizationId']!, t['archivedAt']!),
  ],
);
