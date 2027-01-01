import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { channelAccounts } from './channels';
import { conversations, messages } from './conversations';
import { tasks } from './crm';
import { appointments } from './appointments';
import { tenantTable } from './helpers';
import { sales } from './sales';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Menciones «@» en las notas internas (F1, ADR-57): a quién nombra cada nota. TABLA DE NEGOCIO (tenant): `organization_id` + RLS FORZADA; SOLO INSERCIÓN (una nota no se edita, así que sus
 * menciones no cambian). El servidor valida cada persona (activa, de la empresa y con acceso a la conversación) antes de guardarla: mencionar no da acceso.
 */
export const messageMentions = tenantTable(
  'message_mentions',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    messageId: uuid('message_id').notNull(),
    userId: uuid('user_id').notNull().references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'message_mentions_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    // Una persona se menciona una vez por nota
    uniqueIndex('message_mentions_message_user_uq').on(t['organizationId']!, t['messageId']!, t['userId']!),
  ],
);

/**
 * Centro de avisos dentro de la aplicación (F1, ADR-57). Un aviso es PARA UNA PERSONA (`user_id`): solo ella lo ve (ni el administrador). Por ahora un solo tipo, `mention`; el modelo admite otros
 * (`type`) sin cambiar la tabla. SIN DELETE: se marca leído (`read_at`). El texto NO se copia aquí: el extracto se lee del mensaje al pedir la lista, así el dato personal vive en un solo sitio
 * y desaparece de la lista junto con la visibilidad de la conversación.
 */
export const notifications = tenantTable(
  'notifications',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    /** El destinatario. */
    userId: uuid('user_id').notNull().references(() => users.id),
    type: text('type').notNull(),
    /** Quien lo provocó (quien escribió la nota). */
    actorId: uuid('actor_id').references(() => users.id),
    conversationId: uuid('conversation_id'),
    messageId: uuid('message_id'),
    /** Avisos de tareas (F2, ADR-58). */
    taskId: uuid('task_id'),
    /** Avisos de una venta nueva (v13 S4.2). */
    saleId: uuid('sale_id'),
    /** Avisos de una cita (V28, ADR-79): sin asesor, asignada, cambiada por la IA o con un choque al traspasarla. */
    appointmentId: uuid('appointment_id'),
    /** Alertas de salud de una conexión (v19 B1): cuál conexión y por qué (`lag`, `silent`, `failed`, `backlog`, `token_rejected`). */
    channelAccountId: uuid('channel_account_id'),
    alertReason: text('alert_reason'),
    createdAt: ts('created_at').notNull().defaultNow(),
    readAt: ts('read_at'),
  },
  (t) => [
    foreignKey({ name: 'notifications_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'notifications_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    foreignKey({ name: 'notifications_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'notifications_sale_fk', columns: [t['organizationId']!, t['saleId']!], foreignColumns: [sales.organizationId, sales.id] }),
    foreignKey({ name: 'notifications_appointment_fk', columns: [t['organizationId']!, t['appointmentId']!], foreignColumns: [appointments.organizationId, appointments.id] }),
    foreignKey({ name: 'notifications_task_fk', columns: [t['organizationId']!, t['taskId']!], foreignColumns: [tasks.organizationId, tasks.id] }),
    check('notifications_type_valid', sql`${t['type']!} IN ('mention', 'task_assigned', 'task_due', 'calendar_reconnect', 'sale_created', 'connection_health', 'appointment_unassigned', 'appointment_assigned', 'appointment_changed', 'appointment_clash', 'follow_up_replied', 'meta_events_stuck', 'contact_qualified')`),
    // Un aviso de cita lleva su cita y nada más; ningún otro tipo lleva cita
    check('notifications_appointment_shape', sql`(${t['type']!} IN ('appointment_unassigned', 'appointment_assigned', 'appointment_changed', 'appointment_clash') AND ${t['appointmentId']!} IS NOT NULL AND ${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL AND ${t['saleId']!} IS NULL) OR (${t['type']!} NOT IN ('appointment_unassigned', 'appointment_assigned', 'appointment_changed', 'appointment_clash') AND ${t['appointmentId']!} IS NULL)`),
    // «Cita sin asesor»: un solo aviso por persona y cita, para siempre (D, V28 3.4). Los demás de citas: uno SIN LEER por persona, cita y tipo
    uniqueIndex('notifications_appointment_unassigned_uq').on(t['organizationId']!, t['userId']!, t['appointmentId']!).where(sql`${t['type']!} = 'appointment_unassigned'`),
    uniqueIndex('notifications_appointment_uq').on(t['organizationId']!, t['userId']!, t['appointmentId']!, t['type']!).where(sql`${t['type']!} IN ('appointment_assigned', 'appointment_changed', 'appointment_clash') AND ${t['readAt']!} IS NULL`),
    // Una alerta de conexión lleva su conexión y su motivo, y nada más; ningún otro tipo lleva conexión ni motivo
    check('notifications_connection_shape', sql`(${t['type']!} = 'connection_health' AND ${t['channelAccountId']!} IS NOT NULL AND ${t['alertReason']!} IN ('lag', 'silent', 'failed', 'backlog', 'token_rejected') AND ${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL AND ${t['saleId']!} IS NULL AND ${t['actorId']!} IS NULL) OR (${t['type']!} <> 'connection_health' AND ${t['channelAccountId']!} IS NULL AND ${t['alertReason']!} IS NULL)`),
    // Una sola alerta SIN LEER por persona, conexión y motivo (si el problema sigue no se acumulan)
    uniqueIndex('notifications_connection_uq').on(t['organizationId']!, t['userId']!, t['channelAccountId']!, t['alertReason']!).where(sql`${t['type']!} = 'connection_health' AND ${t['readAt']!} IS NULL`),
    // Un aviso de venta nueva lleva su venta y quien la registró; ninguna conversación, nota ni tarea
    check('notifications_sale_shape', sql`${t['type']!} <> 'sale_created' OR (${t['saleId']!} IS NOT NULL AND ${t['actorId']!} IS NOT NULL AND ${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL)`),
    // Un solo aviso por persona y venta (repetir el registro no duplica)
    uniqueIndex('notifications_sale_uq').on(t['organizationId']!, t['userId']!, t['saleId']!).where(sql`${t['type']!} = 'sale_created'`),
    // «El cliente respondió a tu seguimiento» (ADR-87): lleva su conversación y el mensaje del cliente; ninguna cita, venta ni tarea. Un solo aviso por persona y mensaje
    check('notifications_follow_up_shape', sql`${t['type']!} <> 'follow_up_replied' OR (${t['conversationId']!} IS NOT NULL AND ${t['messageId']!} IS NOT NULL AND ${t['taskId']!} IS NULL AND ${t['saleId']!} IS NULL AND ${t['appointmentId']!} IS NULL)`),
    uniqueIndex('notifications_follow_up_uq').on(t['organizationId']!, t['userId']!, t['messageId']!).where(sql`${t['type']!} = 'follow_up_replied'`),
    // «Prospecto calificado por la IA» (ADR-102): lleva su conversación y nada más. Uno SIN LEER por persona y conversación
    check('notifications_qualified_shape', sql`${t['type']!} <> 'contact_qualified' OR (${t['conversationId']!} IS NOT NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL AND ${t['saleId']!} IS NULL AND ${t['appointmentId']!} IS NULL AND ${t['actorId']!} IS NULL)`),
    uniqueIndex('notifications_qualified_uq').on(t['organizationId']!, t['userId']!, t['conversationId']!).where(sql`${t['type']!} = 'contact_qualified' AND ${t['readAt']!} IS NULL`),
    // Una mención lleva su conversación y su nota
    check('notifications_mention_shape', sql`${t['type']!} <> 'mention' OR (${t['conversationId']!} IS NOT NULL AND ${t['messageId']!} IS NOT NULL AND ${t['actorId']!} IS NOT NULL)`),
    // Un aviso de tarea lleva su tarea (y ninguna conversación)
    check('notifications_task_shape', sql`${t['type']!} NOT IN ('task_assigned', 'task_due') OR (${t['taskId']!} IS NOT NULL AND ${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL)`),
    // «Eventos a Meta sin salir» (2026-12-23): no se refiere a nada (el detalle está en el panel de eventos). A lo sumo uno SIN LEER por persona
    check('notifications_meta_events_shape', sql`${t['type']!} <> 'meta_events_stuck' OR (${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL AND ${t['saleId']!} IS NULL AND ${t['appointmentId']!} IS NULL AND ${t['actorId']!} IS NULL)`),
    uniqueIndex('notifications_meta_events_uq').on(t['organizationId']!, t['userId']!).where(sql`${t['type']!} = 'meta_events_stuck' AND ${t['readAt']!} IS NULL`),
    // Un aviso de calendario (v11 67c) no se refiere a nada más: ni conversación, ni nota, ni tarea, ni autor
    check('notifications_calendar_shape', sql`${t['type']!} <> 'calendar_reconnect' OR (${t['conversationId']!} IS NULL AND ${t['messageId']!} IS NULL AND ${t['taskId']!} IS NULL AND ${t['actorId']!} IS NULL)`),
    // Una sola alerta de «reconectar» SIN LEER por persona (si sigue roto no se acumulan)
    uniqueIndex('notifications_calendar_uq').on(t['organizationId']!, t['userId']!).where(sql`${t['type']!} = 'calendar_reconnect' AND ${t['readAt']!} IS NULL`),
    // Un solo aviso por persona, tarea y tipo (repetir la tarea periódica no duplica)
    uniqueIndex('notifications_task_uq').on(t['organizationId']!, t['userId']!, t['taskId']!, t['type']!).where(sql`${t['taskId']!} IS NOT NULL`),
    // Un solo aviso por persona y nota
    uniqueIndex('notifications_mention_uq').on(t['organizationId']!, t['userId']!, t['messageId']!).where(sql`${t['type']!} = 'mention'`),
    // La lista de una persona, lo más reciente primero, y el contador de no leídos
    index('notifications_user_idx').on(t['organizationId']!, t['userId']!, t['createdAt']!, t['id']!),
    index('notifications_unread_idx').on(t['organizationId']!, t['userId']!).where(sql`${t['readAt']!} IS NULL`),
  ],
);

/**
 * Qué avisos quiere recibir cada persona en cada empresa (2026-12-23). Sin fila: los recibe. Hoy solo el de «eventos a Meta sin salir», que llega a quien administra las integraciones.
 * TABLA DE NEGOCIO, sin DELETE.
 */
export const notificationPreferences = tenantTable(
  'notification_preferences',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    userId: uuid('user_id').notNull().references(() => users.id),
    metaEventsAlert: boolean('meta_events_alert').notNull().default(true),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('notification_preferences_user_uq').on(t['organizationId']!, t['userId']!)],
);
