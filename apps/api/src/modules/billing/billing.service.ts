import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, gt } from 'drizzle-orm';
import { billingOrders, Database, subscriptions, type TenantTx } from '../../db';
import { AppError, ConflictError, ServiceUnavailableError, TooManyAttemptsError } from '../../errors';
import type { AppConfig } from '../../config';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { CompaniesService, OrgDirectoryService, PlanLimitsService, PlansService, type PlanForSale, type PlanUsage } from '../organizations';
import { CreditPacksService, PaymentProductsService, PlatformCredentialsReader, type PublicCreditPackView } from '../platform';
import { orderReference, PAYMENT_PROVIDER, PaymentProviderError, type PaymentCredentials, type PaymentProvider, type PaymentProviderKey, type ProviderProduct } from './payment.ports';

/** El servicio de «Proveedores» de la pasarela (ADR-103). */
export const PAYMENT_SERVICE = 'payments';
/** Compras nuevas que una empresa puede abrir en 10 minutos: cada una abre un cobro en la pasarela, y así una cuenta no la inunda. Se cuenta en la base (vale para todas las instancias). */
export const CHECKOUT_LIMIT = 20;
const CHECKOUT_WINDOW_MS = 10 * 60_000;
/** Cuántas compras recientes se muestran en «Plan y pagos». */
const RECENT_ORDERS = 10;

type OrderRow = typeof billingOrders.$inferSelect;
type SubscriptionRow = typeof subscriptions.$inferSelect;

export interface OrderView {
  id: string;
  kind: 'plan' | 'credits';
  item_name: string;
  credits: number | null;
  billing_period: 'monthly' | 'yearly' | null;
  amount: string;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  /** La página de pago: solo mientras la orden espera el pago. */
  checkout_url: string | null;
  failure_reason: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface SubscriptionView {
  plan_id: string;
  status: 'active' | 'past_due' | 'cancelled' | 'expired';
  current_period_end: string;
  plan_applied: boolean;
}

export interface BillingOverview {
  /** ¿Se puede pagar en línea ahora? (hay pasarela y está configurada en «Proveedores»). */
  payments_available: boolean;
  plan: { id: string; name: string } | null;
  /** Lo que la empresa usa y lo que incluye su plan (`max` nulo = sin límite). */
  usage: PlanUsage;
  subscription: SubscriptionView | null;
  plans: PlanForSale[];
  credit_packs: PublicCreditPackView[];
  orders: OrderView[];
}

export type CheckoutItem = { item: 'plan'; plan_id: string } | { item: 'credits'; credit_pack_id: string };

const orderView = (o: OrderRow): OrderView => ({
  id: o.id,
  kind: o.kind as OrderView['kind'],
  item_name: o.itemName,
  credits: o.credits,
  billing_period: (o.billingPeriod as OrderView['billing_period']) ?? null,
  amount: o.amount,
  currency: o.currency,
  status: o.status as OrderView['status'],
  checkout_url: o.status === 'pending' ? o.checkoutUrl : null,
  failure_reason: o.failureReason,
  created_at: o.createdAt.toISOString(),
  paid_at: o.paidAt?.toISOString() ?? null,
});

const subscriptionView = (s: SubscriptionRow): SubscriptionView => ({ plan_id: s.planId, status: s.status as SubscriptionView['status'], current_period_end: s.currentPeriodEnd.toISOString(), plan_applied: s.planAppliedAt !== null });

/** ¿El error es un choque con un índice único? (PostgreSQL 23505, en el error o en su causa). */
function uniqueViolation(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    if ((cur as { code?: string }).code === '23505') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Mismo producto: una llave de idempotencia repetida con otro producto es un error del cliente. */
const sameItem = (o: OrderRow, item: CheckoutItem): boolean => (item.item === 'plan' ? o.kind === 'plan' && o.planId === item.plan_id : o.kind === 'credits' && o.creditPackId === item.credit_pack_id);

/**
 * El cobro en línea de una empresa (ADR-103): ver «Plan y pagos» y pagar un plan o un paquete de créditos en la página de la pasarela. Nada se activa aquí: solo el aviso firmado de la pasarela
 * (`PaymentWebhookService`) marca una orden pagada. Los datos de tarjeta nunca pasan por nuestro servidor.
 *  - Precio, nombre y créditos se COPIAN a la orden al crearla (cambiar el catálogo no reescribe lo vendido).
 *  - La llave de idempotencia es obligatoria: un doble clic devuelve la misma orden y la misma página de pago.
 *  - La pasarela se llama FUERA de la transacción (no se tiene una transacción abierta esperando a un tercero).
 */
@Injectable()
export class BillingService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(PlansService) private readonly plans: PlansService,
    @Inject(CreditPacksService) private readonly packs: CreditPacksService,
    @Inject(PaymentProductsService) private readonly products: PaymentProductsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(PlanLimitsService) private readonly planLimits: PlanLimitsService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** Las credenciales de la pasarela en uso, o null si no hay pasarela (adaptador `none` o nada guardado en «Proveedores»). */
  async credentials(): Promise<PaymentCredentials | null> {
    if (this.provider.key === 'none') return null;
    const active = await this.platform.active(PAYMENT_SERVICE);
    return active ? { values: active.values } : null;
  }

  /** ¿Esta empresa puede comprar en línea? Con `PAYMENT_TEST_ORG_IDS`, solo las de la prueba (los avisos de pagos ya hechos se aplican igual). */
  private openForOrg(): boolean {
    const only = this.cfg.channels.paymentTestOrgIds;
    return only.length === 0 || only.includes(TenantContext.current().organizationId.toLowerCase());
  }

  async overview(): Promise<BillingOverview> {
    // Si un pago confirmado aún no dejó el plan asignado (falló ese paso), se reintenta aquí
    await this.ensurePlanApplied();
    const [creds, plan, plans, packs, usage] = await Promise.all([this.credentials(), this.directory.currentPlan(), this.plans.forSale(), this.packs.activeForClients(), this.planLimits.usage()]);
    const { sub, orders } = await this.db.withTenant(async (tx) => {
      const [s] = await tx.select().from(subscriptions).limit(1);
      const o = await tx.select().from(billingOrders).orderBy(desc(billingOrders.createdAt), desc(billingOrders.id)).limit(RECENT_ORDERS);
      return { sub: s ?? null, orders: o };
    });
    const open = this.openForOrg();
    return { payments_available: open && creds !== null, plan, usage, subscription: sub ? subscriptionView(sub) : null, plans: open ? plans : [], credit_packs: open ? packs : [], orders: orders.map(orderView) };
  }

  /**
   * Crea (o devuelve, con la misma llave) la orden y su página de pago. 503 `PAYMENTS_UNAVAILABLE` sin pasarela; 404 `ITEM_NOT_FOUND` con un plan o paquete que no se vende; 409
   * `IDEMPOTENCY_MISMATCH` con la llave de otra compra; 409 `ALREADY_SUBSCRIBED` si ese plan ya está pagado y vigente; 429 con demasiadas compras en 10 minutos; 502 `PAYMENT_PROVIDER_ERROR` si la pasarela no crea el cobro.
   */
  async checkout(item: CheckoutItem, idempotencyKey: string): Promise<{ order: OrderView; replayed: boolean }> {
    const creds = await this.credentials();
    const base = this.cfg.frontend.baseUrl;
    if (!creds || !base || !this.openForOrg()) throw new ServiceUnavailableError('PAYMENTS_UNAVAILABLE', 'El pago en línea aún no está disponible. Escríbenos para activar tu plan');
    const product = await this.product(item);
    const userId = TenantContext.current().userId ?? null;
    const now = new Date();
    const create = () => this.db.withTenant(async (tx) => {
      const [prior] = await tx.select().from(billingOrders).where(eq(billingOrders.idempotencyKey, idempotencyKey)).limit(1);
      if (prior) {
        if (!sameItem(prior, item) || prior.createdBy !== userId) throw new ConflictError('IDEMPOTENCY_MISMATCH', 'Esa llave ya se usó con otra compra');
        return { order: prior, replayed: true };
      }
      if (product.kind === 'plan') {
        const [s] = await tx.select().from(subscriptions).limit(1);
        // Un plan pagado y vigente se cobra solo cada periodo: otra compra abriría un segundo cobro recurrente en la pasarela. Cambiar de plan, por ahora, a mano (ADR-103)
        if (s && s.status === 'active' && s.currentPeriodEnd > now) {
          throw new ConflictError('ALREADY_SUBSCRIBED', s.planId === product.plan.id ? 'Ese plan ya está pagado y vigente' : 'Ya tienes un plan pagado y vigente. Para cambiarlo, escríbenos');
        }
      }
      const [recent] = await tx.select({ n: count() }).from(billingOrders).where(gt(billingOrders.createdAt, new Date(now.getTime() - CHECKOUT_WINDOW_MS)));
      if ((recent?.n ?? 0) >= CHECKOUT_LIMIT) throw new TooManyAttemptsError(CHECKOUT_WINDOW_MS / 1000);
      const values: Omit<typeof billingOrders.$inferInsert, 'provider' | 'idempotencyKey'> =
        product.kind === 'plan'
          ? { kind: 'plan', planId: product.plan.id, itemName: product.plan.name, billingPeriod: product.plan.billing_period, amount: product.plan.price_amount, currency: product.plan.currency }
          : { kind: 'credits', creditPackId: product.pack.id, itemName: product.pack.name, credits: product.pack.credits, amount: product.pack.price_amount, currency: product.pack.currency };
      const [row] = await tx
        .insert(billingOrders)
        .values({ ...values, provider: this.provider.key as PaymentProviderKey, idempotencyKey, createdBy: userId, createdAt: now, updatedAt: now })
        .returning();
      await writeAudit(tx, { entityType: 'billing_order', entityId: row!.id, newValue: { kind: row!.kind, item_name: row!.itemName, amount: row!.amount, currency: row!.currency } });
      return { order: row!, replayed: false };
    });
    let created: { order: OrderRow; replayed: boolean };
    try {
      created = await create();
    } catch (e) {
      // Dos peticiones a la vez con la misma llave: la segunda choca con el índice único y, al repetir, encuentra la orden de la primera
      if (uniqueViolation(e)) created = await create();
      else throw e;
    }
    const { order, replayed } = created;
    // La misma llave devuelve la misma página mientras la orden espera el pago
    if (order.status !== 'pending' || order.checkoutUrl) return { order: orderView(order), replayed };
    return { order: orderView(await this.openCheckout(order, creds, base)), replayed };
  }

  /**
   * Asigna a la empresa el plan de su suscripción pagada si aún no quedó asignado (ADR-103). El plan vive en identidad, así que va DESPUÉS de confirmar el pago: si este paso falla, lo reintenta el
   * siguiente aviso de la pasarela o la siguiente vez que se abre «Plan y pagos». Idempotente.
   */
  async ensurePlanApplied(now = new Date()): Promise<boolean> {
    const [sub] = await this.db.withTenant((tx) => tx.select().from(subscriptions).limit(1));
    if (!sub || sub.planAppliedAt || sub.status !== 'active' || sub.currentPeriodEnd <= now) return false;
    const organizationId = TenantContext.current().organizationId;
    const res = await this.companies.applyPaidPlan(organizationId, sub.planId);
    if (!res.applied) {
      this.log.warn({ org_id: organizationId, subscription_id: sub.id }, 'el plan pagado no se pudo asignar (empresa eliminada o plan archivado)');
      return false;
    }
    await this.db.withTenant(async (tx) => {
      const [upd] = await tx
        .update(subscriptions)
        .set({ planAppliedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.planId, sub.planId)))
        .returning({ id: subscriptions.id });
      if (upd) await writeAudit(tx, { entityType: 'subscription', entityId: sub.id, field: 'plan_id', oldValue: res.from, newValue: sub.planId, source: 'api' });
    });
    return true;
  }

  private async product(item: CheckoutItem): Promise<{ kind: 'plan'; plan: PlanForSale } | { kind: 'credits'; pack: PublicCreditPackView }> {
    if (item.item === 'plan') {
      const plan = await this.plans.saleItem(item.plan_id);
      if (plan) return { kind: 'plan', plan };
    } else {
      const pack = await this.packs.activeById(item.credit_pack_id);
      if (pack) return { kind: 'credits', pack };
    }
    throw new AppError(404, 'ITEM_NOT_FOUND', 'Ese plan o paquete no está a la venta');
  }

  /**
   * El producto de la pasarela para el plan de esta orden y su precio: se crea la primera vez y se guarda (plataforma). La llave sale del plan y de su nombre, importe, moneda y periodo, así que
   * cambiar el precio crea otro producto y repetir no crea dos (la pasarela recibe la misma llave de idempotencia).
   */
  private async subscriptionProduct(order: OrderRow, creds: PaymentCredentials): Promise<ProviderProduct> {
    const provider = this.provider.key as PaymentProviderKey;
    const planId = order.planId!;
    const amount = Number(order.amount).toFixed(2);
    const interval = order.billingPeriod === 'yearly' ? ('year' as const) : ('month' as const);
    const priceKey = createHash('sha256').update(`${planId}|${order.itemName}|${amount}|${order.currency}|${interval}`).digest('hex').slice(0, 32);
    const known = await this.products.find(provider, planId, priceKey);
    if (known) return known;
    const created = await this.provider.createSubscriptionProduct(creds, { key: `${planId}-${priceKey}`, name: `Sales Smart · ${order.itemName}`, amount, currency: order.currency, interval });
    return this.products.save(provider, planId, priceKey, created);
  }

  /** Pide la página de pago a la pasarela (fuera de la transacción) y la guarda en la orden. Si la pasarela falla, la orden queda `failed` con el motivo y la respuesta es 502. */
  private async openCheckout(order: OrderRow, creds: PaymentCredentials, base: string): Promise<OrderRow> {
    const organizationId = TenantContext.current().organizationId;
    let result: { providerRef: string; checkoutUrl: string };
    try {
      const product = order.kind === 'plan' && this.provider.needsSubscriptionProduct ? await this.subscriptionProduct(order, creds) : null;
      result = await this.provider.createCheckout(creds, {
        ...(product ? { product } : {}),
        reference: orderReference(organizationId, order.id),
        mode: order.kind === 'plan' ? 'subscription' : 'payment',
        amount: Number(order.amount).toFixed(2),
        currency: order.currency,
        description: order.kind === 'plan' ? `Plan ${order.itemName}` : `${order.itemName} (${order.credits ?? 0} créditos IA)`,
        ...(order.kind === 'plan' ? { interval: order.billingPeriod === 'yearly' ? ('year' as const) : ('month' as const) } : {}),
        successUrl: `${base}/settings/billing?pago=listo`,
        cancelUrl: `${base}/settings/billing?pago=cancelado`,
      });
    } catch (e) {
      const reason = e instanceof PaymentProviderError ? e.message : 'La pasarela no respondió';
      this.log.warn({ org_id: organizationId, order_id: order.id, err: e instanceof Error ? e.message : 'desconocido' }, 'la pasarela no creó el cobro');
      await this.db.withTenant((tx) => tx.update(billingOrders).set({ status: 'failed', failureReason: reason.slice(0, 200), updatedAt: new Date() }).where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, 'pending'))));
      throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'La pasarela de pago no respondió. Intenta de nuevo en unos minutos');
    }
    if (!/^https:\/\//i.test(result.checkoutUrl) || result.checkoutUrl.length > 2000 || result.providerRef.length > 200) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'La pasarela devolvió una respuesta que no se pudo usar');
    return this.db.withTenant(async (tx: TenantTx) => {
      const [upd] = await tx
        .update(billingOrders)
        .set({ providerRef: result.providerRef, checkoutUrl: result.checkoutUrl, updatedAt: new Date() })
        .where(and(eq(billingOrders.id, order.id), eq(billingOrders.status, 'pending')))
        .returning();
      // Si a la vez otra petición con la misma llave ya guardó su página, se devuelve la orden como está
      if (upd) return upd;
      const [cur] = await tx.select().from(billingOrders).where(eq(billingOrders.id, order.id)).limit(1);
      return cur!;
    });
  }
}
