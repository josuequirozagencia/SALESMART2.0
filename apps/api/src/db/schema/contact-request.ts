import { sql } from 'drizzle-orm';
import { boolean, check, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable } from './helpers';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Ajustes de «pedir el teléfono» de la empresa (ADR-81, 81.2). Una fila por empresa, que se crea al primer cambio; sin fila el pedido automático está ENCENDIDO y usa el texto por omisión.
 * `auto_enabled` apaga o enciende el mensaje automático (una vez por conversación sin teléfono); `body` es el texto editable (null = el de siempre). Sin DELETE.
 */
export const contactRequestSettings = tenantTable(
  'contact_request_settings',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    autoEnabled: boolean('auto_enabled').notNull().default(true),
    body: text('body'),
    updatedBy: uuid('updated_by').references(() => users.id),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('contact_request_settings_body_len', sql`${t['body']!} IS NULL OR length(btrim(${t['body']!})) BETWEEN 1 AND 500`),
    uniqueIndex('contact_request_settings_org_uq').on(t['organizationId']!),
  ],
);
