import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { conversations, messages } from './conversations';
import { tenantTable } from './helpers';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Mensajes en espera (ADR-83): el texto que una persona envió y que aguarda su cuenta atrás por si quiere editarlo o deshacerlo. NO es un mensaje todavía: el mensaje nace cuando sale
 * (`message_id`), así nada que lea mensajes tiene que ignorarlo. TABLA DE NEGOCIO (tenant): `organization_id` + RLS FORZADA; sin DELETE. `body` es dato personal: no va a logs ni a la auditoría.
 * waiting (cuenta atrás) · editing (pausada) · unsent (no salió; espera que la persona decida) → sent | discarded.
 */
export const heldMessages = tenantTable(
  'held_messages',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    conversationId: uuid('conversation_id').notNull(),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    body: text('body').notNull(),
    /** El mensaje que cita, si responde a uno. */
    replyToMessageId: uuid('reply_to_message_id'),
    /** La ventana que tenía la persona al enviarlo: guardar una edición reinicia la cuenta con este tiempo. */
    delaySeconds: integer('delay_seconds').notNull(),
    sendAfter: ts('send_after').notNull(),
    status: text('status').notNull().default('waiting'),
    /** Por qué no salió (código; la interfaz lo redacta). */
    reason: text('reason'),
    /** El mensaje en que se convirtió, cuando salió. */
    messageId: uuid('message_id'),
    editStartedAt: ts('edit_started_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    foreignKey({ name: 'held_messages_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'held_messages_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    foreignKey({ name: 'held_messages_reply_to_fk', columns: [t['organizationId']!, t['replyToMessageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    check('held_messages_status_valid', sql`${t['status']!} IN ('waiting', 'editing', 'unsent', 'sent', 'discarded')`),
    check('held_messages_body_shape', sql`length(btrim(${t['body']!})) BETWEEN 1 AND 4096`),
    check('held_messages_delay_valid', sql`${t['delaySeconds']!} IN (10, 30, 60)`),
    check('held_messages_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 60`),
    check('held_messages_resolved_consistent', sql`(${t['status']!} IN ('sent', 'discarded')) = (${t['resolvedAt']!} IS NOT NULL)`),
    check('held_messages_sent_has_message', sql`(${t['status']!} = 'sent') = (${t['messageId']!} IS NOT NULL)`),
    // Lo que la tarea busca cada pasada
    index('held_messages_due_idx').on(t['organizationId']!, t['sendAfter']!).where(sql`${t['status']!} = 'waiting'`),
    index('held_messages_conversation_idx').on(t['organizationId']!, t['conversationId']!, t['createdAt']!),
  ],
);

/** La ventana para editar que eligió cada persona en cada empresa (ADR-83). Sin fila: apagada. TABLA DE NEGOCIO, sin DELETE. */
export const sendPreferences = tenantTable(
  'send_preferences',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    userId: uuid('user_id').notNull().references(() => users.id),
    delaySeconds: integer('delay_seconds').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('send_preferences_user_uq').on(t['organizationId']!, t['userId']!),
    check('send_preferences_delay_valid', sql`${t['delaySeconds']!} IN (0, 10, 30, 60)`),
  ],
);
