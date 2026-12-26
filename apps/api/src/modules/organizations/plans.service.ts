import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { Database, plans } from '../../db';
import { ConflictError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { PlatformAuditService } from '../platform';
import type { CreatePlanDto, UpdatePlanDto } from './plans.dto';
import { normalizeFeatures, PLAN_FEATURES, type PlanFeatureKey } from './plan-features';

type PlanRow = typeof plans.$inferSelect;

export interface PlanView {
  id: string;
  name: string;
  description: string | null;
  max_users: number | null;
  max_connections: number | null;
  max_queues: number | null;
  features: Record<PlanFeatureKey, boolean>;
  /** Precio del cobro en línea (ADR-102); null = no se vende en línea. */
  price_amount: string | null;
  currency: string;
  billing_period: 'monthly' | 'yearly';
  archived: boolean;
  created_at: string;
  updated_at: string;
  /** Empresas que usan el plan hoy. */
  companies: number;
}

/** Lo que ve una empresa de un plan que puede pagar en línea (ADR-102): nada de conteos ni del resto del catálogo. */
export interface PlanForSale {
  id: string;
  name: string;
  description: string | null;
  price_amount: string;
  currency: string;
  billing_period: 'monthly' | 'yearly';
  features: Record<PlanFeatureKey, boolean>;
  max_users: number | null;
  max_connections: number | null;
  max_queues: number | null;
}
const saleView = (p: PlanRow): PlanForSale => ({ id: p.id, name: p.name, description: p.description, price_amount: p.priceAmount!, currency: p.currency, billing_period: p.billingPeriod as 'monthly' | 'yearly', features: normalizeFeatures(p.features), max_users: p.maxUsers, max_connections: p.maxConnections, max_queues: p.maxQueues });

export interface PlanList {
  items: PlanView[];
  feature_catalog: ReadonlyArray<{ key: PlanFeatureKey; label: string }>;
}

export function pgError(e: unknown): { code?: string; constraint?: string } {
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    const c = cur as { code?: string; constraint?: string; cause?: unknown };
    if (c.code) return { code: c.code, ...(c.constraint ? { constraint: c.constraint } : {}) };
    cur = c.cause;
  }
  return {};
}
const nameTaken = (): ConflictError => new ConflictError('PLAN_NAME_TAKEN', 'Ya existe un plan con ese nombre');

const view = (p: PlanRow, companies: number): PlanView => ({
  id: p.id,
  name: p.name,
  description: p.description,
  max_users: p.maxUsers,
  max_connections: p.maxConnections,
  max_queues: p.maxQueues,
  features: normalizeFeatures(p.features),
  price_amount: p.priceAmount,
  currency: p.currency,
  billing_period: p.billingPeriod as 'monthly' | 'yearly',
  archived: p.archivedAt !== null,
  created_at: p.createdAt.toISOString(),
  updated_at: p.updatedAt.toISOString(),
  companies,
});

/**
 * Catálogo de planes (M2.2, ADR-38). Solo el Súper Admin (permiso `platform.plans.manage`). Desde ADR-102 un plan puede tener precio para el cobro en línea (sin precio, se asigna a mano).
 *  - Un plan en uso NO se archiva (409 con el número de empresas): primero se reasigna.
 *  - Las mutaciones bloquean la fila del plan (`FOR UPDATE`); asignar un plan toma el mismo bloqueo (`FOR SHARE`), así archivar y
 *    asignar a la vez nunca dejan una empresa con un plan archivado.
 *  - Auditoría en `platform_audit` después del commit (el rol de identidad no escribe esa tabla; ver ADR-33 #6).
 */
@Injectable()
export class PlansService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async list(includeArchived: boolean): Promise<PlanList> {
    const rows = await this.db.withIdentity(async (tx) => {
      const res = await tx.execute<{ id: string; companies: number }>(
        sql`SELECT p.id, (SELECT count(*)::int FROM organizations o WHERE o.plan_id = p.id AND o.deleted_at IS NULL) AS companies FROM plans p`,
      );
      const counts = new Map(res.rows.map((r) => [r.id, Number(r.companies)]));
      const all = await tx.select().from(plans).orderBy(plans.createdAt, plans.id);
      return all.map((p) => ({ p, n: counts.get(p.id) ?? 0 }));
    });
    return { items: rows.filter((r) => includeArchived || r.p.archivedAt === null).map((r) => view(r.p, r.n)), feature_catalog: PLAN_FEATURES };
  }

  async create(dto: CreatePlanDto): Promise<PlanView> {
    let row: PlanRow;
    try {
      row = await this.db.withIdentity(async (tx) => {
        const [p] = await tx
          .insert(plans)
          .values({ name: dto.name, description: dto.description ?? null, maxUsers: dto.max_users ?? null, maxConnections: dto.max_connections ?? null, maxQueues: dto.max_queues ?? null, features: normalizeFeatures(dto.features), priceAmount: dto.price_amount ?? null, ...(dto.currency ? { currency: dto.currency } : {}), ...(dto.billing_period ? { billingPeriod: dto.billing_period } : {}) })
          .returning();
        return p!;
      });
    } catch (e) {
      if (pgError(e).code === '23505') throw nameTaken();
      throw e;
    }
    await this.record('plan.created', row, { name: row.name });
    return view(row, 0);
  }

  async update(id: string, dto: UpdatePlanDto): Promise<PlanView> {
    let out: { row: PlanRow; companies: number };
    try {
      out = await this.db.withIdentity(async (tx) => {
        const [cur] = await tx.select().from(plans).where(eq(plans.id, id)).for('update').limit(1);
        if (!cur) throw new NotFoundError();
        if (cur.archivedAt) throw new ConflictError('PLAN_ARCHIVED', 'Un plan archivado no se edita: restáuralo primero');
        const features = dto.features ? { ...normalizeFeatures(cur.features), ...dto.features } : normalizeFeatures(cur.features);
        const [upd] = await tx
          .update(plans)
          .set({
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.description !== undefined ? { description: dto.description } : {}),
            ...(dto.max_users !== undefined ? { maxUsers: dto.max_users } : {}),
            ...(dto.max_connections !== undefined ? { maxConnections: dto.max_connections } : {}),
            ...(dto.max_queues !== undefined ? { maxQueues: dto.max_queues } : {}),
            ...(dto.price_amount !== undefined ? { priceAmount: dto.price_amount } : {}),
            ...(dto.currency !== undefined ? { currency: dto.currency } : {}),
            ...(dto.billing_period !== undefined ? { billingPeriod: dto.billing_period } : {}),
            features,
            updatedAt: new Date(),
          })
          .where(eq(plans.id, id))
          .returning();
        const res = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM organizations WHERE plan_id = ${id} AND deleted_at IS NULL`);
        return { row: upd!, companies: Number(res.rows[0]?.n ?? 0) };
      });
    } catch (e) {
      if (pgError(e).code === '23505') throw nameTaken();
      throw e;
    }
    await this.record('plan.updated', out.row, { fields: Object.keys(dto) });
    return view(out.row, out.companies);
  }

  /** Archivar (plan fuera de uso) o restaurar. No se borra nunca. */
  async setArchived(id: string, archived: boolean): Promise<PlanView> {
    const out = await this.db.withIdentity(async (tx) => {
      const [cur] = await tx.select().from(plans).where(eq(plans.id, id)).for('update').limit(1);
      if (!cur) throw new NotFoundError();
      const res = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM organizations WHERE plan_id = ${id} AND deleted_at IS NULL`);
      const companies = Number(res.rows[0]?.n ?? 0);
      if (archived && companies > 0) throw new ConflictError('PLAN_IN_USE', `El plan lo usan ${companies} empresa${companies === 1 ? '' : 's'}: reasígnalas antes de archivarlo`);
      const now = new Date();
      const [upd] = await tx.update(plans).set({ archivedAt: archived ? (cur.archivedAt ?? now) : null, updatedAt: now }).where(eq(plans.id, id)).returning();
      return { row: upd!, companies };
    });
    await this.record(archived ? 'plan.archived' : 'plan.restored', out.row, { name: out.row.name });
    return view(out.row, out.companies);
  }

  // ------------------------------------------------------------------ cobro en línea (ADR-102)

  /** Los planes que una empresa puede pagar en línea: vigentes y con precio. Lo lee la API de cliente ANTES de abrir su transacción de negocio. */
  async forSale(): Promise<PlanForSale[]> {
    const rows = await this.db.withIdentity((tx) => tx.select().from(plans).where(and(isNull(plans.archivedAt), isNotNull(plans.priceAmount))).orderBy(asc(plans.priceAmount), asc(plans.name)));
    return rows.map(saleView);
  }

  /** Un plan para cobrarlo: vigente y con precio; si no, null (el cliente no lo distingue de uno que no existe). */
  async saleItem(id: string): Promise<PlanForSale | null> {
    const [row] = await this.db.withIdentity((tx) => tx.select().from(plans).where(and(eq(plans.id, id), isNull(plans.archivedAt), isNotNull(plans.priceAmount))).limit(1));
    return row ? saleView(row) : null;
  }

  private async record(action: string, row: PlanRow, details: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.record({ action, entityType: 'plan', entityId: row.id, details });
    } catch (e) {
      this.log.error({ err: e instanceof Error ? e.message : 'desconocido' }, `auditoría ${action} falló (la operación ya está confirmada)`);
    }
  }
}
