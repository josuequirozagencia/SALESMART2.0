import { Inject, Injectable } from '@nestjs/common';
import { eq, sql, type SQL } from 'drizzle-orm';
import { Database, organizations, plans } from '../../db';
import { AppError, ConflictError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { PlatformAuditService } from '../platform';
import type { ListCompaniesQuery } from './plans.dto';

export type CompanyState = 'trial' | 'trial_expired' | 'active' | 'suspended' | 'invited' | 'deleted' | 'purged';

export interface CompanyItem {
  id: string;
  name: string;
  kind: 'client' | 'agency';
  state: CompanyState;
  plan: { id: string; name: string } | null;
  /** Agencia que administra al cliente (`null` = administración directa; las agencias y la plataforma no tienen). */
  agency: { id: string; name: string } | null;
  /** Nivel con el que esa agencia entra al cliente (ADR-41); `null` si no tiene agencia. */
  agency_access_level: 'read' | 'advisor' | 'admin' | null;
  /** Miembros activos de la organización. */
  users: number;
  owner_email: string | null;
  timezone: string;
  country: string | null;
  created_at: string;
  /** Tope de espacio de la biblioteca de archivos (V21, ADR-75), en bytes. */
  storage_quota_bytes: number;
  /** Cuentas de Facebook, Instagram y WhatsApp que puede conectar por Zernio (ADR-82). */
  social_account_limit: number;
  /** Fin de la prueba mientras la empresa siga en prueba (sin plan). */
  trial_ends_at: string | null;
  /** Invitación pendiente del dueño (solo en estado `invited`, ADR-39). */
  invitation: { email: string; expires_at: string; expired: boolean } | null;
  /** Eliminación en curso (solo en estado `deleted`, ADR-59): cuándo se pidió y cuándo se borra definitivamente. El motivo solo lo ve el Súper Admin. */
  deletion: { requested_at: string; purge_after: string; reason: string | null; state: 'scheduled' | 'purging' | 'purge_failed' | 'purged'; purge_error: string | null; purged_at: string | null } | null;
}

export interface CompanyList {
  items: CompanyItem[];
  next_cursor: string | null;
}

type Row = {
  id: string;
  name: string;
  kind: 'client' | 'agency';
  state: CompanyState;
  plan_id: string | null;
  plan_name: string | null;
  storage_quota_bytes: string | number;
  social_account_limit: number;
  agency_id: string | null;
  agency_name: string | null;
  agency_access_level: 'read' | 'advisor' | 'admin';
  users: number;
  owner_email: string | null;
  timezone: string;
  country: string | null;
  created_at: Date | string;
  trial_ends_at: Date | string | null;
  inv_email: string | null;
  inv_expires_at: Date | string | null;
  del_requested_at: Date | string | null;
  del_purge_after: Date | string | null;
  del_reason: string | null;
  del_state: 'scheduled' | 'purging' | 'purge_failed' | 'purged' | null;
  del_error: string | null;
  del_purged_at: Date | string | null;
};

const iso = (d: Date | string): string => new Date(d).toISOString();
/** Escapa % y _ (y el propio escape) para un ILIKE literal; el carácter de escape es «!», sin barras invertidas. */
export const likeEscape = (s: string): string => s.replace(/[!%_]/g, (c) => `!${c}`);

/**
 * Empresas de la plataforma (M2.2, ADR-38): lista para el Súper Admin y asignación de plan.
 *  - Estado derivado (no se guarda): `suspended` (organización no activa) → `active` (con plan, o sin prueba como las agencias) →
 *    `trial_expired` / `trial`. Un plan asignado saca a la empresa de la prueba (ADR-38): el cobro es manual hasta decidir la pasarela.
 *  - Toda la consulta va por `withIdentity` (identidad: organizaciones, miembros, usuarios, pruebas y planes) con SQL parametrizado.
 *  - La plataforma misma (kind = platform) nunca aparece ni recibe plan.
 */
@Injectable()
export class CompaniesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /**
   * `scope`: la lista de «Mis clientes» de una agencia (ADR-41): SOLO su cartera, fijada por el servidor desde el contexto verificado; el filtro `agency`
   * y `kind` de la consulta se ignoran. Sin `scope` es la lista de la plataforma (Súper Admin).
   */
  async list(f: ListCompaniesQuery, now = new Date(), scope?: { agencyId: string }): Promise<CompanyList> {
    const where: SQL[] = [sql`s.id IS NOT NULL`];
    if (f.cursor) where.push(sql`s.id < ${f.cursor}`);
    if (f.state === 'deleted') where.push(sql`s.state IN ('deleted', 'purged')`);
    else if (f.state) where.push(sql`s.state = ${f.state}`);
    if (scope) where.push(sql`s.kind = 'client' AND s.agency_id = ${scope.agencyId}`);
    else {
      // La lista de la plataforma no mezcla las eliminadas (ADR-59 #13): se ven con el filtro «Eliminadas». La cartera de una agencia sí las muestra, como «Eliminado»
      if (f.state !== 'deleted') where.push(sql`s.state NOT IN ('deleted', 'purged')`);
      if (f.kind) where.push(sql`s.kind = ${f.kind}`);
      if (f.agency === 'none') where.push(sql`s.kind = 'client' AND s.agency_id IS NULL`);
      else if (f.agency) where.push(sql`s.agency_id = ${f.agency}`);
    }
    if (f.plan === 'none') where.push(sql`s.plan_id IS NULL`);
    else if (f.plan) where.push(sql`s.plan_id = ${f.plan}`);
    if (f.q) {
      const like = `%${likeEscape(f.q)}%`;
      where.push(
        sql`(s.name ILIKE ${like} ESCAPE '!' OR EXISTS (SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id WHERE m.organization_id = s.id AND m.revoked_at IS NULL AND u.email ILIKE ${like} ESCAPE '!') OR EXISTS (SELECT 1 FROM invitations i WHERE i.organization_id = s.id AND i.consumed_at IS NULL AND i.email ILIKE ${like} ESCAPE '!'))`,
      );
    }
    const rows = await this.db.withIdentity(async (tx) => {
      const res = await tx.execute<Row>(sql`
        SELECT * FROM (
          SELECT o.id, o.name, o.kind, o.timezone, o.country, o.created_at, o.storage_quota_bytes::bigint AS storage_quota_bytes, o.social_account_limit, o.plan_id, p.name AS plan_name, o.parent_agency_id AS agency_id, ag.name AS agency_name, o.agency_access_level,
                 (SELECT count(*)::int FROM organization_members m WHERE m.organization_id = o.id AND m.revoked_at IS NULL AND (o.kind = 'agency' OR m.role <> 'agency')) AS users,
                 (SELECT u.email FROM organization_members m JOIN users u ON u.id = m.user_id
                   WHERE m.organization_id = o.id AND m.revoked_at IS NULL AND m.role IN ('client_admin', 'agency') AND (o.kind = 'agency' OR m.role = 'client_admin') ORDER BY m.created_at, m.id LIMIT 1) AS owner_email,
                 (SELECT i.email FROM invitations i WHERE i.organization_id = o.id AND i.consumed_at IS NULL ORDER BY i.created_at LIMIT 1) AS inv_email,
                 (SELECT i.expires_at FROM invitations i WHERE i.organization_id = o.id AND i.consumed_at IS NULL ORDER BY i.created_at LIMIT 1) AS inv_expires_at,
                 (SELECT d.requested_at FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_requested_at,
                 (SELECT d.purge_after FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_purge_after,
                 (SELECT d.reason FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_reason,
                 (SELECT d.state FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_state,
                 (SELECT d.purge_error FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_error,
                 (SELECT d.purged_at FROM organization_deletions d WHERE d.organization_id = o.id AND d.state IN ('scheduled', 'purging', 'purge_failed', 'purged') ORDER BY d.requested_at DESC LIMIT 1) AS del_purged_at,
                 CASE WHEN o.plan_id IS NULL AND t.id IS NOT NULL THEN t.ends_at END AS trial_ends_at,
                 CASE WHEN o.status = 'purged' THEN 'purged'
                      WHEN o.status = 'deleted' THEN 'deleted'
                      WHEN o.status <> 'active' THEN 'suspended'
                      WHEN o.kind IN ('client', 'agency') AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id = o.id AND m.revoked_at IS NULL AND (o.kind = 'agency' OR m.role <> 'agency'))
                           AND EXISTS (SELECT 1 FROM invitations i WHERE i.organization_id = o.id AND i.consumed_at IS NULL) THEN 'invited'
                      WHEN o.plan_id IS NOT NULL OR t.id IS NULL THEN 'active'
                      WHEN t.status = 'expired' OR t.ends_at <= ${now} THEN 'trial_expired'
                      ELSE 'trial' END AS state
            FROM organizations o
            LEFT JOIN plans p ON p.id = o.plan_id
            LEFT JOIN organizations ag ON ag.id = o.parent_agency_id
            LEFT JOIN trials t ON t.organization_id = o.id
           WHERE o.kind <> 'platform' AND (o.deleted_at IS NULL OR o.status IN ('deleted', 'purged'))
        ) s
        WHERE ${sql.join(where, sql` AND `)}
        ORDER BY s.id DESC
        LIMIT ${f.limit + 1}`);
      return res.rows;
    });
    const page = rows.slice(0, f.limit);
    return {
      items: page.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        state: r.state,
        storage_quota_bytes: Number(r.storage_quota_bytes),
        social_account_limit: Number(r.social_account_limit),
        plan: r.plan_id && r.plan_name ? { id: r.plan_id, name: r.plan_name } : null,
        agency: r.agency_id && r.agency_name ? { id: r.agency_id, name: r.agency_name } : null,
        agency_access_level: r.agency_id ? r.agency_access_level : null,
        users: Number(r.users),
        owner_email: r.owner_email ?? r.inv_email,
        timezone: r.timezone,
        country: r.country,
        created_at: iso(r.created_at),
        trial_ends_at: r.trial_ends_at ? iso(r.trial_ends_at) : null,
        invitation: r.state === 'invited' && r.inv_email && r.inv_expires_at ? { email: r.inv_email, expires_at: iso(r.inv_expires_at), expired: new Date(r.inv_expires_at).getTime() <= now.getTime() } : null,
        deletion:
          (r.state === 'deleted' || r.state === 'purged') && r.del_requested_at && r.del_purge_after && r.del_state
            ? { requested_at: iso(r.del_requested_at), purge_after: iso(r.del_purge_after), reason: scope ? null : r.del_reason, state: r.del_state, purge_error: scope ? null : (r.del_error ?? null), purged_at: r.del_purged_at ? iso(r.del_purged_at) : null }
            : null,
      })),
      next_cursor: rows.length > f.limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  /**
   * Asigna (o quita con `null`) el plan de una empresa. Bloquea la organización y el plan (FOR SHARE: no se puede archivar a la vez).
   * Un plan archivado no se asigna; la plataforma no recibe plan. Devuelve el estado resultante.
   */
  async assignPlan(orgId: string, planId: string | null): Promise<{ id: string; state: CompanyState; plan: { id: string; name: string } | null }> {
    const out = await this.db.withIdentity(async (tx) => {
      const [org] = await tx.select({ id: organizations.id, kind: organizations.kind, planId: organizations.planId, status: organizations.status }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!org || org.kind === 'platform') throw new NotFoundError();
      if (org.status === 'deleted') throw new ConflictError('COMPANY_DELETED', 'La empresa está eliminada: recupérala antes de cambiarle el plan');
      let plan: { id: string; name: string } | null = null;
      if (planId) {
        const [p] = await tx.select({ id: plans.id, name: plans.name, archivedAt: plans.archivedAt }).from(plans).where(eq(plans.id, planId)).for('share').limit(1);
        if (!p) throw new AppError(404, 'PLAN_NOT_FOUND', 'El plan no existe');
        if (p.archivedAt) throw new ConflictError('PLAN_ARCHIVED', 'El plan está archivado: restáuralo o elige otro');
        plan = { id: p.id, name: p.name };
      }
      await tx.update(organizations).set({ planId, updatedAt: new Date() }).where(eq(organizations.id, org.id));
      return { from: org.planId, plan, orgId: org.id };
    });
    await this.safely(() =>
      this.audit.record({ action: 'company.plan_changed', entityType: 'organization', entityId: out.orgId, targetOrgId: out.orgId, details: { from_plan_id: out.from, to_plan_id: out.plan?.id ?? null } }),
    );
    return { id: out.orgId, state: await this.stateOf(out.orgId), plan: out.plan };
  }

  /**
   * Asigna el plan que la empresa PAGÓ en línea (ADR-103). Lo llama el cobro después de confirmar el pago, sin un Súper Admin detrás: no escribe en la auditoría de la plataforma (la empresa lo deja en
   * su propia auditoría, junto al pago). Una empresa eliminada o un plan archivado no se tocan (`applied: false`). Idempotente: si ya tiene ese plan, no cambia nada.
   */
  async applyPaidPlan(orgId: string, planId: string): Promise<{ applied: boolean; from: string | null }> {
    return this.db.withIdentity(async (tx) => {
      const [org] = await tx.select({ id: organizations.id, kind: organizations.kind, planId: organizations.planId, status: organizations.status }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!org || org.kind !== 'client' || org.status === 'deleted') return { applied: false, from: org?.planId ?? null };
      const [p] = await tx.select({ id: plans.id, archivedAt: plans.archivedAt }).from(plans).where(eq(plans.id, planId)).for('share').limit(1);
      if (!p || p.archivedAt) return { applied: false, from: org.planId };
      if (org.planId !== planId) await tx.update(organizations).set({ planId, updatedAt: new Date() }).where(eq(organizations.id, org.id));
      return { applied: true, from: org.planId };
    });
  }

  /**
   * Marca (o quita, con `null`) el cobro pendiente del plan de la empresa (ADR-103). Lo llama el cobro en línea DESPUÉS de confirmar su transacción, y su tarea periódica lo vuelve a poner al día si
   * eso falló. Con una fecha, se conserva la más antigua (repetir no alarga la gracia). Devuelve el valor que quedó; nada si la empresa no es un cliente vivo.
   */
  async setPaymentDue(orgId: string, dueAt: Date | null): Promise<{ changed: boolean; dueAt: Date | null } | null> {
    return this.db.withIdentity(async (tx) => {
      const [org] = await tx.select({ id: organizations.id, kind: organizations.kind, status: organizations.status, dueAt: organizations.paymentDueAt }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!org || org.kind !== 'client' || org.status === 'deleted') return null;
      const next = dueAt === null ? null : org.dueAt !== null && org.dueAt <= dueAt ? org.dueAt : dueAt;
      if ((next?.getTime() ?? null) === (org.dueAt?.getTime() ?? null)) return { changed: false, dueAt: org.dueAt };
      await tx.update(organizations).set({ paymentDueAt: next, updatedAt: new Date() }).where(eq(organizations.id, org.id));
      return { changed: true, dueAt: next };
    });
  }

  /** Cambia el tope de espacio de la biblioteca de archivos de la empresa (V21, ADR-75). No borra nada: si el uso queda por encima, solo se rechazan las subidas nuevas. Auditado en la plataforma. */
  async setStorageQuota(orgId: string, bytes: number): Promise<{ id: string; storage_quota_bytes: number }> {
    const out = await this.db.withIdentity(async (tx) => {
      const [org] = await tx.select({ id: organizations.id, kind: organizations.kind, status: organizations.status, quota: organizations.storageQuotaBytes }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!org || org.kind === 'platform') throw new NotFoundError();
      if (org.status === 'deleted') throw new ConflictError('COMPANY_DELETED', 'La empresa está eliminada: recupérala antes de cambiarle el espacio');
      await tx.update(organizations).set({ storageQuotaBytes: bytes, updatedAt: new Date() }).where(eq(organizations.id, org.id));
      return { orgId: org.id, from: org.quota };
    });
    await this.safely(() => this.audit.record({ action: 'company.storage_quota_changed', entityType: 'organization', entityId: out.orgId, targetOrgId: out.orgId, details: { from_bytes: out.from, to_bytes: bytes } }));
    return { id: out.orgId, storage_quota_bytes: bytes };
  }

  /** Cambia cuántas cuentas puede conectar la empresa por Zernio (ADR-82 #11). No desconecta las que ya tiene: solo frena conexiones nuevas. Auditado en la plataforma. */
  async setSocialLimit(orgId: string, limit: number): Promise<{ id: string; social_account_limit: number }> {
    const out = await this.db.withIdentity(async (tx) => {
      const [org] = await tx.select({ id: organizations.id, kind: organizations.kind, status: organizations.status, limit: organizations.socialAccountLimit }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!org || org.kind === 'platform') throw new NotFoundError();
      if (org.status === 'deleted') throw new ConflictError('COMPANY_DELETED', 'La empresa está eliminada: recupérala antes de cambiarle el tope');
      await tx.update(organizations).set({ socialAccountLimit: limit, updatedAt: new Date() }).where(eq(organizations.id, org.id));
      return { orgId: org.id, from: org.limit };
    });
    await this.safely(() => this.audit.record({ action: 'company.social_limit_changed', entityType: 'organization', entityId: out.orgId, targetOrgId: out.orgId, details: { from: out.from, to: limit } }));
    return { id: out.orgId, social_account_limit: limit };
  }

  private async stateOf(orgId: string): Promise<CompanyState> {
    const res = await this.db.withIdentity((tx) =>
      tx.execute<{ state: CompanyState }>(sql`
        SELECT CASE WHEN o.status = 'purged' THEN 'purged'
                    WHEN o.status = 'deleted' THEN 'deleted'
                    WHEN o.status <> 'active' THEN 'suspended'
                    WHEN o.kind IN ('client', 'agency') AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id = o.id AND m.revoked_at IS NULL)
                         AND EXISTS (SELECT 1 FROM invitations i WHERE i.organization_id = o.id AND i.consumed_at IS NULL) THEN 'invited'
                    WHEN o.plan_id IS NOT NULL OR t.id IS NULL THEN 'active'
                    WHEN t.status = 'expired' OR t.ends_at <= now() THEN 'trial_expired'
                    ELSE 'trial' END AS state
          FROM organizations o LEFT JOIN trials t ON t.organization_id = o.id WHERE o.id = ${orgId}`),
    );
    return res.rows[0]?.state ?? 'active';
  }

  private async safely(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.log.error({ err: e instanceof Error ? e.message : 'desconocido' }, 'auditoría company.plan_changed falló (la operación ya está confirmada)');
    }
  }
}
