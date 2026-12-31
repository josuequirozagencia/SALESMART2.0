import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable, identityTable } from './helpers';
import { organizations, users } from './identity';
import { metaBranches } from './meta';
import { queues } from './queues';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Canales de mensajería (M5.1, ADR-50). `channel_accounts` y `whatsapp_accounts` son TABLAS DE NEGOCIO (tenant): `organization_id` + RLS FORZADA.
 * `channel_routes` es de IDENTIDAD: el webhook de Meta llega sin sesión y hay que saber de qué empresa es el número antes de que exista contexto.
 */

/**
 * Conexión de una empresa a un canal. `meta_cloud` (WhatsApp oficial), `ghl` (GoHighLevel, M7.4: sin credenciales propias, usa las de `ghl_connections`), `evolution` (QR, no oficial) y `zernio` (Facebook,
 * Instagram o WhatsApp a través de Zernio, ADR-82: uno por cuenta social, sin credenciales propias porque la clave es de la plataforma). Las credenciales viven SOLO
 * cifradas (`credentials_sealed`, bóveda de ADR-42) y no se devuelven nunca. Borrado LÓGICO.
 */
export const channelAccounts = tenantTable(
  'channel_accounts',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    provider: text('provider').notNull(),
    isOfficial: boolean('is_official').notNull().default(true),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'),
    credentialsSealed: text('credentials_sealed'),
    keyVersion: integer('key_version'),
    /** Los últimos 4 caracteres del token, para mostrarlos; el valor completo no se puede leer. */
    tokenLast4: text('token_last4'),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** Cola por defecto de la conexión (M5.3): a dónde van las conversaciones nuevas de este número. Sin cola, quedan «sin asignar». */
    queueId: uuid('queue_id'),
    /**
     * Mensajería de Meta por conexión (2026-12-17, Fase 1 de «pixel y mensajería por sucursal»). Los eventos de clic-a-chat van al dataset de mensajería de la conexión por donde entró el clic,
     * nunca al del departamento. `meta_branch_id`: con el token de qué sucursal se manda (null = la sucursal por omisión). `meta_waba_id`: la cuenta de WhatsApp Business que el administrador
     * escribe a mano, SOLO en conexiones sin WABA propia (QR, Zernio); la oficial la toma de `whatsapp_accounts`. `meta_messaging_dataset_id`: el dataset que Meta vincula a esa WABA (uno por WABA).
     * Sin WABA asignada, la conexión sigue mandando como antes, con la mensajería de la empresa (`meta_settings`).
     */
    metaBranchId: uuid('meta_branch_id'),
    metaWabaId: text('meta_waba_id'),
    metaMessagingDatasetId: text('meta_messaging_dataset_id'),
    /** Resultado de la última comprobación de esa mensajería: null = bien. Texto seguro. */
    metaMessagingError: text('meta_messaging_error'),
    metaMessagingCheckedAt: ts('meta_messaging_checked_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    check('channel_accounts_provider_valid', sql`${t['provider']!} IN ('meta_cloud', 'evolution', 'waha', 'ghl', 'zernio')`),
    check('channel_accounts_status_valid', sql`${t['status']!} IN ('active', 'disabled')`),
    check('channel_accounts_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('channel_accounts_last4_shape', sql`${t['tokenLast4']!} IS NULL OR length(${t['tokenLast4']!}) = 4`),
    check('channel_accounts_credentials_pair', sql`(${t['credentialsSealed']!} IS NULL) = (${t['keyVersion']!} IS NULL)`),
    foreignKey({ name: 'channel_accounts_meta_branch_fk', columns: [t['organizationId']!, t['metaBranchId']!], foreignColumns: [metaBranches.organizationId, metaBranches.id] }),
    check('channel_accounts_meta_waba_shape', sql`${t['metaWabaId']!} IS NULL OR ${t['metaWabaId']!} ~ '^[0-9]{5,30}$'`),
    // La WABA a mano es solo para conexiones que no la traen (QR, Zernio): la oficial vive en whatsapp_accounts y no se duplica
    check('channel_accounts_meta_waba_provider', sql`${t['metaWabaId']!} IS NULL OR ${t['provider']!} IN ('evolution', 'waha', 'zernio')`),
    check('channel_accounts_meta_messaging_shape', sql`${t['metaMessagingDatasetId']!} IS NULL OR ${t['metaMessagingDatasetId']!} ~ '^[0-9]{5,30}$'`),
    check('channel_accounts_meta_error_len', sql`${t['metaMessagingError']!} IS NULL OR length(${t['metaMessagingError']!}) <= 300`),
    foreignKey({ name: 'channel_accounts_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    // GoHighLevel (M7.4): un solo canal de GHL por empresa (el de su Location)
    uniqueIndex('channel_accounts_ghl_uq').on(t['organizationId']!).where(sql`${t['provider']!} = 'ghl' AND ${t['deletedAt']!} IS NULL`),
    uniqueIndex('channel_accounts_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/** Datos propios de un número de WhatsApp Cloud API. Uno por conexión. */
export const whatsappAccounts = tenantTable(
  'whatsapp_accounts',
  {
    channelAccountId: uuid('channel_account_id').notNull(),
    wabaId: text('waba_id').notNull(),
    phoneNumberId: text('phone_number_id').notNull(),
    /** false al desconectar el número: el mismo número puede volver a conectarse después. */
    active: boolean('active').notNull().default(true),
    displayPhone: text('display_phone'),
    verifiedName: text('verified_name'),
    lastCheckAt: ts('last_check_at'),
    lastError: text('last_error'),
    /** Última vez que Meta avisó de algo de este número (mensaje o estado): sirve para saber si el webhook está llegando. */
    lastEventAt: ts('last_event_at'),
    /** M5.6a: última sincronización de plantillas con Meta y, si la última falló, por qué (sin datos del cliente ni credenciales). */
    templatesSyncedAt: ts('templates_synced_at'),
    templatesSyncError: text('templates_sync_error'),
    /** Desde cuándo Meta rechaza el token de esta conexión (null = lo acepta). La tarea de salud avisa a los administradores mientras no sea null. */
    tokenRejectedAt: ts('token_rejected_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('whatsapp_accounts_channel_uq').on(t['organizationId']!, t['channelAccountId']!),
    foreignKey({ name: 'whatsapp_accounts_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    check('whatsapp_accounts_waba_shape', sql`${t['wabaId']!} ~ '^[0-9]{5,25}$'`),
    check('whatsapp_accounts_phone_id_shape', sql`${t['phoneNumberId']!} ~ '^[0-9]{5,25}$'`),
    check('whatsapp_accounts_error_len', sql`${t['lastError']!} IS NULL OR length(${t['lastError']!}) <= 300`),
    // Un número solo puede estar activo en UNA conexión de la empresa (en toda la plataforma lo garantiza `channel_routes`)
    uniqueIndex('whatsapp_accounts_phone_active_uq').on(t['organizationId']!, t['phoneNumberId']!).where(sql`${t['active']!}`),
  ],
);

/**
 * Ruta de un número de WhatsApp a su empresa (IDENTIDAD, sin RLS: el webhook la consulta antes de tener contexto). Un número solo puede estar activo en UNA empresa
 * (la clave primaria es el propio `phone_number_id`). Sin DELETE: al desconectar se desactiva, y reconectarlo lo reactiva.
 */
export const channelRoutes = identityTable(
  'channel_routes',
  {
    phoneNumberId: text('phone_number_id').primaryKey(),
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    channelAccountId: uuid('channel_account_id').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('channel_routes_phone_id_shape', sql`${t.phoneNumberId} ~ '^[0-9]{5,25}$'`),
    index('channel_routes_org_idx').on(t.organizationId),
  ],
);

/**
 * Sesión de WhatsApp por QR de una conexión `evolution` (M9.6, ADR-54/ADR-31; canal NO OFICIAL). Una por conexión. `instance_name` es el nombre de la instancia en Evolution (aleatorio, nunca el de la empresa).
 * `state`: `created` (sin vincular), `connecting` (esperando el QR o reconectando: NO es una caída), `open` (sesión activa), `logged_out` (el teléfono cerró la sesión: hay que escanear otro QR) y `closed` (se
 * cayó por otra razón). Las claves de Evolution NO viven aquí (la clave global es de la plataforma) y el token del webhook solo existe como hash en `qr_routes`.
 */
export const qrAccounts = tenantTable(
  'qr_accounts',
  {
    channelAccountId: uuid('channel_account_id').notNull(),
    instanceName: text('instance_name').notNull(),
    state: text('state').notNull().default('created'),
    phoneE164: text('phone_e164'),
    profileName: text('profile_name'),
    /** Primera vez que la sesión quedó abierta. */
    firstConnectedAt: ts('first_connected_at'),
    /** Sin uso desde el 2026-12-20 (ADR-54, enmienda): ya no hay calentamiento ni tope diario. Las columnas se conservan. */
    warmupWaived: boolean('warmup_waived').notNull().default(false),
    /** Cuándo se hizo esa declaración (para dejar rastro de cuándo se aceptó el riesgo). */
    warmupWaivedAt: ts('warmup_waived_at'),
    connectedAt: ts('connected_at'),
    /** Última vez que Evolution avisó de algo de esta sesión. */
    lastEventAt: ts('last_event_at'),
    /** Última vez que el latido consultó el estado de la sesión. */
    lastHeartbeatAt: ts('last_heartbeat_at'),
    lastError: text('last_error'),
    /** Última «puesta al día» (v19 B3): cuándo corrió, cuántos mensajes halló en Evolution, cuántos eran nuevos, si hubo más de los que se leyeron y el motivo del fallo (sin datos de clientes). */
    lastCatchUpAt: ts('last_catch_up_at'),
    lastCatchUpFound: integer('last_catch_up_found'),
    lastCatchUpRecovered: integer('last_catch_up_recovered'),
    lastCatchUpTruncated: boolean('last_catch_up_truncated'),
    lastCatchUpError: text('last_catch_up_error'),
    /** Desde cuándo está caída la sesión (para decir hace cuánto y para no avisar dos veces). */
    downSince: ts('down_since'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('qr_accounts_channel_uq').on(t['organizationId']!, t['channelAccountId']!),
    uniqueIndex('qr_accounts_instance_uq').on(t['instanceName']!),
    foreignKey({ name: 'qr_accounts_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    check('qr_accounts_state_valid', sql`${t['state']!} IN ('created', 'connecting', 'open', 'logged_out', 'closed')`),
    check('qr_accounts_instance_shape', sql`${t['instanceName']!} ~ '^[a-z0-9-]{8,60}$'`),
    check('qr_accounts_catch_up_counts', sql`(${t['lastCatchUpFound']!} IS NULL OR ${t['lastCatchUpFound']!} >= 0) AND (${t['lastCatchUpRecovered']!} IS NULL OR ${t['lastCatchUpRecovered']!} >= 0)`),
    check('qr_accounts_catch_up_error_len', sql`${t['lastCatchUpError']!} IS NULL OR length(${t['lastCatchUpError']!}) <= 300`),
    check('qr_accounts_error_len', sql`${t['lastError']!} IS NULL OR length(${t['lastError']!}) <= 300`),
  ],
);

/**
 * Cambios de estado de cada sesión de WhatsApp por QR (V34, medición): una fila por transición (`connecting`, `open`, `closed`…) con el código que informó Evolution. Sirve para ver cada cuánto
 * se reconecta una línea y relacionarlo con el atraso de los mensajes. TABLA DE NEGOCIO (RLS forzada); solo se inserta; sin teléfonos ni textos. La retención de 30 días la hace la tarea de salud.
 */
export const qrConnectionEvents = tenantTable(
  'qr_connection_events',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    channelAccountId: uuid('channel_account_id').notNull(),
    fromState: text('from_state').notNull(),
    toState: text('to_state').notNull(),
    /** `statusReason` de Evolution (200 normal, 401 cerrada desde el teléfono, 428 QR agotado…). */
    reason: integer('reason'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'qr_connection_events_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    index('qr_connection_events_recent_idx').on(t['organizationId']!, t['channelAccountId']!, t['at']!),
    check('qr_connection_events_state_valid', sql`${t['fromState']!} IN ('created', 'connecting', 'open', 'logged_out', 'closed') AND ${t['toState']!} IN ('created', 'connecting', 'open', 'logged_out', 'closed')`),
  ],
);

/**
 * App de Meta PROPIA de una empresa (ADR-80), para su WhatsApp oficial. Tabla de NEGOCIO. El secreto de la app y el token de verificación viven SOLO cifrados en un mismo sobre
 * (`credentials_sealed`, bóveda de ADR-42, AAD `wa-app/<empresa>`); el secreto no vuelve a salir (solo últimos 4). Una vigente por empresa; sin DELETE: quitarla marca `removed_at` y BORRA el sobre.
 */
export const metaApps = tenantTable(
  'meta_apps',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    appId: text('app_id').notNull(),
    appName: text('app_name'),
    credentialsSealed: text('credentials_sealed'),
    keyVersion: integer('key_version'),
    appSecretLast4: text('app_secret_last4'),
    /** Cuándo Meta verificó la dirección del webhook de esta empresa (GET con el token correcto). */
    verifiedAt: ts('verified_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    removedAt: ts('removed_at'),
  },
  (t) => [
    check('meta_apps_app_id_shape', sql`${t['appId']!} ~ '^[0-9]{5,25}$'`),
    check('meta_apps_name_len', sql`${t['appName']!} IS NULL OR length(${t['appName']!}) <= 120`),
    check('meta_apps_last4_shape', sql`${t['appSecretLast4']!} IS NULL OR length(${t['appSecretLast4']!}) = 4`),
    // Vigente ⇔ con credenciales; quitada ⇒ sin ellas
    check(
      'meta_apps_credentials_live',
      sql`(${t['removedAt']!} IS NULL AND ${t['credentialsSealed']!} IS NOT NULL AND ${t['keyVersion']!} IS NOT NULL) OR (${t['removedAt']!} IS NOT NULL AND ${t['credentialsSealed']!} IS NULL AND ${t['keyVersion']!} IS NULL AND ${t['appSecretLast4']!} IS NULL)`,
    ),
    uniqueIndex('meta_apps_one_live_uq').on(t['organizationId']!).where(sql`${t['removedAt']!} IS NULL`),
  ],
);

/**
 * Dirección propia del webhook de Meta de cada empresa (ADR-80 #2). Tabla de IDENTIDAD: Meta avisa SIN sesión y hay que saber de qué empresa es antes de que exista contexto. Solo el identificador
 * opaco (v4 aleatorio): NO guarda ningún secreto (se leen de `meta_apps` ya con el contexto de la empresa). Una por empresa; sin DELETE: volver a configurar la app conserva la dirección.
 */
export const metaAppRoutes = identityTable(
  'meta_app_routes',
  {
    id: uuid('id').primaryKey(),
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
  },
  (t) => [uniqueIndex('meta_app_routes_org_uq').on(t.organizationId)],
);
