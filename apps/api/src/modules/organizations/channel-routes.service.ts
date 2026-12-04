import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { channelRoutes, Database, organizations, qrRoutes, socialRoutes } from '../../db';
import { operatingOrg } from './operating';

export interface ChannelRoute {
  organizationId: string;
  channelAccountId: string;
}

/**
 * Rutas de los números de WhatsApp (M5.1, ADR-50). Es una tabla de IDENTIDAD porque el webhook de Meta llega sin sesión: antes de saber de qué empresa es el
 * mensaje hay que buscar su `phone_number_id`. Un número solo puede estar activo en UNA empresa. Sin DELETE: desconectar desactiva la ruta.
 */
@Injectable()
export class ChannelRoutesService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /**
   * Reclama el número para una conexión de una empresa. Falla (false) si lo tiene activo OTRA empresa; si es de la misma empresa o estaba desactivado,
   * lo apunta a la conexión dada. Idempotente.
   */
  async claim(phoneNumberId: string, organizationId: string, channelAccountId: string): Promise<boolean> {
    return this.db.withIdentity(async (tx) => {
      const [cur] = await tx.select().from(channelRoutes).where(eq(channelRoutes.phoneNumberId, phoneNumberId)).for('update').limit(1);
      if (!cur) {
        const inserted = await tx.insert(channelRoutes).values({ phoneNumberId, organizationId, channelAccountId, active: true }).onConflictDoNothing().returning({ id: channelRoutes.phoneNumberId });
        return inserted.length > 0; // dos reclamos simultáneos: gana uno
      }
      if (cur.active && cur.organizationId !== organizationId) return false;
      await tx.update(channelRoutes).set({ organizationId, channelAccountId, active: true, updatedAt: new Date() }).where(eq(channelRoutes.phoneNumberId, phoneNumberId));
      return true;
    });
  }

  /** Desactiva la ruta de un número, solo si pertenece a esa empresa. */
  async release(phoneNumberId: string, organizationId: string): Promise<void> {
    await this.db.withIdentity((tx) =>
      tx.update(channelRoutes).set({ active: false, updatedAt: new Date() }).where(and(eq(channelRoutes.phoneNumberId, phoneNumberId), eq(channelRoutes.organizationId, organizationId))),
    );
  }

  /** Empresas que tienen (o tuvieron) algún número: la tarea que procesa los avisos del webhook solo recorre estas, no todas las empresas. */
  async organizationIds(): Promise<string[]> {
    // Las de WhatsApp oficial (números de Meta), WhatsApp por QR (M9.6) y las cuentas conectadas por Zernio (ADR-82): los avisos de todas los procesa la misma tarea
    // Solo las que están operando: una empresa suspendida o eliminada deja de procesar y de enviar (ADR-59 #4); sus avisos quedan guardados sin procesar
    const [meta, qr, social] = await this.db.withIdentity((tx) =>
      Promise.all([
        tx.selectDistinct({ id: channelRoutes.organizationId }).from(channelRoutes).innerJoin(organizations, eq(organizations.id, channelRoutes.organizationId)).where(operatingOrg()),
        tx.selectDistinct({ id: qrRoutes.organizationId }).from(qrRoutes).innerJoin(organizations, eq(organizations.id, qrRoutes.organizationId)).where(operatingOrg()),
        // Aunque una cuenta ya se haya desconectado, lo que llegó antes se sigue procesando
        tx.selectDistinct({ id: socialRoutes.organizationId }).from(socialRoutes).innerJoin(organizations, eq(organizations.id, socialRoutes.organizationId)).where(operatingOrg()),
      ]),
    );
    return [...new Set([...meta, ...qr, ...social].map((r) => r.id))];
  }

  /** La empresa y la conexión de un número activo; null si no existe o está desactivado (no se distingue la causa). */
  async resolve(phoneNumberId: string): Promise<ChannelRoute | null> {
    const [row] = await this.db.withIdentity((tx) => tx.select().from(channelRoutes).where(and(eq(channelRoutes.phoneNumberId, phoneNumberId), eq(channelRoutes.active, true))).limit(1));
    return row ? { organizationId: row.organizationId, channelAccountId: row.channelAccountId } : null;
  }
}
