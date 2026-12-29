import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  PaymentProviderError,
  PaymentSignatureError,
  type CheckoutInput,
  type CheckoutResult,
  type PaymentCredentials,
  type PaymentEvent,
  type PaymentEventType,
  type PaymentProvider,
  type ProviderProduct,
  type SubscriptionProductInput,
} from './payment.ports';

const DEFAULT_BASE = 'https://api.kunfupay.com';
const DEFAULT_TIMEOUT_MS = 15_000;
/** Cabecera de la firma de Kunfu Pay: `sha256=<hex>`, HMAC-SHA256 del cuerpo exacto con el secreto del webhook. */
export const KUNFUPAY_SIGNATURE_HEADER = 'x-webhook-signature';
/** Nuestra referencia también va en `metadata`, por si la pasarela no devuelve `externalReference` en algún aviso. */
const META_REF = 'sales_smart_reference';
/** Monedas que acepta cada camino de Kunfu Pay: el link de pago simple solo EUR y USD; los productos de suscripción también GBP. */
const PAYMENT_CURRENCIES = new Set(['EUR', 'USD']);
const SUBSCRIPTION_CURRENCIES = new Set(['EUR', 'USD', 'GBP']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? v : null);
const money = (v: unknown): string | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,9}(\.\d{1,4})?$/.test(v) ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100_000_000 ? n.toFixed(2) : null;
};
const currency = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null);
const MIN_DATE = Date.UTC(2020, 0, 1);
const MAX_DATE = Date.UTC(2100, 0, 1);
/** Las fechas de Kunfu Pay llegan en milisegundos Unix (si llegaran en segundos, también se entienden). Una fecha absurda es null: nunca decide un periodo pagado. */
const msDate = (v: unknown): Date | null => {
  const raw = typeof v === 'number' ? v : typeof v === 'string' && /^\d{10,14}$/.test(v) ? Number(v) : Number.NaN;
  const n = raw < 100_000_000_000 ? raw * 1000 : raw;
  return Number.isFinite(n) && n >= MIN_DATE && n <= MAX_DATE ? new Date(n) : null;
};

/** La dirección de la API, de «Proveedores» (opcional, por si el entorno de pruebas usa otra): solo https y un dominio de Kunfu Pay. */
export function kunfuBaseUrl(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (v === '') return DEFAULT_BASE;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new PaymentProviderError('not_configured', 'La dirección de la API de Kunfu Pay no es válida');
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !(host === 'kunfupay.com' || host.endsWith('.kunfupay.com'))) {
    throw new PaymentProviderError('not_configured', 'La dirección de la API debe ser https y de kunfupay.com');
  }
  return `https://${host}`;
}

/** La página de pago devuelta: https de un dominio de Kunfu Pay (no se lleva a la empresa a otro sitio). */
const checkoutUrlOk = (v: string): boolean => {
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    return u.protocol === 'https:' && (host === 'kunfupay.com' || host.endsWith('.kunfupay.com')) && v.length <= 2000;
  } catch {
    return false;
  }
};

/** Un reembolso, una disputa o un contracargo, se llame como se llame el aviso: se registra para revisarlo a mano. */
const REVERSAL_RE = /refund|dispute|chargeback/i;
/** Un aviso de Kunfu Pay que entendemos, y qué significa para nosotros. Los pagos de productos sueltos no se usan. */
const EVENT_MAP: Readonly<Record<string, PaymentEventType>> = {
  'payment.completed': 'checkout.paid',
  'payment.failed': 'checkout.failed',
  'subscription.activated': 'checkout.paid',
  'subscription.payment_succeeded': 'subscription.renewed',
  'subscription.payment_failed': 'subscription.past_due',
  'subscription.suspended': 'subscription.past_due',
  'subscription.canceled': 'subscription.cancelled',
};

/**
 * Adaptador de Kunfu Pay (ADR-103), según su documentación de la API externa (leída el 2026-12-26 en el panel del comercio). Probado solo contra un servidor simulado.
 *  - Créditos: «link de pago simple» (`POST /api/v1/external/checkout/sessions`), importe en unidades mayores, solo EUR y USD.
 *  - Planes: un producto de suscripción por plan y precio (`POST /api/v1/external/subscriptions/products`, importe en unidades menores) y una sesión por compra
 *    (`POST /api/v1/external/subscriptions/create`).
 *  - Cada creación lleva `Idempotency-Key` derivada de nuestra orden o del plan: un reintento devuelve la misma sesión o el mismo producto.
 *  - Avisos: un evento por entrega `{ eventId, eventType, payload, timestamp }`, firmado en `X-Webhook-Signature`. Nuestra referencia va en `externalReference` (y en `metadata`).
 *  - Los avisos de suscripción pueden traer el importe y la moneda locales del cobro: no se comparan con la orden (se compara la sesión de pago).
 * La clave de la API nunca se registra ni se devuelve; los errores no llevan la dirección ni el cuerpo de la respuesta.
 */
export class KunfuPayProvider implements PaymentProvider {
  readonly key = 'kunfupay' as const;
  readonly needsSubscriptionProduct = true;
  private readonly override: string | null;
  private readonly timeoutMs: number;

  /** `baseUrl` solo para las pruebas (servidor simulado): en producción la dirección sale de «Proveedores» o es la de Kunfu Pay. */
  constructor(opts: { baseUrl?: string; timeoutMs?: number } = {}) {
    this.override = opts.baseUrl ? opts.baseUrl.replace(/\/$/, '') : null;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async createSubscriptionProduct(creds: PaymentCredentials, input: SubscriptionProductInput): Promise<ProviderProduct> {
    if (!SUBSCRIPTION_CURRENCIES.has(input.currency)) throw new PaymentProviderError('rejected', 'Kunfu Pay solo cobra suscripciones en EUR, USD o GBP');
    const minor = Math.round(Number(input.amount) * 100);
    if (!Number.isInteger(minor) || minor < 99 || minor > 100_000_000) throw new PaymentProviderError('rejected', 'El precio del plan está fuera de lo que acepta Kunfu Pay (mínimo 0,99)');
    const body = {
      name: input.name.slice(0, 80),
      currency: input.currency,
      paymentPlans: [{ name: input.interval === 'year' ? 'Anual' : 'Mensual', amount: minor, billingInterval: { unit: input.interval, count: 1 }, ...(input.firstPayment ? { vouchers: [{ code: input.firstPayment.code, discount: Number(input.firstPayment.discount), type: 'amount', applicationScope: 'FIRST_SUBSCRIPTION_PAYMENT' }] } : {}) }],
    };
    const res = await this.call(creds, 'POST', '/api/v1/external/subscriptions/products', body, `ss-product-${input.key}`);
    const productId = str(res['id']) ?? str(res['productId']);
    if (!productId) throw new PaymentProviderError('unavailable', 'Kunfu Pay no devolvió el producto creado');
    let planId = planIdOf(res);
    if (!planId) planId = planIdOf(await this.call(creds, 'GET', `/api/v1/external/products/${encodeURIComponent(productId)}`));
    return { productId, planId };
  }

  async createCheckout(creds: PaymentCredentials, input: CheckoutInput): Promise<CheckoutResult> {
    const common = { externalReference: input.reference, metadata: { [META_REF]: input.reference }, successUrl: input.successUrl, cancelUrl: input.cancelUrl };
    let res: Record<string, unknown>;
    if (input.mode === 'subscription') {
      if (!input.product) throw new PaymentProviderError('not_configured', 'Falta el producto del plan en Kunfu Pay');
      res = await this.call(
        creds,
        'POST',
        '/api/v1/external/subscriptions/create',
        { productId: input.product.productId, ...(input.product.planId ? { paymentPlanId: input.product.planId } : {}), ...(input.voucher ? { voucher: input.voucher } : {}), ...common },
        `ss-sub-${input.reference}`,
      );
    } else {
      if (!PAYMENT_CURRENCIES.has(input.currency)) throw new PaymentProviderError('rejected', 'Kunfu Pay solo cobra en EUR o USD');
      res = await this.call(
        creds,
        'POST',
        '/api/v1/external/checkout/sessions',
        { amount: Number(input.amount), currency: input.currency, description: input.description.slice(0, 200), ...common },
        `ss-pay-${input.reference}`,
      );
    }
    const id = str(res['id']);
    const url = str(res['checkoutUrl'], 2000);
    if (!id || !url || !checkoutUrlOk(url)) throw new PaymentProviderError('unavailable', 'Kunfu Pay devolvió una página de pago que no se pudo usar');
    return { providerRef: id, checkoutUrl: url };
  }

  /**
   * `POST /api/v1/external/subscriptions/:id/cancel` (inmediato; no reembolsa). El id es el de la SESIÓN, no `subscriptionId`. Kunfu Pay puede negarse con un cobro sin resolver, así que un 404 o un
   * 409 solo cuentan como hechos si al consultar la suscripción ya está cancelada: darlos por buenos dejaría viva una suscripción que se sigue cobrando.
   */
  async cancelSubscription(creds: PaymentCredentials, subscriptionRef: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(subscriptionRef)) throw new PaymentProviderError('rejected', 'La suscripción de Kunfu Pay no es válida');
    const path = `/api/v1/external/subscriptions/${encodeURIComponent(subscriptionRef)}`;
    try {
      await this.call(creds, 'POST', `${path}/cancel`, {});
    } catch (e) {
      if (!(e instanceof PaymentProviderError && e.code === 'rejected' && (e.status === 404 || e.status === 409))) throw e;
      const now = await this.call(creds, 'GET', path);
      if (now['status'] !== 'canceled' && now['status'] !== 'cancelled') throw e;
    }
  }

  parseWebhook(creds: PaymentCredentials, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentEvent[] {
    const secret = creds.values['webhook_secret'] ?? '';
    const given = headers[KUNFUPAY_SIGNATURE_HEADER]?.trim() ?? '';
    if (secret === '' || !/^sha256=[0-9a-f]{64}$/i.test(given)) throw new PaymentSignatureError();
    if (!timingSafeEqual(Buffer.from(given.slice(7), 'hex'), createHmac('sha256', secret).update(rawBody).digest())) throw new PaymentSignatureError();
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return [];
    }
    if (!isObj(body)) return [];
    const eventId = str(body['eventId']);
    const name = typeof body['eventType'] === 'string' ? body['eventType'] : '';
    const type: PaymentEventType | undefined = Object.hasOwn(EVENT_MAP, name) ? EVENT_MAP[name] : REVERSAL_RE.test(name) ? 'payment.reversed' : undefined;
    const p = body['payload'];
    if (!eventId || !type || !isObj(p)) return [];
    const meta = isObj(p['metadata']) ? p['metadata'] : {};
    const subscription = name.startsWith('subscription.');
    return [
      {
        eventId,
        type,
        reference: str(p['externalReference']) ?? str(meta[META_REF]),
        providerRef: subscription ? str(p['subscriptionSessionId']) : str(p['checkoutSessionId']),
        subscriptionRef: subscription ? str(p['subscriptionId']) : null,
        // En suscripciones el cobro puede venir en la moneda local del comprador: no se compara con la orden
        amount: subscription ? null : money(p['amount']),
        currency: subscription ? null : currency(p['currency']),
        periodEnd: subscription ? msDate(p['currentPeriodEnd']) : null,
        occurredAt: msDate(body['timestamp']) ?? new Date(),
      },
    ];
  }

  private async call(creds: PaymentCredentials, method: 'GET' | 'POST', path: string, body?: unknown, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const apiKey = creds.values['api_key'] ?? '';
    if (apiKey === '') throw new PaymentProviderError('not_configured', 'Falta la clave de API de Kunfu Pay');
    const base = this.override ?? kunfuBaseUrl(creds.values['api_base_url']);
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'x-api-key': apiKey,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey.slice(0, 255) } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Red caída, tiempo agotado o redirección. El error original podría llevar la dirección: no se propaga.
      throw new PaymentProviderError('unavailable', 'No se pudo contactar a Kunfu Pay');
    }
    if (res.status === 401 || res.status === 403) throw new PaymentProviderError('not_configured', 'Kunfu Pay rechazó la clave de API');
    if (res.status === 429 || res.status >= 500) throw new PaymentProviderError('unavailable', 'Kunfu Pay no pudo atender la solicitud ahora');
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new PaymentProviderError('rejected', `Kunfu Pay rechazó la solicitud${codeOf(json)}`, res.status);
    if (!isObj(json)) throw new PaymentProviderError('unavailable', 'Kunfu Pay devolvió una respuesta que no se pudo leer');
    return json;
  }
}

/** El id del plan de pago de un producto, venga como `paymentPlans[0].id` o como `paymentPlanId`. */
function planIdOf(res: Record<string, unknown>): string | null {
  const direct = str(res['paymentPlanId']);
  if (direct) return direct;
  const plans = Array.isArray(res['paymentPlans']) ? res['paymentPlans'] : [];
  const first: unknown = plans[0];
  return isObj(first) ? (str(first['id']) ?? str(first['_id'])) : null;
}

/** El código de error de Kunfu Pay, si vino uno legible (nunca el cuerpo entero). */
function codeOf(json: unknown): string {
  const code = isObj(json) ? json['code'] : null;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? ` (${code})` : '';
}
