import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { agents } from './ai-agents';
import { contacts } from './crm';
import { conversations, messages } from './conversations';
import { tenantTable } from './helpers';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Prospecto calificado (ADR-102): el cliente dijo qué área o producto le interesa y quiere saber horarios, precios o ambos. Una calificación VIGENTE por contacto; quitarla marca `removed_at`
 * (queda el historial, sin borrado). La pone el agente de IA (`source = 'ai'`, con el agente y el mensaje del cliente que la originó; no se copia el texto) o una persona (`manual`).
 */
export const contactQualifications = tenantTable(
  'contact_qualifications',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id').notNull(),
    interest: text('interest').notNull(),
    wantsSchedule: boolean('wants_schedule').notNull().default(false),
    wantsPrice: boolean('wants_price').notNull().default(false),
    source: text('source').notNull(),
    markedBy: uuid('marked_by').references(() => users.id),
    agentId: uuid('agent_id'),
    conversationId: uuid('conversation_id'),
    messageId: uuid('message_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    removedAt: ts('removed_at'),
    removedBy: uuid('removed_by').references(() => users.id),
  },
  (t) => [
    foreignKey({ name: 'contact_qualifications_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'contact_qualifications_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'contact_qualifications_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'contact_qualifications_message_fk', columns: [t['organizationId']!, t['messageId']!], foreignColumns: [messages.organizationId, messages.id] }),
    check('contact_qualifications_interest_len', sql`length(btrim(${t['interest']!})) BETWEEN 1 AND 120`),
    check('contact_qualifications_wants_something', sql`${t['wantsSchedule']!} OR ${t['wantsPrice']!}`),
    check('contact_qualifications_source_valid', sql`${t['source']!} IN ('ai', 'manual')`),
    uniqueIndex('contact_qualifications_live_uq').on(t['organizationId']!, t['contactId']!).where(sql`${t['removedAt']!} IS NULL`),
    index('contact_qualifications_recent_idx').on(t['organizationId']!, t['createdAt']!),
  ],
);
