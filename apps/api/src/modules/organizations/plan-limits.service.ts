import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { channelAccounts, Database, invitations, organizationMembers, organizations, plans, queues, type IdentityTx, type TenantTx } from '../../db';
import { ConflictError } from '../../errors';
import { TenantContext } from '../../tenant';

/** Lo que incluye el plan; `null` = sin límite. Una empresa sin plan está en su prueba gratis y no tiene estos límites. */
export interface PlanLimits {
  users: number | null;
  connections: number | null;
  queues: number | null;
}
export interface PlanUsageItem {
  used: number;
  max: number | null;
}
export type PlanUsage = Record<keyof PlanLimits, PlanUsageItem>;

const TEAM_ROLES = ['client_admin', 'advisor'];
const WHAT: Record<keyof PlanLimits, [one: string, many: string]> = { users: ['usuario', 'usuarios'], connections: ['conexión', 'conexiones'], queues: ['departamento', 'departamentos'] };

/** Lo que se muestra cuando el plan ya está completo. */
export function planLimitError(key: keyof PlanLimits, max: number): ConflictError {
  const [one, many] = WHAT[key];
  return new ConflictError('PLAN_LIMIT', `Tu plan incluye ${max} ${max === 1 ? one : many} y ya ${key === 'connections' ? 'la' : 'lo'}${max === 1 ? '' : 's'} estás usando. Para agregar más, cambia a un plan mayor en «Plan y pagos» o libera espacio`);
}

/**
 * Los límites del plan de la empresa (ADR-103): usuarios, conexiones y departamentos. Solo frenan AGREGAR: quien ya está por encima (porque bajó de plan o venía así) conserva todo y no puede sumar más.
 *  - Usuarios: administradores y asesores activos, más las invitaciones de equipo vigentes. El personal de la agencia y de soporte no cuenta, ni los agentes de IA.
 *  - Conexiones: WhatsApp oficial, por QR y las cuentas sociales conectadas. El canal de GoHighLevel es una integración y no cuenta.
 *  - Departamentos: los que no están archivados.
 * Contar y agregar van en la misma transacción con un bloqueo por empresa, para que dos altas a la vez no pasen el límite. `limits` lee identidad: se llama ANTES de la transacción de negocio.
 */
@Injectable()
export class PlanLimitsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async limits(): Promise<PlanLimits> {
    const org = TenantContext.current().organizationId;
    return this.db.withIdentity((tx) => this.limitsIn(tx, org));
  }

  private async limitsIn(tx: IdentityTx, orgId: string): Promise<PlanLimits> {
    const [p] = await tx.select({ users: plans.maxUsers, connections: plans.maxConnections, queues: plans.maxQueues }).from(organizations).innerJoin(plans, eq(plans.id, organizations.planId)).where(eq(organizations.id, orgId)).limit(1);
    return p ?? { users: null, connections: null, queues: null };
  }

  /** ¿Cabe una persona más? Con `invitations`, las invitaciones vigentes también ocupan lugar (menos la de `exceptEmail`, que se está reemplazando). */
  async hasUserRoom(tx: IdentityTx, orgId: string, opts: { invitations: boolean; exceptEmail?: string }): Promise<{ ok: boolean; max: number | null }> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`plan-users:${orgId}`}, 0))`);
    const { users: max } = await this.limitsIn(tx, orgId);
    if (max === null) return { ok: true, max };
    return { ok: (await this.usersIn(tx, orgId, opts)) < max, max };
  }

  private async usersIn(tx: IdentityTx, orgId: string, opts: { invitations: boolean; exceptEmail?: string }): Promise<number> {
    const [m] = await tx.select({ n: sql<number>`count(*)::int` }).from(organizationMembers).where(and(eq(organizationMembers.organizationId, orgId), inArray(organizationMembers.role, TEAM_ROLES), isNull(organizationMembers.revokedAt)));
    if (!opts.invitations) return m!.n;
    const [i] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(invitations)
      .where(
        and(
          eq(invitations.organizationId, orgId),
          inArray(invitations.role, TEAM_ROLES),
          isNull(invitations.consumedAt),
          gt(invitations.expiresAt, new Date()),
          sql`(${invitations.setup}->>'cancelled') IS DISTINCT FROM 'true'`,
          opts.exceptEmail ? ne(invitations.email, opts.exceptEmail) : undefined,
        ),
      );
    return m!.n + i!.n;
  }

  /** Lanza `PLAN_LIMIT` si no cabe otra conexión. Dentro de la transacción que la crea. */
  async assertConnectionRoom(tx: TenantTx, limits: PlanLimits): Promise<void> {
    if (limits.connections === null) return;
    await this.lock(tx, 'connections');
    if ((await this.connectionsIn(tx)) >= limits.connections) throw planLimitError('connections', limits.connections);
  }

  /** Cuántas cuentas sociales permite el plan: lo que dejan libre las demás conexiones. `null` = sin límite. */
  async socialRoom(tx: TenantTx, limits: PlanLimits): Promise<number | null> {
    if (limits.connections === null) return null;
    await this.lock(tx, 'connections');
    return Math.max(0, limits.connections - (await this.connectionsIn(tx, true)));
  }

  async assertQueueRoom(tx: TenantTx, limits: PlanLimits): Promise<void> {
    if (limits.queues === null) return;
    await this.lock(tx, 'queues');
    if ((await this.queuesIn(tx)) >= limits.queues) throw planLimitError('queues', limits.queues);
  }

  /** Lo usado y lo incluido, para «Plan y pagos». */
  async usage(): Promise<PlanUsage> {
    const org = TenantContext.current().organizationId;
    const { limits, used } = await this.db.withIdentity(async (tx) => ({ limits: await this.limitsIn(tx, org), used: await this.usersIn(tx, org, { invitations: true }) }));
    const own = await this.db.withTenant(async (tx) => ({ connections: await this.connectionsIn(tx), queues: await this.queuesIn(tx) }));
    return { users: { used, max: limits.users }, connections: { used: own.connections, max: limits.connections }, queues: { used: own.queues, max: limits.queues } };
  }

  private lock(tx: TenantTx, what: string): Promise<unknown> {
    return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`plan-${what}:${TenantContext.current().organizationId}`}, 0))`);
  }

  private async connectionsIn(tx: TenantTx, exceptSocial = false): Promise<number> {
    const [r] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(channelAccounts)
      // Una cuenta social desconectada deja su canal apagado (con su historial): ya no ocupa lugar
      .where(and(isNull(channelAccounts.deletedAt), ne(channelAccounts.provider, 'ghl'), exceptSocial ? ne(channelAccounts.provider, 'zernio') : or(ne(channelAccounts.provider, 'zernio'), ne(channelAccounts.status, 'disabled'))));
    return r!.n;
  }

  private async queuesIn(tx: TenantTx): Promise<number> {
    const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(queues).where(isNull(queues.deletedAt));
    return r!.n;
  }
}
