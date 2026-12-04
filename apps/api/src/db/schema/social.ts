import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { identityTable, tenantTable } from './helpers';
import { channelAccounts } from './channels';
import { organizations, users } from './identity';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Cuentas de Facebook, Instagram y WhatsApp conectadas a través de Zernio (ADR-82, puente hasta la conexión directa con Meta). `social_profiles` y `social_accounts` son TABLAS DE NEGOCIO
 * (`organization_id` + RLS FORZADA, sin DELETE: desconectar marca la fila). `social_routes` es de IDENTIDAD: dice en qué empresa está activa cada cuenta antes de que exista contexto (los avisos
 * de Zernio llegan sin sesión) y es la que impide que una cuenta —o una página de Facebook o una cuenta de Instagram— quede activa en dos empresas. Aquí no se guarda ningún secreto: la clave
 * de Zernio es de la PLATAFORMA (Proveedores).
 */
export const socialProfiles = tenantTable(
  'social_profiles',
  {
    /** Es también el `externalId` opaco con el que se creó el perfil en Zernio (no lleva el nombre de la empresa). */
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    /** El identificador del perfil en Zernio. */
    zernioProfileId: text('zernio_profile_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('social_profiles_zernio_uq').on(t['organizationId']!, t['zernioProfileId']!),
    check('social_profiles_zernio_shape', sql`${t['zernioProfileId']!} ~ '^[A-Za-z0-9_-]{1,64}$'`),
  ],
);

export const socialAccounts = tenantTable(
  'social_accounts',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    profileId: uuid('profile_id').notNull(),
    platform: text('platform').notNull(),
    /** El identificador de la cuenta en Zernio. */
    externalAccountId: text('external_account_id').notNull(),
    /** El identificador de la cuenta en la red (página de Facebook, cuenta de Instagram…), si Zernio lo da. */
    platformUserId: text('platform_user_id'),
    username: text('username'),
    displayName: text('display_name'),
    status: text('status').notNull().default('connected'),
    connectedBy: uuid('connected_by').references(() => users.id),
    connectedAt: ts('connected_at').notNull().defaultNow(),
    disconnectedAt: ts('disconnected_at'),
    lastCheckAt: ts('last_check_at'),
    /** El canal de la Bandeja de esta cuenta (82.2): se crea al conectarla o con su primer aviso, y se conserva aunque se desconecte (las conversaciones cuelgan de él). */
    channelAccountId: uuid('channel_account_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'social_accounts_profile_fk', columns: [t['organizationId']!, t['profileId']!], foreignColumns: [socialProfiles.organizationId, socialProfiles.id] }),
    foreignKey({ name: 'social_accounts_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    uniqueIndex('social_accounts_channel_uq').on(t['organizationId']!, t['channelAccountId']!).where(sql`${t['channelAccountId']!} IS NOT NULL`),
    uniqueIndex('social_accounts_external_uq').on(t['organizationId']!, t['externalAccountId']!),
    index('social_accounts_profile_idx').on(t['organizationId']!, t['profileId']!),
    check('social_accounts_platform_valid', sql`${t['platform']!} IN ('facebook', 'instagram', 'whatsapp')`),
    check('social_accounts_status_valid', sql`${t['status']!} IN ('connected', 'needs_reconnect', 'disconnected')`),
    check('social_accounts_disconnected_consistent', sql`(${t['status']!} = 'disconnected') = (${t['disconnectedAt']!} IS NOT NULL)`),
    check('social_accounts_external_shape', sql`${t['externalAccountId']!} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check('social_accounts_text_len', sql`coalesce(length(${t['platformUserId']!}), 0) <= 128 AND coalesce(length(${t['username']!}), 0) <= 200 AND coalesce(length(${t['displayName']!}), 0) <= 200`),
  ],
);

export const socialRoutes = identityTable(
  'social_routes',
  {
    externalAccountId: text('external_account_id').primaryKey(),
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    socialAccountId: uuid('social_account_id').notNull(),
    platform: text('platform').notNull(),
    platformUserId: text('platform_user_id'),
    /** false al desconectar: la misma cuenta puede volver a conectarse después (también en otra empresa). */
    active: boolean('active').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('social_routes_org_idx').on(t.organizationId),
    // Una misma página de Facebook o cuenta de Instagram no puede estar activa en dos empresas. En WhatsApp no se exige: no está confirmado que ese identificador sea del número y no de la cuenta
    // de WhatsApp Business (que puede tener varios números); Zernio ya impide conectar dos veces el mismo número.
    uniqueIndex('social_routes_page_uq').on(t.platform, t.platformUserId).where(sql`${t.active} AND ${t.platform} <> 'whatsapp' AND ${t.platformUserId} IS NOT NULL`),
    check('social_routes_platform_valid', sql`${t.platform} IN ('facebook', 'instagram', 'whatsapp')`),
  ],
);
