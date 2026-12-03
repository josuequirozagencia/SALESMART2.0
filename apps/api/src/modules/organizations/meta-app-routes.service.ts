import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { Database, metaAppRoutes } from '../../db';
import { TenantContext } from '../../tenant';

/**
 * Dirección propia del webhook de Meta de cada empresa (ADR-80 #2). Tabla de IDENTIDAD: Meta avisa sin sesión y hay que saber de qué empresa es antes de que exista contexto. Solo guarda un
 * identificador opaco (v4 aleatorio): ningún secreto. La empresa de estas operaciones sale siempre de `TenantContext`.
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
