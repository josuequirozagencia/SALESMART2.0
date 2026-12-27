import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PAYMENT_EVENT_TYPES, type ProviderProduct, type SubscriptionProductInput, PaymentProviderError, PaymentSignatureError, type CheckoutInput, type CheckoutResult, type PaymentCredentials, type PaymentEvent, type PaymentEventType, type PaymentProvider } from './payment.ports';

/** Cabecera de la firma del fake: HMAC-SHA256 en hexadecimal del cuerpo exacto, con el secreto de los avisos de «Proveedores». */
export const FAKE_PAYMENT_SIGNATURE_HEADER = 'x-fake-payment-signature';

/** Firma un cuerpo como lo haría el fake (para las pruebas y para simular un pago en desarrollo). */
export const signFakePayment = (body: Buffer | string, secret: string): string => createHmac('sha256', secret).update(body).digest('hex');

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v !== '' && v.length <= max ? v : null);
const money = (v: unknown): string | null => (typeof v === 'string' && /^\d{1,7}(\.\d{1,2})?$/.test(v) ? Number(v).toFixed(2) : null);
const date = (v: unknown): Date | null => {
  const t = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? new Date(t) : null;
};

/**
 * Pasarela simulada (ADR-103): solo desarrollo y pruebas (`PAYMENT_PROVIDER=fake`; rechazada en producción). Crea una página de pago ficticia y lee avisos con la forma
 * `{ "events": [{ "id", "type", "reference", "checkout_id", "subscription_id", "amount", "currency", "period_end", "occurred_at" }] }`, firmados con `X-Fake-Payment-Signature`.
 * Una descripción con `[fallar]` simula que la pasarela rechaza el cobro.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly key = 'fake' as const;
  /** Por omisión el fake no pide producto; las pruebas lo encienden para simular una pasarela que sí (como Kunfu Pay). */
  needsSubscriptionProduct = false;
  readonly checkouts: CheckoutInput[] = [];
  readonly products: SubscriptionProductInput[] = [];
  readonly cancelled: string[] = [];

  createSubscriptionProduct(creds: PaymentCredentials, input: SubscriptionProductInput): Promise<ProviderProduct> {
    if (!creds.values['webhook_secret']) return Promise.reject(new PaymentProviderError('not_configured', 'Falta el secreto de los avisos'));
    this.products.push(input);
    return Promise.resolve({ productId: `fake_prod_${this.products.length}`, planId: `fake_plan_${this.products.length}` });
  }

  createCheckout(creds: PaymentCredentials, input: CheckoutInput): Promise<CheckoutResult> {
    if (!creds.values['webhook_secret']) return Promise.reject(new PaymentProviderError('not_configured', 'Falta el secreto de los avisos'));
    if (input.description.includes('[fallar]')) return Promise.reject(new PaymentProviderError('rejected', 'La pasarela rechazó el cobro'));
    this.checkouts.push(input);
    const id = `fake_chk_${randomBytes(9).toString('hex')}`;
    return Promise.resolve({ providerRef: id, checkoutUrl: `https://pagos.example.invalid/checkout/${id}` });
  }

  cancelSubscription(creds: PaymentCredentials, subscriptionRef: string): Promise<void> {
    if (!creds.values['webhook_secret']) return Promise.reject(new PaymentProviderError('not_configured', 'Falta el secreto de los avisos'));
    this.cancelled.push(subscriptionRef);
    return Promise.resolve();
  }

  parseWebhook(creds: PaymentCredentials, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentEvent[] {
    const secret = creds.values['webhook_secret'] ?? '';
    const given = headers[FAKE_PAYMENT_SIGNATURE_HEADER]?.trim() ?? '';
    if (secret === '' || !/^[0-9a-f]{64}$/i.test(given)) throw new PaymentSignatureError();
    if (!timingSafeEqual(Buffer.from(given, 'hex'), createHmac('sha256', secret).update(rawBody).digest())) throw new PaymentSignatureError();
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return [];
    }
    const list = isObj(body) && Array.isArray(body['events']) ? body['events'] : [];
    const out: PaymentEvent[] = [];
    for (const e of list.slice(0, 50)) {
      if (!isObj(e)) continue;
      const id = str(e['id']);
      const type = typeof e['type'] === 'string' && (PAYMENT_EVENT_TYPES as readonly string[]).includes(e['type']) ? (e['type'] as PaymentEventType) : null;
      if (!id || !type) continue;
      out.push({
        eventId: id,
        type,
        reference: str(e['reference']),
        providerRef: str(e['checkout_id']),
        subscriptionRef: str(e['subscription_id']),
        amount: money(e['amount']),
        currency: typeof e['currency'] === 'string' && /^[A-Z]{3}$/.test(e['currency']) ? e['currency'] : null,
        periodEnd: date(e['period_end']),
        occurredAt: date(e['occurred_at']) ?? new Date(),
      });
    }
    return out;
  }
}
