import { sql } from 'drizzle-orm';
import { check, index, integer, numeric, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { users } from './identity';
import { platformTable, tenantTable } from './helpers';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Monedero de créditos IA de la empresa (M8.1, ADR-19/ADR-53): uno por empresa. `balance_cache` es el saldo DERIVADO del libro (`ai_ledger`): solo lo cambia el servicio de créditos, dentro de la
 * misma transacción que el movimiento y con la fila bloqueada; nunca es un campo editable y jamás baja de cero. Sin DELETE.
 */
export const aiWallets = tenantTable(
  'ai_wallets',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    balanceCache: integer('balance_cache').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('ai_wallets_org_uq').on(t['organizationId']!), check('ai_wallets_balance_valid', sql`${t['balanceCache']!} >= 0`)],
);

/**
 * Libro de movimientos de créditos (solo inserción: sin UPDATE ni DELETE). `credits` lleva signo: positivo para `welcome` y `grant`, negativo para `use` y `test`. `balance_after` es el saldo
 * tras el movimiento (lo que permite verificar el libro). `cost_usd` y `margin_pct` son SOLO del servidor: ninguna respuesta de cliente ni de agencia los devuelve (ADR-19).
 */
export const aiLedger = tenantTable(
  'ai_ledger',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    kind: text('kind').notNull(),
    credits: integer('credits').notNull(),
    balanceAfter: integer('balance_after').notNull(),
    /** Qué lo originó (agente, prueba, nota del regalo…). Texto corto para la persona. */
    ref: text('ref'),
    /** Costo real en USD con 6 decimales (solo servidor). */
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }),
    /** Margen aplicado en ese momento (solo servidor). */
    marginPct: numeric('margin_pct', { precision: 7, scale: 2 }),
    /** Llave de idempotencia de los regalos (un reintento no los duplica); nula en los consumos. */
    idempotencyKey: text('idempotency_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('ai_ledger_kind_valid', sql`${t['kind']!} IN ('welcome', 'grant', 'purchase', 'use', 'test', 'suggest', 'follow_up', 'variants', 'summary')`),
    check('ai_ledger_sign_by_kind', sql`(${t['kind']!} IN ('welcome', 'grant', 'purchase') AND ${t['credits']!} > 0) OR (${t['kind']!} IN ('use', 'test', 'suggest', 'follow_up', 'variants', 'summary') AND ${t['credits']!} < 0)`),
    check('ai_ledger_balance_valid', sql`${t['balanceAfter']!} >= 0`),
    check('ai_ledger_ref_len', sql`${t['ref']!} IS NULL OR length(${t['ref']!}) <= 200`),
    check('ai_ledger_key_shape', sql`${t['idempotencyKey']!} IS NULL OR length(${t['idempotencyKey']!}) BETWEEN 8 AND 100`),
    uniqueIndex('ai_ledger_org_key_uq').on(t['organizationId']!, t['idempotencyKey']!).where(sql`${t['idempotencyKey']!} IS NOT NULL`),
    index('ai_ledger_recent_idx').on(t['organizationId']!, t['createdAt']!, t['id']!),
  ],
);

/**
 * Reserva de créditos antes de llamar al modelo (M8.1): se aparta el peor caso para que dos llamadas a la vez no gasten lo mismo. `active` → `settled` (se cobró lo usado y se liberó el resto),
 * `released` (no se usó) o `expired` (la tarea la liberó porque quedó colgada). El saldo disponible es `balance_cache` menos lo que suman las reservas activas. Sin DELETE.
 */
export const aiHolds = tenantTable(
  'ai_holds',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    credits: integer('credits').notNull(),
    kind: text('kind').notNull(),
    ref: text('ref'),
    status: text('status').notNull().default('active'),
    createdAt: ts('created_at').notNull().defaultNow(),
    settledAt: ts('settled_at'),
  },
  (t) => [
    check('ai_holds_credits_valid', sql`${t['credits']!} > 0`),
    check('ai_holds_kind_valid', sql`${t['kind']!} IN ('use', 'test', 'suggest', 'follow_up', 'variants', 'summary')`),
    check('ai_holds_status_valid', sql`${t['status']!} IN ('active', 'settled', 'released', 'expired')`),
    check('ai_holds_ref_len', sql`${t['ref']!} IS NULL OR length(${t['ref']!}) <= 200`),
    index('ai_holds_active_idx').on(t['organizationId']!, t['createdAt']!).where(sql`${t['status']!} = 'active'`),
  ],
);

/**
 * Precio de los créditos (M8.1, tabla de PLATAFORMA: solo `app_platform`): una sola fila. `usd_per_credit` es lo que vale un crédito (ejemplo 0,01 USD) y `global_margin_pct`, el margen que se
 * suma al costo real (ejemplo 100 %). Ambos son valores de ejemplo hasta que el responsable cargue los reales (ADR-19).
 */
export const aiPricing = platformTable(
  'ai_pricing',
  {
    id: integer('id').primaryKey().default(1),
    usdPerCredit: numeric('usd_per_credit', { precision: 10, scale: 6 }).notNull().default('0.01'),
    globalMarginPct: numeric('global_margin_pct', { precision: 7, scale: 2 }).notNull().default('100'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [
    check('ai_pricing_singleton', sql`${t.id} = 1`),
    check('ai_pricing_price_valid', sql`${t.usdPerCredit} > 0 AND ${t.usdPerCredit} <= 100`),
    check('ai_pricing_margin_valid', sql`${t.globalMarginPct} >= 0 AND ${t.globalMarginPct} <= 1000`),
  ],
);

/**
 * Topes DIARIOS de la IA por empresa (v11, tabla de PLATAFORMA: solo `app_platform`; una sola fila): mensajes de prueba del simulador, sugerencias de respuesta y seguimientos automáticos del agente,
 * cada uno contado en las últimas 24 horas por empresa. Los valores de la migración (100 / 50 / 200) son los que antes iban fijos en el código. El Súper Admin los cambia; el límite es para toda la
 * plataforma (no hay valor por empresa todavía).
 */
export const aiLimits = platformTable(
  'ai_limits',
  {
    id: integer('id').primaryKey().default(1),
    testsPerDay: integer('tests_per_day').notNull().default(100),
    suggestionsPerDay: integer('suggestions_per_day').notNull().default(50),
    followUpsPerDay: integer('follow_ups_per_day').notNull().default(200),
    /** Fotos de productos que envían los agentes (V26 · 26.3, ADR-78). */
    sharesPerDay: integer('shares_per_day').notNull().default(300),
    /** Transcripciones de audio por día y empresa (v13 S5, ADR-70). */
    transcriptionsPerDay: integer('transcriptions_per_day').notNull().default(200),
    /** Imágenes que los agentes pueden leer por día y empresa (v13 S5, ADR-70). */
    imagesPerDay: integer('images_per_day').notNull().default(300),
    /** Duración máxima de un audio que el agente transcribe, en segundos (15 a 300). */
    audioMaxSeconds: integer('audio_max_seconds').notNull().default(120),
    /** Acciones de agenda (agendar, reprogramar, cancelar) que el agente puede hacer por conversación en 24 horas (V28 · PR 6, D18). */
    agendaActionsPerConversation: integer('agenda_actions_per_conversation').notNull().default(2),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [
    check('ai_limits_singleton', sql`${t.id} = 1`),
    check('ai_limits_tests_valid', sql`${t.testsPerDay} >= 1 AND ${t.testsPerDay} <= 10000`),
    check('ai_limits_suggestions_valid', sql`${t.suggestionsPerDay} >= 1 AND ${t.suggestionsPerDay} <= 10000`),
    check('ai_limits_follow_ups_valid', sql`${t.followUpsPerDay} >= 1 AND ${t.followUpsPerDay} <= 10000`),
    check('ai_limits_transcriptions_valid', sql`${t.transcriptionsPerDay} >= 1 AND ${t.transcriptionsPerDay} <= 10000`),
    check('ai_limits_images_valid', sql`${t.imagesPerDay} >= 1 AND ${t.imagesPerDay} <= 10000`),
    check('ai_limits_agenda_actions_valid', sql`${t.agendaActionsPerConversation} >= 1 AND ${t.agendaActionsPerConversation} <= 20`),
    check('ai_limits_shares_valid', sql`${t.sharesPerDay} >= 1 AND ${t.sharesPerDay} <= 10000`),
    check('ai_limits_audio_seconds_valid', sql`${t.audioMaxSeconds} >= 15 AND ${t.audioMaxSeconds} <= 300`),
  ],
);

/** Margen propio de una empresa (sustituye al global). Tabla de PLATAFORMA. Sin fila = usa el global. */
export const aiOrgPricing = platformTable(
  'ai_org_pricing',
  {
    targetOrgId: uuid('target_org_id').primaryKey(),
    marginPct: numeric('margin_pct', { precision: 7, scale: 2 }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [check('ai_org_pricing_margin_valid', sql`${t.marginPct} >= 0 AND ${t.marginPct} <= 1000`)],
);
