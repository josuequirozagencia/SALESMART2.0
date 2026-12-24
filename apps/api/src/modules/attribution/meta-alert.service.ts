import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, gt, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { Database, metaEvents, metaSettings, notificationPreferences, notifications } from '../../db';
import { TenantContext } from '../../tenant';
import { OrgMembersService } from '../organizations';
import { RealtimeService } from '../realtime';
import { CAPI_MAX_AGE_MS } from './capi-sender.service';

/** Un pendiente con más de un día sin salir ya no es espera normal (la mayor ventana de gracia del Purchase son 24 h). */
export const META_STUCK_AFTER_MS = 24 * 60 * 60_000;
/** Aunque se marque como leído, mientras siga el problema se vuelve a recordar como mucho una vez al día. */
const REMIND_EVERY_MS = 24 * 60 * 60_000;
const TYPE = 'meta_events_stuck';

/**
 * Aviso de «eventos a Meta sin salir» (2026-12-23): llega a la campana de quien administra las integraciones (el administrador de la empresa) cuando hay eventos que TODAVÍA se pueden salvar
 * (no han cumplido 7 días) y no están saliendo: fallidos, bloqueados o pendientes de más de un día. Cada persona lo puede apagar. Solo con la conexión con Meta guardada y encendida:
 * apagarla es una decisión, no un problema. La empresa sale SIEMPRE de TenantContext.
 */
@Injectable()
export class MetaAlertService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  /** ¿Quiere esta persona recibir el aviso? Sin fila, sí. */
  async preference(): Promise<{ enabled: boolean }> {
    const userId = TenantContext.current().userId!;
    return this.db.withTenant(async (tx) => {
      const [row] = await tx.select({ on: notificationPreferences.metaEventsAlert }).from(notificationPreferences).where(eq(notificationPreferences.userId, userId)).limit(1);
      return { enabled: row?.on ?? true };
    });
  }

  async setPreference(enabled: boolean, now = new Date()): Promise<{ enabled: boolean }> {
    const userId = TenantContext.current().userId!;
    await this.db.withTenant(async (tx) => {
      await tx
        .insert(notificationPreferences)
        .values({ userId, metaEventsAlert: enabled, updatedAt: now })
        .onConflictDoUpdate({ target: [notificationPreferences.organizationId, notificationPreferences.userId], set: { metaEventsAlert: enabled, updatedAt: now } });
      // Al apagarlo, el que estuviera esperando deja de contar
      if (!enabled) await tx.update(notifications).set({ readAt: now }).where(and(eq(notifications.userId, userId), eq(notifications.type, TYPE), isNull(notifications.readAt)));
    });
    return { enabled };
  }

  /** Una pasada para la empresa del contexto. Devuelve cuántos avisos creó. */
  async alertPass(now = new Date()): Promise<number> {
    const admins = await this.members.withPermission('integrations.manage'); // identidad: se lee ANTES de la transacción de negocio
    const fresh: Array<{ userId: string; notificationId: string; type: string }> = [];
    await this.db.withTenant(async (tx) => {
      const [settings] = await tx.select({ enabled: metaSettings.enabled }).from(metaSettings).limit(1);
      const alive = new Date(now.getTime() - CAPI_MAX_AGE_MS);
      const [stuck] = settings?.enabled
        ? await tx
            .select({ id: metaEvents.id })
            .from(metaEvents)
            .where(
              and(
                gt(metaEvents.createdAt, alive),
                or(
                  inArray(metaEvents.status, ['failed', 'blocked']),
                  and(eq(metaEvents.status, 'pending'), lt(metaEvents.createdAt, new Date(now.getTime() - META_STUCK_AFTER_MS)), or(isNotNull(metaEvents.lastError), lt(metaEvents.sendAfter, new Date(now.getTime() - 60 * 60_000)))),
                ),
              ),
            )
            .limit(1)
        : [];
      if (!stuck) {
        await tx.update(notifications).set({ readAt: now }).where(and(eq(notifications.type, TYPE), isNull(notifications.readAt)));
        return;
      }
      if (admins.length === 0) return;
      const off = await tx.select({ userId: notificationPreferences.userId }).from(notificationPreferences).where(eq(notificationPreferences.metaEventsAlert, false));
      const recent = await tx.select({ userId: notifications.userId }).from(notifications).where(and(eq(notifications.type, TYPE), gt(notifications.createdAt, new Date(now.getTime() - REMIND_EVERY_MS))));
      const skip = new Set([...off, ...recent].map((r) => r.userId));
      const targets = admins.filter((id) => !skip.has(id));
      if (targets.length === 0) return;
      const inserted = await tx.insert(notifications).values(targets.map((userId) => ({ userId, type: TYPE, createdAt: now }))).onConflictDoNothing().returning({ id: notifications.id, userId: notifications.userId });
      fresh.push(...inserted.map((r) => ({ userId: r.userId, notificationId: r.id, type: TYPE })));
    });
    if (fresh.length > 0) this.realtime?.notify(TenantContext.current().organizationId, fresh);
    return fresh.length;
  }
}
