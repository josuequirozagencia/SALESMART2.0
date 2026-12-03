import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { isUuid } from '@sales-smart/shared';
import { Database, metaAppRoutes } from '../../db';
import { TenantContext } from '../../tenant';

/** `last_used_at` se actualiza como mucho una vez por minuto (no una escritura de identidad por aviso). */
const TOUCH_EVERY_MS = 60_000;

/**
 * Dirección propia del webhook de Meta de cada empresa (ADR-80 #2). Tabla de IDENTIDAD: Meta avisa sin sesión y hay que saber de qué empresa es antes de que exista contexto. Solo guarda un
 * identificador opaco (v4 aleatorio): ningún secreto. La empresa sale siempre de `TenantContext`, salvo en `resolve`, que es justamente quien la averigua para un aviso sin sesión.
 */
@Injectable()
export class MetaAppRoutesService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /** La dirección de la empresa del contexto, o null si nunca configuró su app. */
  async current(): Promise<string | null> {
    const org = TenantContext.current().organizationId;
    const [row] = await this.db.withIdentity((tx) => tx.select({ id: metaAppRoutes.id }).from(metaAppRoutes).where(eq(metaAppRoutes.organizationId, org)).limit(1));
    return row?.id ?? null;
  }

  /** De qué empresa es una dirección; null si no existe (o ni siquiera tiene forma de identificador). No filtra por estado: una empresa suspendida guarda sus avisos sin procesarlos (ADR-59). */
  async resolve(routeId: string): Promise<string | null> {
    if (!isUuid(routeId)) return null;
    const [row] = await this.db.withIdentity((tx) => tx.select({ organizationId: metaAppRoutes.organizationId }).from(metaAppRoutes).where(eq(metaAppRoutes.id, routeId)).limit(1));
    return row?.organizationId ?? null;
  }

  /** Anota que a esta dirección le llegó algo auténtico. */
  async touch(routeId: string, now = new Date()): Promise<void> {
    await this.db.withIdentity((tx) =>
      tx
        .update(metaAppRoutes)
        .set({ lastUsedAt: now })
        .where(and(eq(metaAppRoutes.id, routeId), or(isNull(metaAppRoutes.lastUsedAt), lt(metaAppRoutes.lastUsedAt, new Date(now.getTime() - TOUCH_EVERY_MS))))),
    );
  }

  /** La dirección de la empresa, creándola la primera vez. Nunca cambia: la que se pegó en Meta sigue valiendo aunque se quite y se vuelva a configurar la app. */
  async ensure(): Promise<string> {
    const org = TenantContext.current().organizationId;
    // v4: no secuencial ni derivado de la empresa
    await this.db.withIdentity((tx) => tx.insert(metaAppRoutes).values({ id: randomUUID(), organizationId: org }).onConflictDoNothing({ target: metaAppRoutes.organizationId }));
    const id = await this.current();
    if (!id) throw new Error('no se pudo crear la dirección del webhook de la empresa');
    return id;
  }
}
