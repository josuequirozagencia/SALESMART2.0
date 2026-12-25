import { sql } from 'drizzle-orm';
import { check, integer, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core';
import { tenantTable } from './helpers';
import { users } from './identity';

/**
 * Tope de mensajes automáticos SIN RESPUESTA por contacto (ADR-100). TABLA DE NEGOCIO (tenant), RLS FORZADA, una fila por empresa, sin DELETE. Vacío (o sin fila) = sin tope.
 */
export const sendLimits = tenantTable(
  'send_limits',
  {
    perDay: integer('per_day'),
    perWeek: integer('per_week'),
    updatedBy: uuid('updated_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'send_limits_pk', columns: [t['organizationId']!] }),
    check('send_limits_per_day_valid', sql`${t['perDay']!} IS NULL OR ${t['perDay']!} BETWEEN 1 AND 20`),
    check('send_limits_per_week_valid', sql`${t['perWeek']!} IS NULL OR ${t['perWeek']!} BETWEEN 1 AND 50`),
  ],
);
