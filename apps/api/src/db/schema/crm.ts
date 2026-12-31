import { sql } from 'drizzle-orm';
import { boolean, check, date, foreignKey, index, integer, jsonb, primaryKey, smallint, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable } from './helpers';
import { channelAccounts } from './channels';
import { users } from './identity';
import { metaBranches } from './meta';
import { queues } from './queues';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * CRM base (M3, ADR-43). TABLAS DE NEGOCIO (tenant): `organization_id` + RLS FORZADA por `tenantTable()`; el aislamiento entre organizaciones lo da la BD.
 * La visibilidad POR PERSONA (el asesor ve sus contactos) la aplica el servidor en cada consulta (ver `ContactsRepository`), no la RLS.
 */

/**
 * Contacto. Borrado LÓGICO (`deleted_at`): `app_rw` no tiene DELETE. Los teléfonos viven en `contact_phones`. `owner_id` = quién lo atiende (null = sin asignar).
 * `consent` es el consentimiento para escribirle: los contactos importados NO reciben mensajes automáticos sin él (F11).
 */
export const contacts = tenantTable(
  'contacts',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    email: text('email'),
    ownerId: uuid('owner_id').references(() => users.id),
    source: text('source').notNull().default('manual'),
    /** Canal de entrada en lenguaje humano (M3.3 §11): se fija al CREAR el contacto y no se sobreescribe. */
    channel: varchar('channel', { length: 20 }).notNull().default('manual'),
    /** De dónde vino el nombre (Tres mejoras · Parte 1): la IA solo reemplaza el de un perfil, uno suyo o uno automático; nunca lo que escribió una persona. */
    nameSource: text('name_source').notNull().default('manual'),
    consent: text('consent').notNull().default('unknown'),
    consentUpdatedAt: ts('consent_updated_at'),
    // Atribución de Meta Ads (M3.3, ADR-45): primer clic (inmutable una vez grabado) y último clic de Click-to-WhatsApp. `ctwa_cl_id` es el del último clic.
    ctwaClId: text('ctwa_cl_id'),
    /** Conexión por la que entró ese último clic (2026-12-17): decide a qué dataset de mensajería va el evento de clic-a-chat. Null = no se sabe (clics viejos o de un origen sin conexión). */
    ctwaChannelAccountId: uuid('ctwa_channel_account_id'),
    firstTouchAt: ts('first_touch_at'),
    firstTouchSource: text('first_touch_source'),
    firstTouchCampaign: text('first_touch_campaign'),
    firstTouchAdset: text('first_touch_adset'),
    firstTouchAd: text('first_touch_ad'),
    /** Id del anuncio de Meta del primer/último toque (M6.6): el nombre puede repetirse o cambiar, el id no. */
    firstTouchAdId: text('first_touch_ad_id'),
    lastTouchAt: ts('last_touch_at'),
    lastTouchSource: text('last_touch_source'),
    lastTouchCampaign: text('last_touch_campaign'),
    lastTouchAdset: text('last_touch_adset'),
    lastTouchAd: text('last_touch_ad'),
    lastTouchAdId: text('last_touch_ad_id'),
    /** Foto de perfil (v5): clave en el almacenamiento (`org/<empresa>/contacts/<contacto>/…`). Solo la trae WhatsApp por QR; `photo_checked_at` es la última vez que se pidió (se reintenta a los 7 días). */
    photoKey: text('photo_key'),
    photoCheckedAt: ts('photo_checked_at'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
foreignKey({ name: 'contacts_ctwa_channel_fk', columns: [t['organizationId']!, t['ctwaChannelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
        check('contacts_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 200`),
    check('contacts_email_shape', sql`${t['email']!} IS NULL OR (${t['email']!} = lower(${t['email']!}) AND length(${t['email']!}) <= 254 AND ${t['email']!} ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]{2,}$')`),
    check('contacts_channel_valid', sql`${t['channel']!} IN ('facebook', 'instagram', 'whatsapp', 'manual', 'other')`),
    check('contacts_source_shape', sql`${t['source']!} ~ '^[a-z][a-z0-9_]{1,31}$'`),
    check('contacts_name_source_valid', sql`${t['nameSource']!} IN ('profile', 'manual', 'ai', 'import', 'form')`),
    check('contacts_consent_valid', sql`${t['consent']!} IN ('unknown', 'granted', 'revoked')`),
    check('contacts_ctwa_cl_id_shape', sql`${t['ctwaClId']!} IS NULL OR length(btrim(${t['ctwaClId']!})) BETWEEN 1 AND 500`),
    check('contacts_touch_source_shape', sql`(${t['firstTouchSource']!} IS NULL OR ${t['firstTouchSource']!} ~ '^[a-z][a-z0-9_]{1,31}$') AND (${t['lastTouchSource']!} IS NULL OR ${t['lastTouchSource']!} ~ '^[a-z][a-z0-9_]{1,31}$')`),
    index('contacts_org_created_idx').on(t['organizationId']!, t['createdAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL`),
    index('contacts_org_updated_idx').on(t['organizationId']!, t['updatedAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL`),
    index('contacts_org_name_idx').on(t['organizationId']!, sql`lower(${t['name']!})`, t['id']!).where(sql`${t['deletedAt']!} IS NULL`),
    index('contacts_org_owner_idx').on(t['organizationId']!, t['ownerId']!).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/**
 * Teléfono de un contacto, en E.164. Único por organización mientras esté vigente (`deleted_at IS NULL`); al borrar el contacto sus teléfonos
 * se marcan borrados y el número queda libre. A lo sumo UNO es el principal. Sin DELETE para `app_rw`.
 */
export const contactPhones = tenantTable(
  'contact_phones',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id').notNull(),
    e164: text('e164').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    // FK compuesta: un teléfono solo puede colgar de un contacto de SU organización (las FK simples eluden la RLS, M0 §5)
    foreignKey({ name: 'contact_phones_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('contact_phones_e164_shape', sql`${t['e164']!} ~ '^[+][1-9][0-9]{7,14}$'`),
    uniqueIndex('contact_phones_org_e164_uq').on(t['organizationId']!, t['e164']!).where(sql`${t['deletedAt']!} IS NULL`),
    uniqueIndex('contact_phones_one_primary_uq').on(t['organizationId']!, t['contactId']!).where(sql`${t['isPrimary']!} AND ${t['deletedAt']!} IS NULL`),
    index('contact_phones_contact_idx').on(t['organizationId']!, t['contactId']!),
  ],
);

/**
 * Identidades de un contacto fuera de su teléfono: `wa_lid` (ADR-73, v19), el código interno `…@lid` de WhatsApp por QR, y `wa_bsuid` (ADR-81), el identificador de la persona para el negocio en WhatsApp oficial. Sirven para reconocer al
 * mismo contacto en el siguiente mensaje y para saber a qué contacto aplicar el teléfono cuando por fin llega. Único por empresa (el mismo código en otra empresa es otro contacto). Sin DELETE para `app_rw`.
 */
export const contactIdentities = tenantTable(
  'contact_identities',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id').notNull(),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'contact_identities_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('contact_identities_kind_valid', sql`${t['kind']!} IN ('wa_lid', 'wa_bsuid', 'fb_sender', 'ig_sender')`),
    check('contact_identities_lid_shape', sql`${t['kind']!} <> 'wa_lid' OR ${t['value']!} ~ '^[0-9]{5,30}@lid$'`),
    check('contact_identities_bsuid_shape', sql`${t['kind']!} <> 'wa_bsuid' OR ${t['value']!} ~ '^[A-Z]{2}[.](ENT[.])?[A-Za-z0-9]{1,128}$'`),
    // Quién es la persona en Messenger o en Instagram Direct (ADR-82): el identificador de la conversación en esa página o cuenta; ahí no hay teléfono
    check('contact_identities_sender_shape', sql`${t['kind']!} NOT IN ('fb_sender', 'ig_sender') OR ${t['value']!} ~ '^[A-Za-z0-9_.:-]{1,128}$'`),
    uniqueIndex('contact_identities_org_kind_value_uq').on(t['organizationId']!, t['kind']!, t['value']!),
    index('contact_identities_contact_idx').on(t['organizationId']!, t['contactId']!),
  ],
);

/**
 * El anuncio de Meta de donde llegan los clientes (v20, ADR-55): UNA fila por anuncio y empresa, con lo que el mensaje trae (titular, texto, dirección, red) y la miniatura guardada UNA vez en el almacenamiento
 * (la miniatura viaja en cada aviso; aquí se guarda una sola copia). No trae campaña ni conjunto: solo el id del anuncio. Sin DELETE para `app_rw`.
 */
export const adCreatives = tenantTable(
  'ad_creatives',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    sourceId: text('source_id').notNull(),
    headline: text('headline'),
    body: text('body'),
    sourceUrl: text('source_url'),
    platform: text('platform'),
    thumbnailKey: text('thumbnail_key'),
    thumbnailMime: text('thumbnail_mime'),
    /**
     * Miniatura pendiente de descargar (Escalamiento, enmienda a ADR-55): Zernio y Meta oficial solo traen una dirección, nunca los bytes (a diferencia de WhatsApp por QR, que los trae
     * inline). Mientras `thumbnailKey` siga vacío, la tarea `ad-thumbnails` la intenta bajar; al lograrlo (o al agotar los intentos) esta columna vuelve a null.
     */
    thumbnailPendingUrl: text('thumbnail_pending_url'),
    thumbnailAttempts: integer('thumbnail_attempts').notNull().default(0),
    nextThumbnailAttemptAt: ts('next_thumbnail_attempt_at'),
    /** Nombres reales de la Marketing API (v20): anuncio, conjunto y campaña. Se rellenan con la tarea `ad-names` si la empresa conectó Meta; null = aún no consultado o Meta no lo devolvió. */
    adName: text('ad_name'),
    adsetId: text('adset_id'),
    adsetName: text('adset_name'),
    campaignId: text('campaign_id'),
    campaignName: text('campaign_name'),
    /** Última consulta a Meta y su resultado: `ok`, `not_found` (Meta no lo devuelve), `no_access` (el token no puede leer anuncios) o `error` (pasajero). null = nunca consultado. */
    namesCheckedAt: ts('names_checked_at'),
    namesStatus: text('names_status'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ad_creatives_org_source_uq').on(t['organizationId']!, t['sourceId']!),
    check('ad_creatives_source_shape', sql`length(${t['sourceId']!}) BETWEEN 1 AND 100`),
    check('ad_creatives_platform_valid', sql`${t['platform']!} IS NULL OR ${t['platform']!} IN ('facebook', 'instagram')`),
    check('ad_creatives_names_status_valid', sql`${t['namesStatus']!} IS NULL OR ${t['namesStatus']!} IN ('ok', 'not_found', 'no_access', 'error')`),
    check('ad_creatives_mime_valid', sql`${t['thumbnailMime']!} IS NULL OR ${t['thumbnailMime']!} IN ('image/jpeg', 'image/png', 'image/webp')`),
    check('ad_creatives_thumbnail_attempts_valid', sql`${t['thumbnailAttempts']!} BETWEEN 0 AND 20`),
    check('ad_creatives_pending_url_shape', sql`${t['thumbnailPendingUrl']!} IS NULL OR length(${t['thumbnailPendingUrl']!}) BETWEEN 1 AND 2000`),
    index('ad_creatives_pending_thumb_idx').on(t['organizationId']!, t['nextThumbnailAttemptAt']!).where(sql`${t['thumbnailPendingUrl']!} IS NOT NULL AND ${t['thumbnailKey']!} IS NULL`),
  ],
);

/**
 * Etiquetas (M3.3, ADR-45). Las del SISTEMA (`lead`, `appointment`, `sale`) las crea el servicio al primer uso en cada empresa, no se borran ni se renombran
 * y solo las pone el sistema. Las personalizadas llegan en M3.4. `app_rw` no tiene DELETE (borrado lógico).
 */
export const tags = tenantTable(
  'tags',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6a44f2'),
    isSystem: boolean('is_system').notNull().default(false),
    systemKey: text('system_key'),
    createdAt: ts('created_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    check('tags_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('tags_color_shape', sql`${t['color']!} ~ '^#[0-9a-fA-F]{6}$'`),
    check('tags_system_key_valid', sql`${t['systemKey']!} IS NULL OR ${t['systemKey']!} IN ('lead', 'registration', 'appointment', 'sale', 'checkout')`),
    check('tags_system_consistent', sql`${t['isSystem']!} = (${t['systemKey']!} IS NOT NULL)`),
    uniqueIndex('tags_org_system_key_uq').on(t['organizationId']!, t['systemKey']!).where(sql`${t['systemKey']!} IS NOT NULL`),
    uniqueIndex('tags_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/** Etiqueta puesta a un contacto. `set_by`: quién la puso (`system` o `user`). */
export const contactTags = tenantTable(
  'contact_tags',
  {
    contactId: uuid('contact_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    setBy: text('set_by').notNull().default('user'),
    setAt: ts('set_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'contact_tags_pk', columns: [t['organizationId']!, t['contactId']!, t['tagId']!] }),
    foreignKey({ name: 'contact_tags_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'contact_tags_tag_fk', columns: [t['organizationId']!, t['tagId']!], foreignColumns: [tags.organizationId, tags.id] }),
    check('contact_tags_set_by_valid', sql`${t['setBy']!} IN ('system', 'user')`),
    index('contact_tags_contact_idx').on(t['organizationId']!, t['contactId']!),
  ],
);

/**
 * Salida de eventos a Meta (outbox, Build Spec §6.6). Se escribe en la misma transacción que el cambio que la origina. `event_id` es estable
 * (idempotencia en Meta y aquí). `payload` NO lleva el teléfono en claro: solo su huella SHA-256 (privacidad). El envío real llega en M6.
 */
export const metaEvents = tenantTable(
  'meta_events',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    eventId: text('event_id').notNull(),
    type: text('type').notNull(),
    contactId: uuid('contact_id').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    sendAfter: ts('send_after').notNull(),
    sentAt: ts('sent_at'),
    lastError: text('last_error'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    /**
     * A qué sucursal, conexión y departamento se atribuyó el evento al crearlo (2026-12-17). Los llena el motor desde la Fase 2; los eventos viejos quedan en null
     * y se mandan como antes (configuración de la empresa). Sirven para filtrar el panel por sucursal y para no recalcular el destino en cada reintento.
     */
    branchId: uuid('branch_id'),
    channelAccountId: uuid('channel_account_id'),
    queueId: uuid('queue_id'),
    /**
     * Lo que pasó en el último intento de envío (2026-12-23): a qué dataset salió, con qué código de «Eventos de prueba», cuántos eventos dijo Meta que recibió y su código de seguimiento (`fbtrace_id`,
     * lo que pide su soporte). Los eventos anteriores quedan en null: no se reconstruye.
     */
    sentDatasetId: text('sent_dataset_id'),
    sentTestCode: text('sent_test_code'),
    metaEventsReceived: integer('meta_events_received'),
    metaTraceId: text('meta_trace_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'meta_events_branch_fk', columns: [t['organizationId']!, t['branchId']!], foreignColumns: [metaBranches.organizationId, metaBranches.id] }),
    foreignKey({ name: 'meta_events_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'meta_events_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    foreignKey({ name: 'meta_events_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('meta_events_type_valid', sql`${t['type']!} IN ('Lead', 'CompleteRegistration', 'Schedule', 'Purchase', 'SaleCanceled', 'InitiateCheckout')`),
    check('meta_events_status_valid', sql`${t['status']!} IN ('pending', 'sent', 'skipped', 'blocked', 'failed', 'expired', 'cancelled', 'held')`),
    check('meta_events_attempts_valid', sql`${t['attempts']!} >= 0`),
    check('meta_events_event_id_shape', sql`length(${t['eventId']!}) BETWEEN 1 AND 200`),
    check('meta_events_sent_detail_len', sql`(${t['sentDatasetId']!} IS NULL OR length(${t['sentDatasetId']!}) <= 30) AND (${t['sentTestCode']!} IS NULL OR length(${t['sentTestCode']!}) <= 40) AND (${t['metaTraceId']!} IS NULL OR length(${t['metaTraceId']!}) <= 100)`),
    uniqueIndex('meta_events_org_event_id_uq').on(t['organizationId']!, t['eventId']!),
    index('meta_events_pending_idx').on(t['organizationId']!, t['sendAfter']!).where(sql`${t['status']!} = 'pending'`),
    index('meta_events_contact_idx').on(t['organizationId']!, t['contactId']!, t['type']!, t['createdAt']!),
  ],
);

/**
 * Lista de contactos (M3.4, ADR-46): una noción para «vistas» y «listas». `dynamic` guarda filtros (se recalcula sola) y `fixed` guarda contactos elegidos
 * (`contact_list_members`); ambas pueden guardar columnas y orden. Personal por defecto (`shared` la abre a toda la empresa). Borrado lógico.
 */
export const contactLists = tenantTable(
  'contact_lists',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    filters: jsonb('filters').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    columns: jsonb('columns').$type<string[]>(),
    sort: jsonb('sort').$type<{ key: string; order: 'asc' | 'desc' }>(),
    ownerId: uuid('owner_id').notNull().references(() => users.id),
    shared: boolean('shared').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    check('contact_lists_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('contact_lists_kind_valid', sql`${t['kind']!} IN ('dynamic', 'fixed')`),
    check('contact_lists_filters_object', sql`jsonb_typeof(${t['filters']!}) = 'object'`),
    check('contact_lists_columns_array', sql`${t['columns']!} IS NULL OR (jsonb_typeof(${t['columns']!}) = 'array' AND jsonb_array_length(${t['columns']!}) BETWEEN 1 AND 40)`),
    check('contact_lists_sort_object', sql`${t['sort']!} IS NULL OR jsonb_typeof(${t['sort']!}) = 'object'`),
    uniqueIndex('contact_lists_org_owner_name_uq').on(t['organizationId']!, t['ownerId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
    index('contact_lists_org_idx').on(t['organizationId']!, t['ownerId']!).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/** Contactos de una lista FIJA. Pivote sin valor propio: quitar un contacto borra la fila (el historial queda en la auditoría). */
export const contactListMembers = tenantTable(
  'contact_list_members',
  {
    listId: uuid('list_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    addedBy: uuid('added_by').references(() => users.id),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'contact_list_members_pk', columns: [t['organizationId']!, t['listId']!, t['contactId']!] }),
    foreignKey({ name: 'contact_list_members_list_fk', columns: [t['organizationId']!, t['listId']!], foreignColumns: [contactLists.organizationId, contactLists.id] }),
    foreignKey({ name: 'contact_list_members_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    index('contact_list_members_contact_idx').on(t['organizationId']!, t['contactId']!),
  ],
);

/**
 * Importación de contactos desde CSV (M3.5, ADR-47). El navegador lee el archivo y sube las filas por lotes a `contact_import_rows`; la vista previa y el
 * proceso real salen de esas filas. La misma huella de archivo no se importa dos veces en la empresa (salvo si se canceló). Sin DELETE.
 */
export const contactImports = tenantTable(
  'contact_imports',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    fileName: text('file_name').notNull(),
    fileHash: text('file_hash').notNull(),
    status: text('status').notNull().default('staging'),
    totalRows: integer('total_rows').notNull(),
    headers: jsonb('headers').$type<string[]>().notNull(),
    /** Destino de cada columna: `ignore`, `name`, `phone`, `email` o `cf:<variable>`. Misma longitud que `headers`. */
    mapping: jsonb('mapping').$type<string[]>().notNull(),
    options: jsonb('options').$type<Record<string, unknown>>().notNull(),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    legalBasisAt: ts('legal_basis_at'),
    createdCount: integer('created_count').notNull().default(0),
    updatedCount: integer('updated_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    rejectedCount: integer('rejected_count').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('contact_imports_status_valid', sql`${t['status']!} IN ('staging', 'ready', 'running', 'done', 'cancelled')`),
    check('contact_imports_rows_valid', sql`${t['totalRows']!} BETWEEN 1 AND 5000`),
    check('contact_imports_hash_hex', sql`${t['fileHash']!} ~ '^[0-9a-f]{64}$'`),
    check('contact_imports_name_shape', sql`length(btrim(${t['fileName']!})) BETWEEN 1 AND 200`),
    check('contact_imports_counts_valid', sql`${t['createdCount']!} >= 0 AND ${t['updatedCount']!} >= 0 AND ${t['skippedCount']!} >= 0 AND ${t['rejectedCount']!} >= 0`),
    check('contact_imports_arrays', sql`jsonb_typeof(${t['headers']!}) = 'array' AND jsonb_typeof(${t['mapping']!}) = 'array' AND jsonb_array_length(${t['headers']!}) = jsonb_array_length(${t['mapping']!})`),
    uniqueIndex('contact_imports_org_hash_uq').on(t['organizationId']!, t['fileHash']!).where(sql`${t['status']!} <> 'cancelled'`),
    index('contact_imports_org_created_idx').on(t['organizationId']!, t['createdAt']!),
  ],
);

/**
 * Fila preparada de una importación. `data` = celdas originales del CSV (para la vista previa, el proceso y el reporte); al terminar se borra en las filas
 * creadas o actualizadas (minimización de datos) y se conserva en las rechazadas y omitidas.
 */
export const contactImportRows = tenantTable(
  'contact_import_rows',
  {
    importId: uuid('import_id').notNull(),
    rowNo: integer('row_no').notNull(),
    data: jsonb('data').$type<string[]>(),
    status: text('status').notNull().default('pending'),
    reason: text('reason'),
    contactId: uuid('contact_id'),
  },
  (t) => [
    primaryKey({ name: 'contact_import_rows_pk', columns: [t['organizationId']!, t['importId']!, t['rowNo']!] }),
    foreignKey({ name: 'contact_import_rows_import_fk', columns: [t['organizationId']!, t['importId']!], foreignColumns: [contactImports.organizationId, contactImports.id] }),
    foreignKey({ name: 'contact_import_rows_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('contact_import_rows_status_valid', sql`${t['status']!} IN ('pending', 'created', 'updated', 'skipped', 'rejected')`),
    check('contact_import_rows_no_valid', sql`${t['rowNo']!} >= 1`),
    check('contact_import_rows_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 300`),
    index('contact_import_rows_status_idx').on(t['organizationId']!, t['importId']!, t['status']!, t['rowNo']!),
  ],
);

/**
 * Empresa (cuenta) del CRM (M3.6, ADR-48). Dato compartido por toda la organización; sin responsable. Nombre único sin distinguir mayúsculas entre las
 * vigentes. Borrado LÓGICO (libera el nombre): `app_rw` no tiene DELETE.
 */
export const companies = tenantTable(
  'companies',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    website: text('website'),
    phone: text('phone'),
    email: text('email'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    check('companies_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 120`),
    check('companies_website_len', sql`${t['website']!} IS NULL OR length(${t['website']!}) BETWEEN 1 AND 200`),
    check('companies_phone_e164', sql`${t['phone']!} IS NULL OR ${t['phone']!} ~ '^\\+[1-9][0-9]{7,14}$'`),
    check('companies_email_len', sql`${t['email']!} IS NULL OR length(${t['email']!}) BETWEEN 3 AND 254`),
    uniqueIndex('companies_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/** Pertenencia de un contacto a una empresa (N:N). Pivote sin valor propio: desvincular borra la fila (el historial queda en `audit_logs`). */
export const contactCompanies = tenantTable(
  'contact_companies',
  {
    contactId: uuid('contact_id').notNull(),
    companyId: uuid('company_id').notNull(),
    addedBy: uuid('added_by').references(() => users.id),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'contact_companies_pk', columns: [t['organizationId']!, t['contactId']!, t['companyId']!] }),
    foreignKey({ name: 'contact_companies_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'contact_companies_company_fk', columns: [t['organizationId']!, t['companyId']!], foreignColumns: [companies.organizationId, companies.id] }),
    index('contact_companies_company_idx').on(t['organizationId']!, t['companyId']!),
  ],
);

/**
 * Nota interna (M3.6, ADR-48) sobre un contacto O una empresa (exactamente una). Solo del equipo: jamás sale al cliente. Borrado LÓGICO; editar sobrescribe el
 * texto y marca `edited_at` (la auditoría no guarda el texto).
 */
export const notes = tenantTable(
  'notes',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    body: text('body').notNull(),
    authorId: uuid('author_id').notNull().references(() => users.id),
    editedAt: ts('edited_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    foreignKey({ name: 'notes_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'notes_company_fk', columns: [t['organizationId']!, t['companyId']!], foreignColumns: [companies.organizationId, companies.id] }),
    check('notes_target_one', sql`(${t['contactId']!} IS NULL) <> (${t['companyId']!} IS NULL)`),
    check('notes_body_len', sql`length(btrim(${t['body']!})) BETWEEN 1 AND 5000`),
    index('notes_contact_idx').on(t['organizationId']!, t['contactId']!, t['createdAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL AND ${t['contactId']!} IS NOT NULL`),
    index('notes_company_idx').on(t['organizationId']!, t['companyId']!, t['createdAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL AND ${t['companyId']!} IS NOT NULL`),
  ],
);

/**
 * Tarea (M3.6, ADR-48): pendiente de una persona, con vencimiento opcional y vinculada a lo sumo a un contacto o a una empresa. `done` ⇔ `completed_at`.
 * Borrado LÓGICO. Sin recordatorios ni repetición (llegan con la Agenda y las automatizaciones).
 */
/**
 * Serie de una tarea que se repite (F2, ADR-58). TABLA DE NEGOCIO (tenant): RLS FORZADA; SIN DELETE (la serie termina con `ended_at` y un motivo: `completed` = llegó a su fin, `stopped` = alguien la
 * detuvo, `deleted` = se borró la tarea abierta). Solo guarda la REGLA y un contador; lo demás (título, responsable, contacto…) se copia de la ocurrencia que se completa. Una sola tarea abierta por serie.
 * `weekdays`: 0 = domingo … 6 = sábado (semanal); `day_of_month`: 1–31 (mensual; si el mes no lo tiene, el último día). `ends_on` es una fecha de la zona horaria de la empresa.
 */
export const taskRecurrences = tenantTable(
  'task_recurrences',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    freq: text('freq').notNull(),
    intervalN: smallint('interval_n').notNull().default(1),
    weekdays: integer('weekdays').array(),
    dayOfMonth: smallint('day_of_month'),
    endsKind: text('ends_kind').notNull().default('never'),
    endsOn: date('ends_on', { mode: 'string' }),
    endsAfter: smallint('ends_after'),
    /** Cuántas ocurrencias se han creado (la primera cuenta). */
    occurrencesCreated: integer('occurrences_created').notNull().default(1),
    endedAt: ts('ended_at'),
    endedReason: text('ended_reason'),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('task_recurrences_freq_valid', sql`${t['freq']!} IN ('daily', 'weekly', 'monthly')`),
    check('task_recurrences_interval_valid', sql`${t['intervalN']!} BETWEEN 1 AND 30`),
    check('task_recurrences_weekdays_valid', sql`(${t['freq']!} = 'weekly') = (${t['weekdays']!} IS NOT NULL) AND (${t['weekdays']!} IS NULL OR (cardinality(${t['weekdays']!}) BETWEEN 1 AND 7 AND ${t['weekdays']!} <@ ARRAY[0,1,2,3,4,5,6]))`),
    check('task_recurrences_month_day_valid', sql`(${t['freq']!} = 'monthly') = (${t['dayOfMonth']!} IS NOT NULL) AND (${t['dayOfMonth']!} IS NULL OR ${t['dayOfMonth']!} BETWEEN 1 AND 31)`),
    check('task_recurrences_ends_valid', sql`(${t['endsKind']!} = 'never' AND ${t['endsOn']!} IS NULL AND ${t['endsAfter']!} IS NULL) OR (${t['endsKind']!} = 'on' AND ${t['endsOn']!} IS NOT NULL AND ${t['endsAfter']!} IS NULL) OR (${t['endsKind']!} = 'after' AND ${t['endsAfter']!} BETWEEN 2 AND 365 AND ${t['endsOn']!} IS NULL)`),
    check('task_recurrences_ended_valid', sql`(${t['endedAt']!} IS NULL) = (${t['endedReason']!} IS NULL) AND (${t['endedReason']!} IS NULL OR ${t['endedReason']!} IN ('completed', 'stopped', 'deleted'))`),
  ],
);

export const tasks = tenantTable(
  'tasks',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    title: text('title').notNull(),
    description: text('description'),
    dueAt: ts('due_at'),
    status: text('status').notNull().default('open'),
    completedAt: ts('completed_at'),
    completedBy: uuid('completed_by').references(() => users.id),
    assigneeId: uuid('assignee_id').notNull().references(() => users.id),
    contactId: uuid('contact_id'),
    companyId: uuid('company_id'),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    // Repetición y avisos (F2, ADR-58): la serie a la que pertenece y su número, el aviso anticipado y CUÁNDO toca avisar (null = nada pendiente; se arma al crear o editar si ese momento está en el futuro)
    recurrenceId: uuid('recurrence_id'),
    occurrenceNo: integer('occurrence_no'),
    remindBeforeMinutes: smallint('remind_before_minutes'),
    noticeAt: ts('notice_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    foreignKey({ name: 'tasks_recurrence_fk', columns: [t['organizationId']!, t['recurrenceId']!], foreignColumns: [taskRecurrences.organizationId, taskRecurrences.id] }),
    check('tasks_recurrence_consistent', sql`(${t['recurrenceId']!} IS NULL) = (${t['occurrenceNo']!} IS NULL)`),
    check('tasks_remind_valid', sql`${t['remindBeforeMinutes']!} IS NULL OR ${t['remindBeforeMinutes']!} IN (15, 60, 1440)`),
    // Una ocurrencia por número y UNA sola abierta por serie: el respaldo de la BD contra completar dos veces a la vez
    uniqueIndex('tasks_recurrence_occurrence_uq').on(t['organizationId']!, t['recurrenceId']!, t['occurrenceNo']!).where(sql`${t['recurrenceId']!} IS NOT NULL`),
    uniqueIndex('tasks_recurrence_open_uq').on(t['organizationId']!, t['recurrenceId']!).where(sql`${t['recurrenceId']!} IS NOT NULL AND ${t['status']!} = 'open' AND ${t['deletedAt']!} IS NULL`),
    // Lo que la tarea de avisos recorre
    index('tasks_notice_idx').on(t['organizationId']!, t['noticeAt']!).where(sql`${t['noticeAt']!} IS NOT NULL AND ${t['status']!} = 'open' AND ${t['deletedAt']!} IS NULL`),
    foreignKey({ name: 'tasks_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'tasks_company_fk', columns: [t['organizationId']!, t['companyId']!], foreignColumns: [companies.organizationId, companies.id] }),
    check('tasks_title_len', sql`length(btrim(${t['title']!})) BETWEEN 1 AND 200`),
    check('tasks_description_len', sql`${t['description']!} IS NULL OR length(${t['description']!}) <= 2000`),
    check('tasks_status_valid', sql`${t['status']!} IN ('open', 'done')`),
    check('tasks_completion_consistent', sql`(${t['status']!} = 'done') = (${t['completedAt']!} IS NOT NULL)`),
    check('tasks_one_target', sql`${t['contactId']!} IS NULL OR ${t['companyId']!} IS NULL`),
    index('tasks_assignee_idx').on(t['organizationId']!, t['assigneeId']!, t['status']!, t['dueAt']!).where(sql`${t['deletedAt']!} IS NULL`),
    index('tasks_contact_idx').on(t['organizationId']!, t['contactId']!).where(sql`${t['deletedAt']!} IS NULL AND ${t['contactId']!} IS NOT NULL`),
    index('tasks_company_idx').on(t['organizationId']!, t['companyId']!).where(sql`${t['deletedAt']!} IS NULL AND ${t['companyId']!} IS NOT NULL`),
  ],
);

/**
 * Historial de toques de un contacto (M6.6, ADR-55 fase A): cada clic de anuncio, envío de formulario y primer mensaje que lo trajo, en orden. SOLO inserción (`app_rw` sin UPDATE ni
 * DELETE: el pasado no se reescribe). `contacts.first_touch_*`/`last_touch_*` siguen siendo el resumen. El nombre de un anuncio puede repetirse o cambiar; **`ad_id` no**: es la clave del
 * «Anuncio ganador». `origin_ref` identifica el origen (el `ctwa_clid`, el id del envío del formulario o el del mensaje) y hace idempotente la inserción. Retención provisional: 24 meses.
 */
export const contactTouchEvents = tenantTable(
  'contact_touch_events',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    contactId: uuid('contact_id').notNull(),
    occurredAt: ts('occurred_at').notNull(),
    /** `ad_click` (clic a un anuncio), `form_submit` (formulario) o `message_in` (primer mensaje) o `page_visit` (llegada a la página del formulario desde un anuncio o enlace con utm, ADR-107). */
    kind: text('kind').notNull(),
    /** `meta_ctwa`, `form`, `whatsapp`… (mismo formato que `contacts.source`). */
    source: text('source').notNull(),
    campaign: text('campaign'),
    adset: text('adset'),
    ad: text('ad'),
    adId: text('ad_id'),
    ctwaClid: text('ctwa_clid'),
    /** Titular, miniatura y página de origen del anuncio, solo si Meta los entregó con el clic. */
    headline: text('headline'),
    thumbnailUrl: text('thumbnail_url'),
    sourceUrl: text('source_url'),
    utm: jsonb('utm').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    originRef: text('origin_ref'),
    /** Conexión por la que llegó el toque (2026-12-17), si se sabe. */
    channelAccountId: uuid('channel_account_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'contact_touch_events_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'contact_touch_events_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('contact_touch_events_kind_valid', sql`${t['kind']!} IN ('ad_click', 'form_submit', 'message_in', 'page_visit')`),
    check('contact_touch_events_source_shape', sql`${t['source']!} ~ '^[a-z][a-z0-9_]{1,31}$'`),
    check('contact_touch_events_texts_len', sql`length(coalesce(${t['campaign']!}, '')) <= 200 AND length(coalesce(${t['adset']!}, '')) <= 200 AND length(coalesce(${t['ad']!}, '')) <= 200 AND length(coalesce(${t['adId']!}, '')) <= 100 AND length(coalesce(${t['ctwaClid']!}, '')) <= 500 AND length(coalesce(${t['headline']!}, '')) <= 300 AND length(coalesce(${t['originRef']!}, '')) <= 200`),
    check('contact_touch_events_urls_https', sql`(${t['thumbnailUrl']!} IS NULL OR (${t['thumbnailUrl']!} ~ '^https://[^\\s]+$' AND length(${t['thumbnailUrl']!}) <= 1000)) AND (${t['sourceUrl']!} IS NULL OR (${t['sourceUrl']!} ~ '^https://[^\\s]+$' AND length(${t['sourceUrl']!}) <= 1000))`),
    check('contact_touch_events_utm_shape', sql`jsonb_typeof(${t['utm']!}) = 'object' AND length(${t['utm']!}::text) <= 2000`),
    uniqueIndex('contact_touch_events_origin_uq').on(t['organizationId']!, t['contactId']!, t['kind']!, t['originRef']!).where(sql`${t['originRef']!} IS NOT NULL`),
    index('contact_touch_events_contact_idx').on(t['organizationId']!, t['contactId']!, t['occurredAt']!, t['id']!),
  ],
);
