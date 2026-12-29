import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { billingOrders, Database, paymentEvents, subscriptions, type TenantTx } from '../../db';
import { ForbiddenError, ServiceUnavailableError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { AiCreditsService } from '../ai';
import { writeAudit } from '../audit';
import { BillingService } from './billing.service';
import { PaymentDunningService } from './payment-dunning.service';
import { parseOrderReference, PAYMENT_PROVIDER, PaymentProviderError, PaymentSignatureError, type PaymentEvent, type PaymentProvider, type PaymentProviderKey } from './payment.ports';

type OrderRow = typeof billingOrders.$inferSelect;
type SubscriptionRow = typeof subscriptions.$inferSelect;
const DAY_MS = 86_400_000;
type Outcome = 'applied' | 'ignored' | 'mismatch';
/** Lo que queda por hacer fuera de la transacción del aviso: cancelar en la pasarela la suscripción vieja que la empresa reemplazó al pagar una nueva. */
interface AfterCommit {
  cancelRef: string | null;
}

export interface WebhookResult {
  received: number;
  applied: number;
}

/** El fin del periodo pagado cuando la pasarela no lo dice: un mes o un año desde el pago (mismo día; si no existe, el último del mes). */
export function addPeriod(from: Date, period: 'monthly' | 'yearly'): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  if (period === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * Los avisos de la pasarela (ADR-103). La ÚNICA vía por la que una orden pasa a pagada. PÚBLICA (sin sesión): la credencial es la firma sobre el cuerpo exacto, que comprueba el adaptador.
 *  - La empresa y la orden salen de NUESTRA referencia dentro del aviso (`<empresa>.<orden>`), nunca de la dirección. Una referencia que no corresponde a una orden se ignora (200).
 *  - Cada aviso se aplica una sola vez por empresa (`payment_events`, único por proveedor e id); la orden se bloquea, así dos copias simultáneas del mismo aviso se ponen en fila.
 *  - Un importe o moneda que no coincide con la orden NO se aplica (`mismatch`): queda registrado para que alguien lo revise. Tampoco un aviso que no trae con qué comprobarlo: un pago de créditos
 *    exige importe y moneda; el de un plan, la sesión de pago de la orden o el importe y la moneda.
 *  - Un reembolso, una disputa o un contracargo no cambia nada solo: queda registrado y con una advertencia en el registro, para revisarlo a mano.
 *  - Pago de créditos: la orden y los créditos se confirman juntos. Pago de plan: la orden y la suscripción se confirman juntas y DESPUÉS se asigna el plan (identidad); si eso falla, la respuesta
 *    es 500 y la pasarela repite el aviso, que encuentra el pago ya aplicado y vuelve a intentar solo la asignación.
 *  - Suscripción: un cobro renovado extiende el periodo pagado (hasta la fecha que dice la pasarela); un cobro fallido o una suspensión la deja «pago pendiente»; una cancelación, «cancelada».
 *    Solo cambian la suscripción de esa misma orden. El plan asignado NO se quita aquí: qué pasa con el acceso al vencer sin pago es una decisión aparte (ADR-103).
 *  - Los avisos pueden llegar repetidos y desordenados: un cobro fallido viejo no tapa una renovación posterior (solo cuenta cerca del fin del periodo pagado).
 */
@Injectable()
export class PaymentWebhookService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(AiCreditsService) private readonly credits: AiCreditsService,
    @Inject(PaymentDunningService) private readonly dunning: PaymentDunningService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async receive(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>, requestId?: string): Promise<WebhookResult> {
    const creds = await this.billing.credentials();
    if (!creds) throw new ServiceUnavailableError('WEBHOOK_NOT_CONFIGURED', 'Los avisos de pago aún no están configurados en la plataforma');
    let events: PaymentEvent[];
    try {
      events = this.provider.parseWebhook(creds, rawBody, headers);
    } catch (e) {
      if (e instanceof PaymentSignatureError) throw new ForbiddenError('WEBHOOK_REJECTED', 'No se pudo verificar el origen del aviso');
      throw e;
    }
    let applied = 0;
    for (const event of events) {
      const ref = parseOrderReference(event.reference);
      if (event.type === 'payment.reversed') this.log.warn({ event_id: event.eventId, order_id: ref?.orderId ?? null, ...(ref ? { org_id: ref.organizationId } : {}) }, 'reembolso, disputa o contracargo en la pasarela: revisar a mano los créditos o el plan');
      if (!ref) {
        this.log.info({ event_type: event.type }, 'aviso de pago sin una referencia nuestra: se ignora');
        continue;
      }
      const ctx = { organizationId: ref.organizationId, ...(requestId ? { requestId } : {}) };
      const outcome = await TenantContext.run(ctx, () => this.apply(event, ref.orderId));
      if (outcome === 'applied') applied += 1;
    }
    return { received: events.length, applied };
  }

  /** Aplica un aviso a su orden (en el contexto de su empresa). Devuelve qué pasó, o null si la orden no existe. */
  private async apply(event: PaymentEvent, orderId: string): Promise<Outcome | null> {
    const welcome = event.type === 'checkout.paid' || event.type === 'subscription.renewed' ? await this.credits.welcomeCredits() : 0;
    const provider = this.provider.key as PaymentProviderKey;
    const after: AfterCommit = { cancelRef: null };
    const res = await this.db.withTenant(async (tx) => {
      const [order] = await tx.select().from(billingOrders).where(eq(billingOrders.id, orderId)).for('update').limit(1);
      if (!order) return null;
      const [seen] = await tx
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(eq(paymentEvents.provider, provider), eq(paymentEvents.eventId, event.eventId)))
        .limit(1);
      if (seen) return { outcome: 'duplicate' as const, order };
      const outcome = await this.effect(tx, order, event, welcome, after);
      await tx.insert(paymentEvents).values({ provider, eventId: event.eventId, type: event.type, orderId: order.id, outcome, receivedAt: new Date() });
      return { outcome, order };
    });
    if (!res) {
      this.log.info({ event_type: event.type }, 'aviso de pago de una orden que no existe: se ignora');
      return null;
    }
    if (res.outcome === 'mismatch') this.log.warn({ order_id: res.order.id, event_type: event.type }, 'aviso de pago con importe, moneda o cobro distinto al de la orden: no se aplicó');
    // Un plan pagado (también al repetirse el aviso) termina de asignarse fuera de la transacción del pago
    if (res.order.kind === 'plan') {
      await this.billing.ensurePlanApplied();
      // El cobro pendiente vive también en la empresa (identidad): se pone al día ya confirmado el aviso. Si falla, lo arregla la tarea periódica.
      try {
        await this.dunning.sync();
      } catch (e) {
        this.log.warn({ order_id: res.order.id, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo poner al día el cobro pendiente de la empresa');
      }
      if (after.cancelRef) await this.cancelOld(after.cancelRef, res.order.id);
    }
    return res.outcome === 'duplicate' ? 'ignored' : res.outcome;
  }

  /** Cancela en la pasarela la suscripción vieja (con un cobro pendiente) que la empresa reemplazó al pagar otra, para que no se le cobre dos veces. Un fallo se registra para revisarlo a mano. */
  private async cancelOld(subscriptionRef: string, orderId: string): Promise<void> {
    try {
      const creds = await this.billing.credentials();
      if (creds) await this.provider.cancelSubscription(creds, subscriptionRef);
    } catch (e) {
      this.log.warn({ order_id: orderId, err: e instanceof PaymentProviderError ? e.code : e instanceof Error ? e.name : 'desconocido' }, 'no se pudo cancelar en la pasarela la suscripción anterior (riesgo de doble cobro): cancelarla a mano');
    }
  }

  private async effect(tx: TenantTx, order: OrderRow, event: PaymentEvent, welcome: number, after: AfterCommit): Promise<Outcome> {
    switch (event.type) {
      case 'checkout.paid':
        return this.paid(tx, order, event, welcome, after);
      case 'checkout.failed':
      case 'checkout.expired': {
        if (order.status !== 'pending') return 'ignored';
        const status = event.type === 'checkout.failed' ? 'failed' : 'expired';
        await tx
          .update(billingOrders)
          .set({ status, failureReason: event.type === 'checkout.failed' ? 'La pasarela no aprobó el pago' : 'La página de pago venció', updatedAt: new Date() })
          .where(eq(billingOrders.id, order.id));
        await writeAudit(tx, { entityType: 'billing_order', entityId: order.id, field: 'status', oldValue: order.status, newValue: status, source: 'api' });
        return 'applied';
      }
      case 'subscription.renewed':
        return this.renewed(tx, order, event, welcome, after);
      case 'subscription.past_due':
      case 'subscription.cancelled':
        return this.subscriptionStatus(tx, order, event);
      default:
        return 'ignored';
    }
  }

  /** La suscripción de ESTA orden (bloqueada), o null si la empresa ya tiene otra (compró otra después) o no la tiene. */
  private async ownSubscription(tx: TenantTx, order: OrderRow, event: PaymentEvent): Promise<SubscriptionRow | null> {
    if (order.kind !== 'plan') return null;
    const [cur] = await tx.select().from(subscriptions).for('update').limit(1);
    if (!cur || cur.lastOrderId !== order.id) return null;
    if (event.subscriptionRef && cur.providerSubscriptionId && event.subscriptionRef !== cur.providerSubscriptionId) return null;
    return cur;
  }

  /** Un cobro de la suscripción que salió bien: el primero (si llega antes que la activación) o una renovación. */
  private async renewed(tx: TenantTx, order: OrderRow, event: PaymentEvent, welcome: number, after: AfterCommit): Promise<Outcome> {
    if (order.kind !== 'plan') return 'ignored';
    if (order.status !== 'paid') return this.paid(tx, order, event, welcome, after);
    const cur = await this.ownSubscription(tx, order, event);
    if (!cur) return 'ignored';
    let end = event.periodEnd;
    if (!end) {
      // Sin fecha: el primer cobro (el mismo que activó el pago) no extiende; uno posterior suma un periodo al pagado
      if (order.paidAt && event.occurredAt.getTime() - order.paidAt.getTime() < 2 * DAY_MS) return 'ignored';
      const from = cur.currentPeriodEnd > event.occurredAt ? cur.currentPeriodEnd : event.occurredAt;
      end = addPeriod(from, order.billingPeriod === 'yearly' ? 'yearly' : 'monthly');
    }
    if (end <= cur.currentPeriodEnd && cur.status !== 'past_due') return 'ignored';
    const status = cur.status === 'cancelled' ? 'cancelled' : 'active';
    const newEnd = end > cur.currentPeriodEnd ? end : cur.currentPeriodEnd;
    await tx
      .update(subscriptions)
      // Al día otra vez: se quita el cobro pendiente y sus avisos (la cuenta se reactiva sola). Un pago tardío de una suscripción cancelada paga ese periodo, pero no la vuelve a encender
      .set({ status, currentPeriodEnd: newEnd, providerSubscriptionId: cur.providerSubscriptionId ?? event.subscriptionRef, pastDueAt: null, failedNoticeAt: null, reminderAt: null, updatedAt: new Date() })
      .where(eq(subscriptions.id, cur.id));
    await writeAudit(tx, { entityType: 'subscription', entityId: cur.id, field: 'current_period_end', oldValue: cur.currentPeriodEnd.toISOString(), newValue: newEnd.toISOString(), source: 'api' });
    if (cur.status !== status) await writeAudit(tx, { entityType: 'subscription', entityId: cur.id, field: 'status', oldValue: cur.status, newValue: status, source: 'api' });
    return 'applied';
  }

  /** Un cobro fallido o una suspensión (pago pendiente) o una cancelación. */
  private async subscriptionStatus(tx: TenantTx, order: OrderRow, event: PaymentEvent): Promise<Outcome> {
    const cur = await this.ownSubscription(tx, order, event);
    if (!cur) return 'ignored';
    const next = event.type === 'subscription.cancelled' ? 'cancelled' : 'past_due';
    if (cur.status === next || cur.status === 'cancelled') return 'ignored';
    // Un cobro fallido cuenta solo cerca del fin del periodo pagado: si llega tarde, después de una renovación que ya extendió el periodo, se ignora
    if (next === 'past_due' && event.occurredAt.getTime() < cur.currentPeriodEnd.getTime() - 3 * DAY_MS) return 'ignored';
    // Un cobro que no pasó empieza la gracia de 3 días (ADR-103); una cancelación conserva el cobro pendiente que hubiera (la pausa sigue hasta pagar)
    const pastDueAt = next === 'past_due' ? (cur.pastDueAt ?? (event.occurredAt.getTime() < Date.now() ? event.occurredAt : new Date())) : cur.pastDueAt;
    await tx.update(subscriptions).set({ status: next, pastDueAt, updatedAt: new Date() }).where(eq(subscriptions.id, cur.id));
    await writeAudit(tx, { entityType: 'subscription', entityId: cur.id, field: 'status', oldValue: cur.status, newValue: next, source: 'api' });
    return 'applied';
  }

  private async paid(tx: TenantTx, order: OrderRow, event: PaymentEvent, welcome: number, after: AfterCommit): Promise<Outcome> {
    if (order.status === 'paid') return 'ignored';
    const amountOk = event.amount === null || Number(event.amount).toFixed(2) === Number(order.amount).toFixed(2);
    const currencyOk = event.currency === null || event.currency === order.currency;
    const refOk = event.providerRef === null || order.providerRef === null || event.providerRef === order.providerRef;
    // Sin con qué comprobarlo no se entrega nada: el importe y la moneda, o (solo un plan) la sesión de pago de esta misma orden
    const priceProven = event.amount !== null && event.currency !== null;
    const sessionProven = event.providerRef !== null && order.providerRef !== null;
    if (!amountOk || !currencyOk || !refOk || !(priceProven || (order.kind === 'plan' && sessionProven))) return 'mismatch';
    const paidAt = event.occurredAt;
    await tx.update(billingOrders).set({ status: 'paid', paidAt, failureReason: null, updatedAt: new Date() }).where(eq(billingOrders.id, order.id));
    await writeAudit(tx, { entityType: 'billing_order', entityId: order.id, field: 'status', oldValue: order.status, newValue: 'paid', source: 'api' });
    if (order.kind === 'credits') {
      await this.credits.addPurchaseInTx(tx, { credits: order.credits ?? 0, ref: `Compra: ${order.itemName}`, idempotencyKey: `order:${order.id}`, welcome });
      return 'applied';
    }
    const periodEnd = event.periodEnd && event.periodEnd > paidAt ? event.periodEnd : addPeriod(paidAt, order.billingPeriod === 'yearly' ? 'yearly' : 'monthly');
    const values = { planId: order.planId!, status: 'active', currentPeriodEnd: periodEnd, provider: order.provider, providerSubscriptionId: event.subscriptionRef, lastOrderId: order.id, planAppliedAt: null, pastDueAt: null, failedNoticeAt: null, reminderAt: null, updatedAt: new Date() };
    const [cur] = await tx.select().from(subscriptions).for('update').limit(1);
    // La suscripción que esta reemplaza (p. ej., la del cobro que no pasó) se cancela en la pasarela después de confirmar, para que no se vuelva a cobrar
    if (cur && cur.lastOrderId !== order.id && cur.status !== 'cancelled' && (!cur.providerSubscriptionId || cur.providerSubscriptionId !== event.subscriptionRef)) {
      // La pasarela cancela por la sesión de pago de la orden que la abrió, no por el id de la suscripción
      const [old] = await tx.select({ ref: billingOrders.providerRef }).from(billingOrders).where(eq(billingOrders.id, cur.lastOrderId)).limit(1);
      after.cancelRef = old?.ref ?? null;
      if (!old?.ref) this.log.warn({ order_id: order.id }, 'la suscripción anterior no tiene sesión de pago guardada (riesgo de doble cobro): cancelarla a mano');
    }
    if (cur) await tx.update(subscriptions).set(values).where(eq(subscriptions.id, cur.id));
    else await tx.insert(subscriptions).values({ ...values, createdAt: new Date() });
    return 'applied';
  }
}
