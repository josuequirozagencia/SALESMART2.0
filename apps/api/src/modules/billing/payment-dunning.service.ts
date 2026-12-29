import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lte } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { Database, subscriptions } from '../../db';
import type { AppLogger } from '../../logger';
import { MAIL_PROVIDER, type MailProvider } from '../../mail';
import { TenantContext } from '../../tenant';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { CompaniesService, isPaymentPaused, isReminderDue, OrgDirectoryService, OrgMembersService, paymentPauseAt } from '../organizations';

type SubscriptionRow = typeof subscriptions.$inferSelect;

/** El cobro pendiente que cuenta para la pausa: una suscripción con un cobro que no pasó, o cancelada cuyo periodo pagado ya venció (`markEnded` le pone la fecha). */
export const pendingSince = (s: Pick<SubscriptionRow, 'status' | 'pastDueAt'> | null | undefined): Date | null =>
  s && s.pastDueAt && (s.status === 'past_due' || s.status === 'cancelled') ? s.pastDueAt : null;

/** La fecha y hora de la pausa como se lee en el correo, en la zona de la empresa («lunes, 29 de diciembre de 2026, 10:30»). */
export function pauseWhenText(at: Date, timeZone: string): string {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('es-EC', { timeZone: zone });
  } catch {
    zone = 'America/Guayaquil';
  }
  return new Intl.DateTimeFormat('es-EC', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
}

/**
 * Pago fallido del plan (ADR-103, regla del responsable del 2026-12-26): con un cobro que no pasó, la empresa conserva el acceso 3 días, recibe un correo ese día y un recordatorio el día 2, y luego
 * queda en pausa (la calcula la sesión con `organizations.payment_due_at`). Al pagar, la suscripción vuelve a estar al día, la fecha se quita y la cuenta se reactiva en la petición siguiente.
 * Una suscripción CANCELADA conserva el plan hasta el fin de lo pagado y desde ahí sigue el mismo camino: 3 días de gracia, los dos correos y la pausa, sin borrar nada (regla del responsable del 2026-12-29).
 *  - `sync` deja `organizations.payment_due_at` igual a la suscripción. La llama el aviso de pago después de confirmar su transacción, y la tarea periódica por si eso falló.
 *  - `notices` manda los dos correos, una vez cada uno: la marca se pone bajo bloqueo de la fila y el correo sale DESPUÉS de confirmar. Un fallo del correo solo se registra (no se reintenta:
 *    la pausa no depende del correo).
 */
@Injectable()
export class PaymentDunningService {
  private readonly payUrl: string | null;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
    @Inject(APP_CONFIG) cfg: AppConfig,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {
    this.payUrl = cfg.frontend.baseUrl ? `${cfg.frontend.baseUrl}/settings/billing` : null;
  }

  /** Pone `organizations.payment_due_at` al día con la suscripción de la empresa del contexto. Devuelve si cambió. */
  async sync(now = new Date()): Promise<boolean> {
    await this.markEnded(now);
    const [sub] = await this.db.withTenant((tx) => tx.select({ status: subscriptions.status, pastDueAt: subscriptions.pastDueAt }).from(subscriptions).limit(1));
    const res = await this.companies.setPaymentDue(TenantContext.current().organizationId, pendingSince(sub));
    return res?.changed ?? false;
  }

  /**
   * Una suscripción cancelada cuyo periodo pagado ya venció empieza la gracia: desde el fin de lo pagado o, si la cancelación se supo después, desde que se supo (nadie queda en pausa sin sus 3 días).
   */
  private async markEnded(now: Date): Promise<void> {
    await this.db.withTenant(async (tx) => {
      const [cur] = await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.status, 'cancelled'), isNull(subscriptions.pastDueAt), lte(subscriptions.currentPeriodEnd, now)))
        .for('update')
        .limit(1);
      if (!cur) return;
      const since = cur.updatedAt > cur.currentPeriodEnd ? cur.updatedAt : cur.currentPeriodEnd;
      await tx.update(subscriptions).set({ pastDueAt: since, updatedAt: now }).where(eq(subscriptions.id, cur.id));
      await writeAudit(tx, { entityType: 'subscription', entityId: cur.id, field: 'past_due_at', newValue: since.toISOString(), source: 'automation' });
    });
  }

  /** Manda el correo del día del fallo y el recordatorio del día 2 de la empresa del contexto, si tocan. Devuelve cuántos correos salieron. */
  async notices(now: Date): Promise<number> {
    const [peek] = await this.db.withTenant((tx) => tx.select().from(subscriptions).limit(1));
    const since = pendingSince(peek);
    if (!peek || !since || isPaymentPaused(since, now)) return 0;
    const wantReminder = isReminderDue(since, now);
    if (wantReminder ? peek.reminderAt : peek.failedNoticeAt) return 0;
    // A quién avisar y la zona horaria son datos de identidad: se leen ANTES de la transacción de negocio
    const [{ organizationName, people }, zone] = await Promise.all([this.members.recipientsWithPermission('billing.manage'), this.directory.timeZone()]);
    const stage = await this.db.withTenant(async (tx) => {
      const [cur] = await tx.select().from(subscriptions).where(eq(subscriptions.id, peek.id)).for('update').limit(1);
      if (!cur || pendingSince(cur)?.getTime() !== since.getTime()) return null;
      if (wantReminder) {
        if (cur.reminderAt) return null;
        // Si el correo del día 0 no salió a tiempo, el recordatorio lo reemplaza (no se mandan dos el mismo día)
        await tx.update(subscriptions).set({ reminderAt: now, failedNoticeAt: cur.failedNoticeAt ?? now, updatedAt: now }).where(and(eq(subscriptions.id, cur.id), isNull(subscriptions.reminderAt)));
      } else {
        if (cur.failedNoticeAt) return null;
        await tx.update(subscriptions).set({ failedNoticeAt: now, updatedAt: now }).where(and(eq(subscriptions.id, cur.id), isNull(subscriptions.failedNoticeAt)));
      }
      await writeAudit(tx, { entityType: 'subscription', entityId: cur.id, field: wantReminder ? 'payment_reminder' : 'payment_failed_notice', newValue: { recipients: people.length }, source: 'automation' });
      return wantReminder ? ('reminder' as const) : ('failed' as const);
    });
    if (!stage || !this.mail.available) return 0;
    const pauseWhen = pauseWhenText(paymentPauseAt(since), zone);
    let sent = 0;
    for (const p of people) {
      try {
        await this.mail.sendPaymentFailed({ to: p.email, organizationName, stage, reason: peek.status === 'cancelled' ? 'cancelled' : 'failed', pauseWhen, payUrl: this.payUrl });
        sent++;
      } catch {
        // Sin el correo ni la dirección en el registro
      }
    }
    if (sent < people.length) this.log.warn({ org_id: TenantContext.current().organizationId, stage, failed: people.length - sent, total: people.length }, 'no se pudo enviar el aviso de cobro fallido del plan');
    return sent;
  }
}
