import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { conversations, messages } from './conversations';
import { tenantTable } from './helpers';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Ediciones y eliminaciones que WhatsApp por QR no aceptó en el momento (ADR-84): esperan y se reintentan solas hasta que vence el plazo del propio WhatsApp. Solo nacen cuando algo falló:
 * un cambio que sale a la primera no deja fila. TABLA DE NEGOCIO (tenant): `organization_id` + RLS FORZADA; sin DELETE. `body` es dato personal: no va a logs ni a la auditoría.
 * pending → done | failed (no se pudo; se muestra hasta que la persona lo descarte) | cancelled.
 */
export const messageChanges = tenantTable(
  'message_changes',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    conversationId: uuid('conversation_id').notNull(),
    messageId: uuid('message_id').notNull(),
    action: text('action').notNull(),
    /** El texto nuevo, solo al editar. */
    body: text('body'),
    requestedBy: uuid('requested_by').notNull().references(() => users.id),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull(),
    /** Hasta cuándo deja WhatsApp hacer el cambio: pasada esa hora ya no se intenta. */
    expiresAt: ts('expires_at').notNull(),
    /** Mientras la tarea habla con WhatsApp: nadie más toca este cambio. */
    inFlightUntil: ts('in_flight_until'),
    /** Por qué no se pudo (código; la interfaz lo redacta). */
    reason: text('reason'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    foreignKey({ name: 'message_changes_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'message_changes_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    check('message_changes_action_valid', sql`${t['action']!} IN ('edit', 'delete')`),
    check('message_changes_status_valid', sql`${t['status']!} IN ('pending', 'done', 'failed', 'cancelled')`),
    check('message_changes_body_shape', sql`(${t['action']!} = 'edit') = (${t['body']!} IS NOT NULL) AND (${t['body']!} IS NULL OR length(btrim(${t['body']!})) BETWEEN 1 AND 4096)`),
    check('message_changes_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 60`),
    check('message_changes_resolved_consistent', sql`(${t['status']!} = 'pending') = (${t['resolvedAt']!} IS NULL)`),
    // Un solo cambio en espera por mensaje: el último que pidió la persona
    uniqueIndex('message_changes_pending_uq').on(t['organizationId']!, t['messageId']!).where(sql`${t['status']!} = 'pending'`),
    index('message_changes_due_idx').on(t['organizationId']!, t['nextAttemptAt']!).where(sql`${t['status']!} = 'pending'`),
    index('message_changes_message_idx').on(t['organizationId']!, t['messageId']!, t['createdAt']!),
  ],
);
