import { Inject, Injectable } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { Database, socialRoutes } from '../../db';
import { TenantContext } from '../../tenant';

export type SocialClaimResult = 'ok' | 'account_taken' | 'page_taken';

export interface SocialRoute {
  organizationId: string;
  socialAccountId: string;
}

export interface SocialRouteClaim {
  externalAccountId: string;
  socialAccountId: string;
  platform: string;
  platformUserId: string | null;
}

/**
 * En qué empresa está activa cada cuenta conectada por Zernio (ADR-82). Tabla de IDENTIDAD: los avisos del proveedor llegan sin sesión y la empresa se decide SOLO por aquí. Una cuenta (y una
 * página de Facebook o cuenta de Instagram) solo puede estar activa en UNA empresa. La empresa de `claim` y `release` sale siempre de `TenantContext`. Sin DELETE: desconectar desactiva.
 */
@Injectable()
export class SocialRoutesService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /**
   * Reclama la cuenta para la empresa del contexto. `account_taken`: ese mismo identificador está activo en OTRA empresa. `page_taken`: otra empresa tiene activa la misma página o cuenta de
   * Instagram con otro identificador. Idempotente.
   */
  async claim(c: SocialRouteClaim): Promise<SocialClaimResult> {
    const organizationId = TenantContext.current().organizationId;
    try {
      return await this.tryClaim(organizationId, c);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
    // Otra petición insertó la ruta entre la lectura y la escritura (dos regresos a la vez). La segunda lectura ya la ve y decide: si es de esta empresa, sigue siendo `ok`
    try {
      return await this.tryClaim(organizationId, c);
    } catch (e) {
      if (isUniqueViolation(e)) return 'account_taken'; // dos empresas reclamando a la vez: gana una y aquí no se toca nada en el proveedor
      throw e;
    }
  }

  private tryClaim(organizationId: string, c: SocialRouteClaim): Promise<SocialClaimResult> {
    return this.db.withIdentity(async (tx): Promise<SocialClaimResult> => {
      const [cur] = await tx.select().from(socialRoutes).where(eq(socialRoutes.externalAccountId, c.externalAccountId)).for('update').limit(1);
      if (cur?.active && cur.organizationId !== organizationId) return 'account_taken';
      if (c.platform !== 'whatsapp' && c.platformUserId) {
        const [other] = await tx
          .select({ id: socialRoutes.externalAccountId })
          .from(socialRoutes)
          .where(and(eq(socialRoutes.platform, c.platform), eq(socialRoutes.platformUserId, c.platformUserId), eq(socialRoutes.active, true), ne(socialRoutes.organizationId, organizationId)))
          .limit(1);
        if (other) return 'page_taken';
        // La misma página con otro identificador de cuenta DENTRO de la empresa (se volvió a conectar desde cero): la ruta anterior deja de servir
        await tx
          .update(socialRoutes)
          .set({ active: false, updatedAt: new Date() })
          .where(and(eq(socialRoutes.platform, c.platform), eq(socialRoutes.platformUserId, c.platformUserId), eq(socialRoutes.organizationId, organizationId), ne(socialRoutes.externalAccountId, c.externalAccountId)));
      }
      const values = { organizationId, socialAccountId: c.socialAccountId, platform: c.platform, platformUserId: c.platformUserId, active: true };
      if (cur) await tx.update(socialRoutes).set({ ...values, updatedAt: new Date() }).where(eq(socialRoutes.externalAccountId, c.externalAccountId));
      else await tx.insert(socialRoutes).values({ externalAccountId: c.externalAccountId, ...values });
      return 'ok';
    });
  }

  /** Deja la ruta ACTIVA de una cuenta de la empresa del contexto apuntando a su ficha guardada (dos registros a la vez pueden haber dejado otro identificador). No activa ni crea rutas. */
  async point(externalAccountId: string, socialAccountId: string): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    await this.db.withIdentity((tx) =>
      tx.update(socialRoutes).set({ socialAccountId, updatedAt: new Date() }).where(and(eq(socialRoutes.externalAccountId, externalAccountId), eq(socialRoutes.organizationId, organizationId), eq(socialRoutes.active, true), ne(socialRoutes.socialAccountId, socialAccountId))),
    );
  }

  /** La empresa y la cuenta de un identificador activo; null si no existe o está desactivado (no se distingue la causa). Se usa SIN contexto: es lo que decide de quién es un aviso. */
  async resolve(externalAccountId: string): Promise<SocialRoute | null> {
    const [row] = await this.db.withIdentity((tx) => tx.select({ organizationId: socialRoutes.organizationId, socialAccountId: socialRoutes.socialAccountId }).from(socialRoutes).where(and(eq(socialRoutes.externalAccountId, externalAccountId), eq(socialRoutes.active, true))).limit(1));
    return row ?? null;
  }

  /** Desactiva la ruta de una cuenta, solo si es de la empresa del contexto. */
  async release(externalAccountId: string): Promise<void> {
    const organizationId = TenantContext.current().organizationId;
    await this.db.withIdentity((tx) =>
      tx.update(socialRoutes).set({ active: false, updatedAt: new Date() }).where(and(eq(socialRoutes.externalAccountId, externalAccountId), eq(socialRoutes.organizationId, organizationId))),
    );
  }
}

function isUniqueViolation(e: unknown): boolean {
  for (let cur: unknown = e; cur; cur = (cur as { cause?: unknown }).cause) {
    if ((cur as { code?: unknown }).code === '23505') return true;
  }
  return false;
}
