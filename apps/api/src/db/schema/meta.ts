import { sql } from 'drizzle-orm';
import { boolean, check, integer, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable } from './helpers';
import { users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Conexión de una empresa con la API de Conversiones de Meta (M6.4, ADR-45 #5/ADR-51): el dataset (pixel) y su token, cifrados con la bóveda de ADR-42 y atados a SU empresa
 * por el AAD (`meta/<empresa>`), más la ventana de gracia del Purchase. TABLA DE NEGOCIO (tenant): `organization_id` + RLS FORZADA; una sola fila por empresa. Sin DELETE: se
 * apaga (`enabled`). El token jamás se devuelve (solo sus últimos 4) ni se registra.
 */
export const metaSettings = tenantTable(
  'meta_settings',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    datasetId: text('dataset_id').notNull(),
    /** Sobre cifrado con el token de acceso. */
    credentialsSealed: text('credentials_sealed').notNull(),
    keyVersion: integer('key_version').notNull(),
    tokenLast4: text('token_last4').notNull(),
    /** Espera antes de enviar el Purchase: si la venta se anula dentro de ella, Meta nunca lo recibe (ADR-18). 0 = enviarlo al instante; máximo 24 h. */
    graceMinutes: integer('grace_minutes').notNull().default(30),
    /** Código de «Eventos de prueba» de Events Manager: con él, Meta muestra los eventos en esa pestaña y no los cuenta. */
    testEventCode: text('test_event_code'),
    /** Cuenta de WhatsApp Business de la empresa: Meta la exige en los eventos de mensajería (V20). Para quien conecta por QR no hay otra forma de saberla. */
    wabaId: text('waba_id'),
    /** Dataset vinculado a esa cuenta, donde Meta recibe los eventos de mensajería. Si falta, se usa `datasetId`. */
    messagingDatasetId: text('messaging_dataset_id'),
    enabled: boolean('enabled').notNull().default(true),
    /** ¿Enviar al pixel el Lead de quien no trae clic de anuncio (p. ej. pasó de la landing a WhatsApp)? Va con el teléfono y el correo con huella SHA-256. Apagado: ese Lead queda omitido. */
    leadWithoutClick: boolean('lead_without_click').notNull().default(false),
    /** Resultado de la última comprobación o envío: null = bien. Texto seguro (nunca el token). */
    lastError: text('last_error'),
    lastCheckAt: ts('last_check_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('meta_settings_dataset_shape', sql`${t['datasetId']!} ~ '^[0-9]{5,30}$'`),
    check('meta_settings_waba_shape', sql`${t['wabaId']!} IS NULL OR ${t['wabaId']!} ~ '^[0-9]{5,30}$'`),
    check('meta_settings_messaging_dataset_shape', sql`${t['messagingDatasetId']!} IS NULL OR ${t['messagingDatasetId']!} ~ '^[0-9]{5,30}$'`),
    check('meta_settings_grace_valid', sql`${t['graceMinutes']!} BETWEEN 0 AND 1440`),
    check('meta_settings_test_code_shape', sql`${t['testEventCode']!} IS NULL OR ${t['testEventCode']!} ~ '^[A-Za-z0-9_-]{1,40}$'`),
    check('meta_settings_last4_shape', sql`length(${t['tokenLast4']!}) BETWEEN 1 AND 4`),
    check('meta_settings_error_len', sql`${t['lastError']!} IS NULL OR length(${t['lastError']!}) <= 300`),
    uniqueIndex('meta_settings_org_uq').on(t['organizationId']!),
  ],
);

/**
 * Sucursales de la API de Conversiones de Meta (2026-12-17, Fase 1 de «pixel y mensajería por sucursal», informe de la Fase A aprobado por el responsable): una empresa puede mandar sus señales
 * a varios pixels/datasets sin separar el chat ni el equipo. Cada sucursal tiene su pixel (`dataset_id`) y su token cifrado con la bóveda de ADR-42, atado a su empresa y a SU sucursal por el AAD
 * (`meta/<empresa>/<sucursal>`). Las filas que vienen de la migración guardan el sobre que ya existía, cifrado con el AAD de antes (`meta/<empresa>`): `legacy_aad = true` hasta que se vuelva a
 * guardar el token. Exactamente UNA sucursal «por omisión» por empresa con configuración de Meta: la usan los departamentos y conexiones sin sucursal asignada, así que una empresa con un solo pixel
 * sigue igual sin tocar nada. Qué departamento usa qué pixel: `queues.meta_branch_id`. Qué conexión manda su mensajería con qué token: `channel_accounts.meta_branch_id`. TABLA DE NEGOCIO (tenant):
 * RLS FORZADA, sin DELETE (se desactiva). El token jamás se devuelve (solo sus últimos 4) ni se registra.
 */
export const metaBranches = tenantTable(
  'meta_branches',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    /** Pixel/dataset de la sucursal. Puede faltar mientras se configura: sin él no sale nada por pixel desde esta sucursal. */
    datasetId: text('dataset_id'),
    /** Sobre cifrado con el token de acceso. */
    credentialsSealed: text('credentials_sealed'),
    keyVersion: integer('key_version'),
    tokenLast4: text('token_last4'),
    /** El sobre se cifró con el AAD de antes (`meta/<empresa>`, la fila de `meta_settings` migrada); al volver a guardar el token pasa al AAD de la sucursal. */
    legacyAad: boolean('legacy_aad').notNull().default(false),
    /** Código de «Eventos de prueba» de Events Manager para el pixel de esta sucursal. */
    testEventCode: text('test_event_code'),
    isDefault: boolean('is_default').notNull().default(false),
    status: text('status').notNull().default('active'),
    /** Resultado de la última comprobación o envío por esta sucursal: null = bien. Texto seguro (nunca el token). */
    lastError: text('last_error'),
    lastCheckAt: ts('last_check_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('meta_branches_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('meta_branches_dataset_shape', sql`${t['datasetId']!} IS NULL OR ${t['datasetId']!} ~ '^[0-9]{5,30}$'`),
    check('meta_branches_credentials_pair', sql`(${t['credentialsSealed']!} IS NULL) = (${t['keyVersion']!} IS NULL) AND (${t['credentialsSealed']!} IS NULL) = (${t['tokenLast4']!} IS NULL)`),
    check('meta_branches_legacy_needs_sealed', sql`NOT ${t['legacyAad']!} OR ${t['credentialsSealed']!} IS NOT NULL`),
    check('meta_branches_last4_shape', sql`${t['tokenLast4']!} IS NULL OR length(${t['tokenLast4']!}) BETWEEN 1 AND 4`),
    check('meta_branches_test_code_shape', sql`${t['testEventCode']!} IS NULL OR ${t['testEventCode']!} ~ '^[A-Za-z0-9_-]{1,40}$'`),
    check('meta_branches_status_valid', sql`${t['status']!} IN ('active', 'inactive')`),
    // La sucursal por omisión no se puede desactivar: primero se elige otra
    check('meta_branches_default_active', sql`NOT ${t['isDefault']!} OR ${t['status']!} = 'active'`),
    check('meta_branches_error_len', sql`${t['lastError']!} IS NULL OR length(${t['lastError']!}) <= 300`),
    uniqueIndex('meta_branches_one_default_uq').on(t['organizationId']!).where(sql`${t['isDefault']!}`),
    uniqueIndex('meta_branches_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`),
  ],
);
