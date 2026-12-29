import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { billingOrders, Database, subscriptions, type TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { PlatformCredentialsReader } from '../platform';
import { PAYMENT_PROVIDER, PAYMENT_SERVICE, PaymentProviderError, type PaymentProvider } from './payment.ports';

const MINUTE_MS = 60_000;
const MAX_WAIT_MS = 24 * 60 * MINUTE_MS;
/** Con este número de intentos fallidos el registro sube a error: hay que cancelarla a mano en la pasarela. */
const ALERT_ATTEMPTS = 6;

/**
 * Detener en la pasarela el cobro automático de una suscripción (ADR-103): la que se reemplazó al subir de plan o al pagar otra, o la actual al bajar de plan. Kunfu Pay puede negarse mientras hay un
 * cobro sin resolver, así que se PIDE en la transacción que lo decide y se cumple después, con reintentos (10 min, 20, 40… hasta uno al día) hasta que la pasarela lo confirme: si no, el cliente
 * seguiría pagando dos planes.
 */
@Injectable()
export class SubscriptionCancelService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** Pide detener el cobro de la suscripción que abrió esta orden. Dentro de la transacción del que llama; repetirlo no cambia nada. */
  async request(tx: TenantTx, orderId: string, now: Date): Promise<void> {
    const [row] = await tx
      .update(billingOrders)
      .set({ cancelRequestedAt: now, cancelNextAt: now, updatedAt: now })
      .where(and(eq(billingOrders.id, orderId), eq(billingOrders.kind, 'plan'), isNull(billingOrders.cancelRequestedAt)))
      .returning({ id: billingOrders.id });
    if (row) await writeAudit(tx, { entityType: 'billing_order', entityId: row.id, field: 'auto_renew', oldValue: true, newValue: false, source: 'api' });
  }

  /** Cumple los pedidos pendientes de la empresa del contexto que ya tocan. Nunca lanza por un fallo de la pasarela: queda para el siguiente intento. Devuelve cuántas se detuvieron. */
  async runDue(now = new Date()): Promise<number> {
    const due = await this.db.withTenant((tx) =>
      tx
        .select({ id: billingOrders.id, ref: billingOrders.providerRef, attempts: billingOrders.cancelAttempts })
        .from(billingOrders)
        .where(and(isNotNull(billingOrders.cancelRequestedAt), isNull(billingOrders.cancelledAt), lte(billingOrders.cancelNextAt, now)))
        .orderBy(asc(billingOrders.cancelNextAt))
        .limit(5),
    );
    let done = 0;
    for (const o of due) {
      try {
        const active = await this.platform.active(PAYMENT_SERVICE);
        if (!active || !o.ref) throw new PaymentProviderError('not_configured', 'Falta la pasarela o la sesión de pago');
        await this.provider.cancelSubscription({ values: active.values }, o.ref);
      } catch (e) {
        await this.failed(o.id, o.attempts + 1, now, e);
        continue;
      }
      await this.stopped(o.id, now);
      done++;
    }
    return done;
  }

  private async stopped(orderId: string, now: Date): Promise<void> {
    await this.db.withTenant(async (tx) => {
      await tx.update(billingOrders).set({ cancelledAt: now, cancelNextAt: null, updatedAt: now }).where(and(eq(billingOrders.id, orderId), isNull(billingOrders.cancelledAt)));
      // Si es la suscripción actual (bajar de plan), ya no se cobra sola: el plan sigue hasta el fin de lo pagado. El aviso de la pasarela llega después y no cambia nada más
      const [sub] = await tx.select().from(subscriptions).where(and(eq(subscriptions.lastOrderId, orderId), sql`${subscriptions.status} IN ('active', 'past_due')`)).for('update').limit(1);
      if (!sub) return;
      await tx.update(subscriptions).set({ status: 'cancelled', updatedAt: now }).where(eq(subscriptions.id, sub.id));
      await writeAudit(tx, { entityType: 'subscription', entityId: sub.id, field: 'status', oldValue: sub.status, newValue: 'cancelled', source: 'api' });
    });
  }

  private async failed(orderId: string, attempts: number, now: Date, e: unknown): Promise<void> {
    const wait = Math.min(10 * MINUTE_MS * 2 ** Math.min(attempts - 1, 10), MAX_WAIT_MS);
    await this.db.withTenant((tx) => tx.update(billingOrders).set({ cancelAttempts: attempts, cancelNextAt: new Date(now.getTime() + wait) }).where(eq(billingOrders.id, orderId)));
    const data = { org_id: TenantContext.current().organizationId, order_id: orderId, attempts, err: e instanceof PaymentProviderError ? e.code : e instanceof Error ? e.name : 'desconocido' };
    if (attempts >= ALERT_ATTEMPTS) this.log.error(data, 'la pasarela sigue sin detener una suscripción reemplazada (riesgo de doble cobro): cancelarla a mano');
    else this.log.warn(data, 'la pasarela no detuvo la suscripción: se reintenta');
  }
}
