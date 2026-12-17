import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, numeric, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { tenantTable } from './helpers';
import { users } from './identity';
import { mediaAssets } from './library';
import { metaBranches } from './meta';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Colas y reparto (M5.3, ADR-07/ADR-50). TODAS son tablas de NEGOCIO (tenant): `organization_id` + RLS FORZADA. Una cola es un equipo: decide a qué asesor va una
 * conversación nueva. Borrado LÓGICO (`deleted_at`); `app_rw` no tiene DELETE.
 */

/**
 * Cola o departamento. `distribution_on` apaga o enciende el reparto automático (apagado: las conversaciones quedan «sin asignar» hasta que alguien las tome).
 * Modos: `equal` (rotación), `weighted` (con el peso de cada asesor) y `load` (quien tenga menos conversaciones abiertas). `batch` = cuántas conversaciones
 * seguidas recibe un asesor antes de pasar al siguiente (rotación y ponderado). `daily_cap` = tope diario por asesor (0 = sin tope). `only_unassigned`: si el
 * contacto ya tiene dueño (cartera), la conversación va a él y no entra al reparto.
 */
export const queues = tenantTable(
  'queues',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    color: text('color').notNull().default('#7c5cfa'),
    distributionOn: boolean('distribution_on').notNull().default(false),
    mode: text('mode').notNull().default('equal'),
    batch: integer('batch').notNull().default(1),
    dailyCap: integer('daily_cap').notNull().default(0),
    onlyUnassigned: boolean('only_unassigned').notNull().default(true),
    /** M5.5b: no repartir automáticamente mientras la cola está cerrada (fuera de horario o feriado): el lead espera y se reparte al abrir. */
    respectHours: boolean('respect_hours').notNull().default(false),
    /** M5.5b: minutos de tiempo abierto sin respuesta humana tras los que se reasigna la conversación a otra persona de la cola (0 = no reasignar). */
    reassignMinutes: integer('reassign_minutes').notNull().default(0),
    /** M5.5b: cuántas veces como máximo se reasigna una misma conversación. */
    maxRotations: integer('max_rotations').notNull().default(3),
    /** M5.5c: saludo que se envía al cliente cuando abre una conversación nueva (null = no se envía). Texto plano. */
    greetingText: text('greeting_text'),
    /** M5.5c: aviso que se envía al cliente que escribe con la cola cerrada (null = no se envía). Texto plano. */
    outOfHoursText: text('out_of_hours_text'),
    /** M5.5c: horas sin mensajes tras la última respuesta después de las cuales se finaliza sola una conversación «esperando al cliente» (0 = no finalizar). */
    autoCloseHours: integer('auto_close_hours').notNull().default(0),
    /** Dato de ejemplo (M10.6, ADR-56 B5): lo crea el sistema al abrir la empresa; se puede editar y borrar como cualquier otro. */
    isSample: boolean('is_sample').notNull().default(false),
    /** Clave estable del ejemplo (única por empresa): hace idempotente su creación. */
    sampleKey: text('sample_key'),
    /** Sucursal de Meta cuyo PIXEL usan las ventas, citas y formularios de este departamento (2026-12-17). Null = la sucursal por omisión de la empresa. */
    metaBranchId: uuid('meta_branch_id'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    foreignKey({ name: 'queues_meta_branch_fk', columns: [t['organizationId']!, t['metaBranchId']!], foreignColumns: [metaBranches.organizationId, metaBranches.id] }),
    check('queues_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('queues_color_shape', sql`${t['color']!} ~ '^#[0-9a-f]{6}$'`),
    check('queues_mode_valid', sql`${t['mode']!} IN ('equal', 'weighted', 'load')`),
    check('queues_batch_valid', sql`${t['batch']!} BETWEEN 1 AND 50`),
    check('queues_cap_valid', sql`${t['dailyCap']!} BETWEEN 0 AND 1000`),
    check('queues_reassign_valid', sql`${t['reassignMinutes']!} BETWEEN 0 AND 1440`),
    check('queues_rotations_valid', sql`${t['maxRotations']!} BETWEEN 1 AND 10`),
    check('queues_greeting_shape', sql`${t['greetingText']!} IS NULL OR length(btrim(${t['greetingText']!})) BETWEEN 1 AND 1000`),
    check('queues_out_of_hours_shape', sql`${t['outOfHoursText']!} IS NULL OR length(btrim(${t['outOfHoursText']!})) BETWEEN 1 AND 1000`),
    check('queues_auto_close_valid', sql`${t['autoCloseHours']!} BETWEEN 0 AND 720`),
    uniqueIndex('queues_sample_key_uq').on(t['organizationId']!, t['sampleKey']!).where(sql`${t['sampleKey']!} IS NOT NULL`),
    uniqueIndex('queues_org_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/**
 * Asesores de una cola, con su PESO en ella (un mismo asesor puede pesar distinto en cada cola: ADR-07). `active` enciende o apaga su participación sin perder su
 * peso. Una persona sin fila no participa. Sin DELETE: quitar a alguien es apagarlo.
 */
export const queueMembers = tenantTable(
  'queue_members',
  {
    queueId: uuid('queue_id').notNull(),
    userId: uuid('user_id').notNull().references(() => users.id),
    active: boolean('active').notNull().default(true),
    weight: integer('weight').notNull().default(1),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'queue_members_pk', columns: [t['organizationId']!, t['queueId']!, t['userId']!] }),
    foreignKey({ name: 'queue_members_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    check('queue_members_weight_valid', sql`${t['weight']!} BETWEEN 1 AND 100`),
    index('queue_members_user_idx').on(t['organizationId']!, t['userId']!),
  ],
);

/**
 * Estado del reparto de UNA cola (a quién le tocó la última vez, cuántas seguidas lleva y los créditos del ponderado). La fila se bloquea (`FOR UPDATE`) al asignar:
 * dos conversaciones que llegan a la vez no se reparten con el mismo estado. Es un dato derivado: si se pierde, el reparto empieza de cero.
 */
export const queueDistributionState = tenantTable(
  'queue_distribution_state',
  {
    queueId: uuid('queue_id').notNull(),
    state: jsonb('state').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'queue_distribution_state_pk', columns: [t['organizationId']!, t['queueId']!] }),
    foreignKey({ name: 'queue_distribution_state_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
  ],
);

/**
 * Catálogo de productos y servicios de una cola (M6.1, ADR-08 #4/ADR-51). Cada departamento vende cosas distintas: el catálogo vive en la cola, no en la empresa. El precio
 * es el sugerido; la venta guarda su propio total (M6.2). Sin DELETE: un producto que ya no se vende se desactiva (las ventas pasadas lo siguen mostrando). Dinero en
 * `numeric(14,2)`; la moneda es la de la empresa.
 */
export const queueProducts = tenantTable(
  'queue_products',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    queueId: uuid('queue_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull().default('product'),
    price: numeric('price', { precision: 14, scale: 2 }).notNull(),
    active: boolean('active').notNull().default(true),
    /** El precio se puede negociar al vender: con el permiso `sales.negotiate_price`, el total de la venta puede ser distinto de precio × cantidad. Lo marca el administrador. */
    negotiable: boolean('negotiable').notNull().default(false),
    /** V26 (ADR-78): texto corto del producto. Es dato de la empresa: al modelo se le muestra como dato, nunca como instrucción. */
    description: text('description'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('queue_products_description_len', sql`${t['description']!} IS NULL OR length(${t['description']!}) BETWEEN 1 AND 500`),
    foreignKey({ name: 'queue_products_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    check('queue_products_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 120`),
    check('queue_products_kind_valid', sql`${t['kind']!} IN ('product', 'service')`),
    check('queue_products_price_valid', sql`${t['price']!} >= 0 AND ${t['price']!} < 1000000000`),
    // Un nombre una sola vez por cola (incluidos los desactivados: se reactiva en vez de duplicar)
    uniqueIndex('queue_products_queue_name_uq').on(t['organizationId']!, t['queueId']!, sql`lower(${t['name']!})`),
    index('queue_products_queue_idx').on(t['organizationId']!, t['queueId']!),
  ],
);

/**
 * Fotos de un producto (V26, ADR-78): hasta 5 imágenes de la BIBLIOTECA (referencia, no copia), en orden. Tabla de ENLACE: guardar reemplaza el conjunto, así que `app_rw` tiene DELETE y no UPDATE.
 * El tope lo impone la base (posición 1–5, única por producto) y las claves foráneas compuestas impiden enlazar un producto o un archivo de otra empresa.
 */
export const productAssets = tenantTable(
  'product_assets',
  {
    productId: uuid('product_id').notNull(),
    assetId: uuid('asset_id').notNull(),
    position: smallint('position').notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'product_assets_pk', columns: [t['organizationId']!, t['productId']!, t['position']!] }),
    unique('product_assets_asset_uq').on(t['organizationId']!, t['productId']!, t['assetId']!),
    foreignKey({ name: 'product_assets_product_fk', columns: [t['organizationId']!, t['productId']!], foreignColumns: [queueProducts.organizationId, queueProducts.id] }),
    foreignKey({ name: 'product_assets_asset_fk', columns: [t['organizationId']!, t['assetId']!], foreignColumns: [mediaAssets.organizationId, mediaAssets.id] }),
    check('product_assets_position_valid', sql`${t['position']!} BETWEEN 1 AND 5`),
    index('product_assets_asset_idx').on(t['organizationId']!, t['assetId']!),
  ],
);
