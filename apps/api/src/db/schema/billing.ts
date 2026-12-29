import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, numeric, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { platformTable, tenantTable } from './helpers';
import { plans, users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Paquetes de créditos IA que se venden en línea (ADR-103). TABLA DE PLATAFORMA: solo `app_platform` la lee y la escribe; la API de cliente expone solo el precio de lista de los activos.
 * Sin DELETE: un paquete se desactiva. Lo ya vendido no cambia al editarlo, porque cada orden guarda su propia copia (`billing_orders`).
 */
export const creditPacks = platformTable(
  'credit_packs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    credits: integer('credits').notNull(),
    priceAmount: numeric('price_amount', { precision: 14, scale: 2 }).notNull(),
    currency: text('currency').notNull().default('USD'),
    active: boolean('active').notNull().default(true),
    sort: integer('sort').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('credit_packs_name_len', sql`length(btrim(${t.name})) BETWEEN 1 AND 80`),
    check('credit_packs_credits_valid', sql`${t.credits} BETWEEN 1 AND 10000000`),
    check('credit_packs_price_valid', sql`${t.priceAmount} > 0 AND ${t.priceAmount} <= 1000000`),
    check('credit_packs_currency_valid', sql`${t.currency} ~ '^[A-Z]{3}$'`),
  ],
);

/**
 * El producto de suscripción que la pasarela necesita para cobrar un plan (ADR-103; Kunfu Pay cobra suscripciones sobre un producto suyo). TABLA DE PLATAFORMA: solo `app_platform`. Uno por
 * pasarela, plan y precio (`price_key` = huella del nombre, el importe, la moneda y el periodo): cambiar el precio del plan crea otro producto; lo ya vendido sigue en el suyo. Sin DELETE.
 */
export const paymentProducts = platformTable(
  'payment_products',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    provider: text('provider').notNull(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id),
    priceKey: text('price_key').notNull(),
    providerProductId: text('provider_product_id').notNull(),
    providerPlanId: text('provider_plan_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_products_uq').on(t.provider, t.planId, t.priceKey),
    check('payment_products_provider_valid', sql`${t.provider} IN ('kunfupay', 'fake')`),
    check('payment_products_text_len', sql`length(${t.priceKey}) BETWEEN 8 AND 64 AND length(${t.providerProductId}) BETWEEN 1 AND 200 AND (${t.providerPlanId} IS NULL OR length(${t.providerPlanId}) BETWEEN 1 AND 200)`),
  ],
);

/**
 * Una compra en línea de una empresa (ADR-103): un plan o un paquete de créditos. TABLA DE NEGOCIO (RLS forzada), sin DELETE. Guarda una COPIA del nombre, el precio y los créditos al crearla
 * (cambiar el catálogo no reescribe lo vendido). `pending` → `paid` | `failed` | `expired`; solo el aviso firmado de la pasarela la marca pagada. La llave de idempotencia es la del cliente.
 */
export const billingOrders = tenantTable(
  'billing_orders',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    kind: text('kind').notNull(),
    planId: uuid('plan_id').references(() => plans.id),
    creditPackId: uuid('credit_pack_id').references(() => creditPacks.id),
    itemName: text('item_name').notNull(),
    credits: integer('credits'),
    billingPeriod: text('billing_period'),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    /** Al subir de plan, lo que se descontó del primer cobro por los días sin usar del plan anterior (ADR-103). `amount` es lo que se paga hoy; el precio normal del plan es la suma de los dos. */
    discount: numeric('discount', { precision: 14, scale: 2 }).notNull().default('0'),
    currency: text('currency').notNull(),
    status: text('status').notNull().default('pending'),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    checkoutUrl: text('checkout_url'),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    paidAt: ts('paid_at'),
    /** Detener en la pasarela el cobro automático de la suscripción que abrió esta orden: cuándo se pidió, cuándo toca intentarlo, cuántos fallos lleva y cuándo lo confirmó la pasarela. */
    cancelRequestedAt: ts('cancel_requested_at'),
    cancelNextAt: ts('cancel_next_at'),
    cancelAttempts: integer('cancel_attempts').notNull().default(0),
    cancelledAt: ts('cancelled_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('billing_orders_org_key_uq').on(t['organizationId']!, t['idempotencyKey']!),
    uniqueIndex('billing_orders_provider_ref_uq').on(t['organizationId']!, t['provider']!, t['providerRef']!).where(sql`${t['providerRef']!} IS NOT NULL`),
    index('billing_orders_recent_idx').on(t['organizationId']!, t['createdAt']!, t['id']!),
    index('billing_orders_cancel_due_idx').on(t['organizationId']!, t['cancelNextAt']!).where(sql`${t['cancelRequestedAt']!} IS NOT NULL AND ${t['cancelledAt']!} IS NULL`),
    check('billing_orders_discount_valid', sql`${t['discount']!} >= 0 AND ${t['discount']!} <= 1000000 AND (${t['discount']!} = 0 OR ${t['kind']!} = 'plan')`),
    check('billing_orders_cancel_consistent', sql`${t['cancelAttempts']!} >= 0 AND (${t['cancelRequestedAt']!} IS NOT NULL OR (${t['cancelNextAt']!} IS NULL AND ${t['cancelledAt']!} IS NULL))`),
    check('billing_orders_kind_valid', sql`${t['kind']!} IN ('plan', 'credits')`),
    check(
      'billing_orders_shape',
      sql`(${t['kind']!} = 'plan' AND ${t['planId']!} IS NOT NULL AND ${t['creditPackId']!} IS NULL AND ${t['credits']!} IS NULL AND ${t['billingPeriod']!} IN ('monthly', 'yearly')) OR (${t['kind']!} = 'credits' AND ${t['creditPackId']!} IS NOT NULL AND ${t['planId']!} IS NULL AND ${t['credits']!} > 0 AND ${t['billingPeriod']!} IS NULL)`,
    ),
    check('billing_orders_status_valid', sql`${t['status']!} IN ('pending', 'paid', 'failed', 'expired')`),
    check('billing_orders_paid_consistent', sql`(${t['status']!} = 'paid') = (${t['paidAt']!} IS NOT NULL)`),
    check('billing_orders_amount_valid', sql`${t['amount']!} > 0 AND ${t['amount']!} <= 1000000`),
    check('billing_orders_currency_valid', sql`${t['currency']!} ~ '^[A-Z]{3}$'`),
    check('billing_orders_provider_valid', sql`${t['provider']!} IN ('kunfupay', 'fake')`),
    check(
      'billing_orders_text_len',
      sql`length(btrim(${t['itemName']!})) BETWEEN 1 AND 80 AND length(${t['idempotencyKey']!}) BETWEEN 8 AND 100 AND (${t['providerRef']!} IS NULL OR length(${t['providerRef']!}) <= 200) AND (${t['checkoutUrl']!} IS NULL OR length(${t['checkoutUrl']!}) <= 2000) AND (${t['failureReason']!} IS NULL OR length(${t['failureReason']!}) <= 200)`,
    ),
  ],
);

/**
 * La suscripción de la empresa a un plan pagado en línea (ADR-103). TABLA DE NEGOCIO (RLS forzada), una por empresa, sin DELETE. `plan_applied_at` dice si el plan ya quedó asignado a la empresa
 * (eso vive en identidad y se hace después de confirmar el pago; si falla, el siguiente aviso o la siguiente consulta lo reintenta). Renovar y cancelar llegan en la siguiente entrega.
 */
export const subscriptions = tenantTable(
  'subscriptions',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id),
    status: text('status').notNull(),
    currentPeriodEnd: ts('current_period_end').notNull(),
    provider: text('provider').notNull(),
    providerSubscriptionId: text('provider_subscription_id'),
    lastOrderId: uuid('last_order_id').notNull(),
    /** El plan que la empresa eligió para cuando termine lo pagado (bajar de plan, ADR-103). Nulo = ninguno. */
    nextPlanId: uuid('next_plan_id').references(() => plans.id),
    planAppliedAt: ts('plan_applied_at'),
    /** Cuándo empezó el cobro pendiente actual (ADR-103): nulo mientras la suscripción está al día. La gracia de 3 días se cuenta desde aquí. */
    pastDueAt: ts('past_due_at'),
    /** Cuándo salió el correo del cobro fallido (día 0) y el recordatorio (día 2) de este cobro pendiente. Se vacían al volver a estar al día. */
    failedNoticeAt: ts('failed_notice_at'),
    reminderAt: ts('reminder_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('subscriptions_org_uq').on(t['organizationId']!),
    foreignKey({ name: 'subscriptions_last_order_fk', columns: [t['organizationId']!, t['lastOrderId']!], foreignColumns: [billingOrders.organizationId, billingOrders.id] }),
    check('subscriptions_status_valid', sql`${t['status']!} IN ('active', 'past_due', 'cancelled', 'expired')`),
    check('subscriptions_provider_valid', sql`${t['provider']!} IN ('kunfupay', 'fake')`),
    check('subscriptions_notices_need_past_due', sql`(${t['failedNoticeAt']!} IS NULL AND ${t['reminderAt']!} IS NULL) OR ${t['pastDueAt']!} IS NOT NULL`),
    check('subscriptions_ref_len', sql`${t['providerSubscriptionId']!} IS NULL OR length(${t['providerSubscriptionId']!}) <= 200`),
  ],
);

/**
 * Cada aviso de la pasarela que se aplicó a la empresa (ADR-103): la defensa contra los avisos repetidos. TABLA DE NEGOCIO (RLS forzada), SOLO INSERCIÓN. No guarda el cuerpo del aviso.
 */
export const paymentEvents = tenantTable(
  'payment_events',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    type: text('type').notNull(),
    orderId: uuid('order_id'),
    outcome: text('outcome').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_events_org_event_uq').on(t['organizationId']!, t['provider']!, t['eventId']!),
    foreignKey({ name: 'payment_events_order_fk', columns: [t['organizationId']!, t['orderId']!], foreignColumns: [billingOrders.organizationId, billingOrders.id] }),
    check('payment_events_provider_valid', sql`${t['provider']!} IN ('kunfupay', 'fake')`),
    check('payment_events_outcome_valid', sql`${t['outcome']!} IN ('applied', 'ignored', 'mismatch')`),
    check('payment_events_text_len', sql`length(${t['eventId']!}) BETWEEN 1 AND 200 AND length(${t['type']!}) BETWEEN 1 AND 60`),
  ],
);
