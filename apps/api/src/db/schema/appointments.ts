import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { agendas, appointmentTypes } from './agendas';
import { conversations, messages } from './conversations';
import { contacts } from './crm';
import { tenantTable } from './helpers';
import { users } from './identity';
import { opportunities } from './pipelines';
import { messageTemplates } from './templates';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Citas (M6.3, ADR-13/18/51; F13). TABLAS DE NEGOCIO (tenant): `organization_id` + RLS FORZADA. Una cita nace de una conversación y pertenece a quien la atiende (`owner_id`,
 * el «dueño del lead»). Nunca se borra: se cancela (con motivo) o se completa. `starts_at` es un instante UTC; la hora que ve la persona sale de la zona horaria de la empresa.
 * Si algún recordatorio cae fuera de la ventana de 24 h de WhatsApp, la cita guarda la plantilla aprobada (y sus valores) con la que se enviarán esos recordatorios.
 */
export const appointments = tenantTable(
  'appointments',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id').notNull(),
    conversationId: uuid('conversation_id'),
    /** La oportunidad que se movió a la etapa de cita (si la había). */
    opportunityId: uuid('opportunity_id'),
    /** Quien atiende la cita. Nulo = sin asesor (una cita de una agenda compartida que nadie ha tomado, V28). */
    ownerId: uuid('owner_id').references(() => users.id),
    startsAt: ts('starts_at').notNull(),
    durationMinutes: integer('duration_minutes').notNull().default(30),
    /** Tipo de cita en texto libre («Corte», «Consulta»…). */
    kind: text('kind').notNull().default('Cita'),
    notes: text('notes'),
    /** ¿Crear esta cita como evento en el Google Calendar de la empresa? (67c, ADR-67). Por omisión sí; la persona lo apaga al agendar o después. */
    calendarSync: boolean('calendar_sync').notNull().default(true),
    /** scheduled → completed | cancelled. */
    status: text('status').notNull().default('scheduled'),
    /** Los «N minutos antes» configurados (los recordatorios se rehacen desde aquí al reprogramar). */
    reminderOffsets: jsonb('reminder_offsets').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
    reminderTemplateId: uuid('reminder_template_id'),
    reminderParams: jsonb('reminder_params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** `Idempotency-Key` de la petición que la creó: repetirla devuelve la misma cita. */
    idempotencyKey: text('idempotency_key').notNull(),
    /** Quien la creó: una persona; nulo cuando la creó la IA, una automatización o un formulario (`created_via`). */
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
    cancelledAt: ts('cancelled_at'),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelReason: text('cancel_reason'),
    /** Videollamada con Google Meet (V28, ADR-67): el enlace se pide a Google al sincronizar el evento y se guarda junto al vínculo (`appointment_calendar_events.meeting_url`). Exige el evento en Google. */
    videoCall: boolean('video_call').notNull().default(false),
    /** Mensaje de confirmación al cliente (texto con variables). Nulo = no se envía. Lo envía una tarea cuando el enlace de la videollamada está listo (o vence la espera). */
    confirmationText: text('confirmation_text'),
    /** pending → sent | sent_awaiting_link (salió sin el enlace; falta mandarlo aparte) | skipped. Nulo si no hay confirmación. */
    confirmationState: text('confirmation_state'),
    /** Por qué no salió (código; la interfaz lo redacta). */
    confirmationReason: text('confirmation_reason'),
    confirmationMessageId: uuid('confirmation_message_id'),
    /** WhatsApp oficial con la ventana cerrada (ADR-104): la plantilla aprobada con la que sale la confirmación, y los valores de sus variables sin resolver. */
    confirmationTemplateId: uuid('confirmation_template_id'),
    confirmationParams: jsonb('confirmation_params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** La agenda compartida donde está la cita; nulo = la agenda personal de su asesor (V28, ADR-79). */
    agendaId: uuid('agenda_id'),
    /** El tipo de cita (nulo si el texto de `kind` no corresponde a ningún tipo). */
    typeId: uuid('type_id'),
    /** Quién la creó: manual (una persona), ai, automation o form. */
    createdVia: text('created_via').notNull().default('manual'),
    /** Cuántas veces se reprogramó (la IA tiene un máximo por tipo). */
    rescheduleCount: integer('reschedule_count').notNull().default(0),
    /** El texto del recordatorio, con sus variables sin resolver, congelado al agendar (D17). Nulo = el texto fijo de siempre. */
    reminderText: text('reminder_text'),
    /** El correo que dejó el cliente al agendar desde un formulario; nulo = el de la ficha del contacto (ADR-106). */
    clientEmail: text('client_email'),
    /** Correos al cliente (ADR-106): los «N minutos antes» de sus recordatorios por correo. Nulo = esta cita no manda correos (anterior a la función o tipo con los correos apagados). */
    emailReminderOffsets: jsonb('email_reminder_offsets').$type<number[]>(),
  },
  (t) => [
    foreignKey({ name: 'appointments_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'appointments_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'appointments_opportunity_fk', columns: [t['organizationId']!, t['opportunityId']!], foreignColumns: [opportunities.organizationId, opportunities.id] }),
    foreignKey({ name: 'appointments_confirmation_message_fk', columns: [t['organizationId']!, t['confirmationMessageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    check('appointments_confirmation_shape', sql`(${t['confirmationText']!} IS NULL) = (${t['confirmationState']!} IS NULL) AND (${t['confirmationText']!} IS NULL OR length(btrim(${t['confirmationText']!})) BETWEEN 1 AND 1000) AND (${t['confirmationState']!} IS NULL OR ${t['confirmationState']!} IN ('pending', 'sent', 'sent_awaiting_link', 'skipped')) AND (${t['confirmationReason']!} IS NULL OR length(${t['confirmationReason']!}) <= 60)`),
    foreignKey({ name: 'appointments_confirmation_template_fk', columns: [t['organizationId']!, t['confirmationTemplateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    index('appointments_confirmation_due_idx').on(t['organizationId']!, t['createdAt']!).where(sql`${t['confirmationState']!} IN ('pending', 'sent_awaiting_link')`),
    foreignKey({ name: 'appointments_agenda_fk', columns: [t['organizationId']!, t['agendaId']!], foreignColumns: [agendas.organizationId, agendas.id] }),
    foreignKey({ name: 'appointments_type_fk', columns: [t['organizationId']!, t['typeId']!], foreignColumns: [appointmentTypes.organizationId, appointmentTypes.id] }),
    check('appointments_created_via_valid', sql`${t['createdVia']!} IN ('manual', 'ai', 'automation', 'form')`),
    check('appointments_reschedule_count_valid', sql`${t['rescheduleCount']!} >= 0`),
    check('appointments_reminder_text_len', sql`${t['reminderText']!} IS NULL OR length(btrim(${t['reminderText']!})) BETWEEN 1 AND 1000`),
    check('appointments_client_email_shape', sql`${t['clientEmail']!} IS NULL OR length(${t['clientEmail']!}) BETWEEN 3 AND 254`),
    check('appointments_email_offsets_shape', sql`${t['emailReminderOffsets']!} IS NULL OR (jsonb_typeof(${t['emailReminderOffsets']!}) = 'array' AND jsonb_array_length(${t['emailReminderOffsets']!}) <= 5)`),
    foreignKey({ name: 'appointments_template_fk', columns: [t['organizationId']!, t['reminderTemplateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    check('appointments_status_valid', sql`${t['status']!} IN ('scheduled', 'completed', 'cancelled')`),
    check('appointments_duration_valid', sql`${t['durationMinutes']!} BETWEEN 5 AND 1440`),
    check('appointments_kind_shape', sql`length(btrim(${t['kind']!})) BETWEEN 1 AND 60`),
    check('appointments_notes_len', sql`${t['notes']!} IS NULL OR length(${t['notes']!}) BETWEEN 1 AND 1000`),
    check('appointments_key_shape', sql`length(${t['idempotencyKey']!}) BETWEEN 8 AND 100`),
    // Cancelada ⇔ con fecha y motivo (el autor puede faltar: la IA y las automatizaciones no son usuarios); completada ⇔ con fecha
    check('appointments_cancel_consistent', sql`(${t['status']!} = 'cancelled') = (${t['cancelledAt']!} IS NOT NULL AND ${t['cancelReason']!} IS NOT NULL)`),
    check('appointments_cancel_reason_len', sql`${t['cancelReason']!} IS NULL OR length(btrim(${t['cancelReason']!})) BETWEEN 1 AND 500`),
    check('appointments_complete_consistent', sql`(${t['status']!} = 'completed') = (${t['completedAt']!} IS NOT NULL)`),
    uniqueIndex('appointments_org_key_uq').on(t['organizationId']!, t['idempotencyKey']!),
    index('appointments_owner_idx').on(t['organizationId']!, t['ownerId']!, t['startsAt']!),
    index('appointments_starts_idx').on(t['organizationId']!, t['startsAt']!),
    index('appointments_agenda_idx').on(t['organizationId']!, t['agendaId']!, t['startsAt']!).where(sql`${t['agendaId']!} IS NOT NULL`),
    index('appointments_contact_idx').on(t['organizationId']!, t['contactId']!, t['startsAt']!),
  ],
);

/**
 * Recordatorios de una cita (ADR-13): «N minutos antes», por el mismo canal de la conversación, hasta el tope por fuente (3; 5 en QR, Messenger e Instagram, validado en el
 * servidor). Los envía una tarea periódica como mensajes automáticos; el estado de entrega es el del mensaje que se creó. Cancelar o reprogramar la cita cancela los
 * pendientes. Sin DELETE: se resuelven (`sent`, `skipped`, `failed`, `cancelled`).
 */
export const appointmentReminders = tenantTable(
  'appointment_reminders',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    appointmentId: uuid('appointment_id').notNull(),
    offsetMinutes: integer('offset_minutes').notNull(),
    sendAt: ts('send_at').notNull(),
    /** scheduled → sent | skipped | failed | cancelled. */
    status: text('status').notNull().default('scheduled'),
    /** Cómo salió: texto libre (ventana abierta) o plantilla. */
    via: text('via'),
    messageId: uuid('message_id'),
    /** Por qué no salió (código; la interfaz lo redacta). */
    reason: text('reason'),
    createdAt: ts('created_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    foreignKey({ name: 'appointment_reminders_appointment_fk', columns: [t['organizationId']!, t['appointmentId']!], foreignColumns: [appointments.organizationId, appointments.id] }),
    foreignKey({ name: 'appointment_reminders_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    check('appointment_reminders_status_valid', sql`${t['status']!} IN ('scheduled', 'sent', 'skipped', 'failed', 'cancelled')`),
    check('appointment_reminders_via_valid', sql`${t['via']!} IS NULL OR ${t['via']!} IN ('text', 'template')`),
    check('appointment_reminders_offset_valid', sql`${t['offsetMinutes']!} BETWEEN 1 AND 43200`),
    check('appointment_reminders_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 60`),
    check('appointment_reminders_resolved_consistent', sql`(${t['status']!} = 'scheduled') = (${t['resolvedAt']!} IS NULL)`),
    check('appointment_reminders_sent_complete', sql`${t['status']!} <> 'sent' OR (${t['messageId']!} IS NOT NULL AND ${t['via']!} IS NOT NULL)`),
    // Un mismo «N minutos antes» una sola vez entre los pendientes de la cita
    uniqueIndex('appointment_reminders_pending_uq').on(t['organizationId']!, t['appointmentId']!, t['offsetMinutes']!).where(sql`${t['status']!} = 'scheduled'`),
    // Lo que la tarea busca cada pasada: los pendientes por vencer
    index('appointment_reminders_due_idx').on(t['organizationId']!, t['sendAt']!).where(sql`${t['status']!} = 'scheduled'`),
    index('appointment_reminders_appointment_idx').on(t['organizationId']!, t['appointmentId']!, t['offsetMinutes']!),
  ],
);

/**
 * Correos de una cita al cliente (ADR-106): confirmación, aviso de cambio de hora y recordatorios. TABLA DE NEGOCIO (tenant), RLS FORZADA, sin DELETE. No guarda la dirección ni el texto: se resuelven al
 * enviar (la dirección de la cita o la de la ficha). La tarea `appointment-emails` reclama cada fila (`next_attempt_at` hace de arrendamiento), envía FUERA de la transacción y anota el resultado.
 */
export const appointmentEmails = tenantTable(
  'appointment_emails',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    appointmentId: uuid('appointment_id').notNull(),
    /** confirmation | rescheduled | reminder. */
    kind: text('kind').notNull(),
    /** Solo en los recordatorios: «N minutos antes». */
    offsetMinutes: integer('offset_minutes'),
    sendAt: ts('send_at').notNull(),
    /** scheduled → sent | skipped | failed | cancelled. */
    status: text('status').notNull().default('scheduled'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull(),
    /** Por qué no salió (código; la interfaz lo redacta). */
    reason: text('reason'),
    createdAt: ts('created_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    foreignKey({ name: 'appointment_emails_appointment_fk', columns: [t['organizationId']!, t['appointmentId']!], foreignColumns: [appointments.organizationId, appointments.id] }),
    check('appointment_emails_kind_valid', sql`${t['kind']!} IN ('confirmation', 'rescheduled', 'reminder')`),
    check('appointment_emails_offset_valid', sql`(${t['kind']!} = 'reminder') = (${t['offsetMinutes']!} IS NOT NULL) AND (${t['offsetMinutes']!} IS NULL OR ${t['offsetMinutes']!} BETWEEN 1 AND 43200)`),
    check('appointment_emails_status_valid', sql`${t['status']!} IN ('scheduled', 'sent', 'skipped', 'failed', 'cancelled')`),
    check('appointment_emails_attempts_valid', sql`${t['attempts']!} BETWEEN 0 AND 10`),
    check('appointment_emails_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 60`),
    check('appointment_emails_resolved_consistent', sql`(${t['status']!} = 'scheduled') = (${t['resolvedAt']!} IS NULL)`),
    index('appointment_emails_due_idx').on(t['organizationId']!, t['nextAttemptAt']!).where(sql`${t['status']!} = 'scheduled'`),
    index('appointment_emails_appointment_idx').on(t['organizationId']!, t['appointmentId']!, t['sendAt']!),
  ],
);
