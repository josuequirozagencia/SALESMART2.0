/**
 * Puerto de la pasarela de pago (ADR-103). El núcleo no conoce a Kunfu Pay: solo estos tipos. Las credenciales son de la PLATAFORMA y llegan como argumento (las lee «Proveedores»); ningún adaptador
 * las guarda ni las registra. Los datos de tarjeta NUNCA pasan por nuestro servidor: la empresa paga en la página de la pasarela (`checkoutUrl`) y la pasarela nos avisa por el webhook firmado.
 * Adaptadores: `kunfupay` (Kunfu Pay real), `fake` (desarrollo y pruebas) y `none` (sin cobro en línea).
 */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** El servicio de «Proveedores» de la pasarela (ADR-103). */
export const PAYMENT_SERVICE = 'payments';

export type PaymentProviderKey = 'kunfupay' | 'fake';

export interface PaymentCredentials {
  readonly values: Readonly<Record<string, string>>;
}

export interface CheckoutInput {
  /** Nuestra referencia: la pasarela la devuelve en cada aviso. Lleva la empresa y la orden (`<empresa>.<orden>`). */
  readonly reference: string;
  /** `payment` = un solo cobro (paquete de créditos); `subscription` = cobro recurrente (plan). */
  readonly mode: 'payment' | 'subscription';
  /** Importe con 2 decimales, como texto (sin errores de coma flotante). */
  readonly amount: string;
  readonly currency: string;
  readonly description: string;
  readonly interval?: 'month' | 'year';
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** Para una suscripción en una pasarela que la cobra sobre un producto propio (`needsSubscriptionProduct`): el producto ya creado para este plan y precio. */
  readonly product?: ProviderProduct;
  /** El código del descuento del primer cobro (`firstPayment` del producto). */
  readonly voucher?: string;
}

/** Lo que la pasarela necesita para crear el producto de un plan (una vez por plan y precio). */
export interface SubscriptionProductInput {
  /** Llave estable del plan y su precio: la misma llave nunca crea dos productos. */
  readonly key: string;
  readonly name: string;
  readonly amount: string;
  readonly currency: string;
  readonly interval: 'month' | 'year';
  /** Un descuento que vale solo para el primer cobro (al subir de plan). El producto es solo de esa compra: nunca se guarda ni se reutiliza. */
  readonly firstPayment?: { readonly code: string; readonly discount: string };
}

/** Un producto de suscripción en la pasarela: el producto y el plan de pago que se cobran. */
export interface ProviderProduct {
  readonly productId: string;
  readonly planId: string | null;
}

export interface CheckoutResult {
  /** El identificador del cobro en la pasarela. */
  readonly providerRef: string;
  /** La página de la pasarela donde se paga (https). */
  readonly checkoutUrl: string;
}

/** `payment.reversed` = un reembolso, una disputa o un contracargo: no cambia nada solo, pero queda registrado y avisado para revisarlo a mano (el dinero ya no está). */
export type PaymentEventType = 'checkout.paid' | 'checkout.failed' | 'checkout.expired' | 'subscription.renewed' | 'subscription.past_due' | 'subscription.cancelled' | 'payment.reversed';
export const PAYMENT_EVENT_TYPES: readonly PaymentEventType[] = ['checkout.paid', 'checkout.failed', 'checkout.expired', 'subscription.renewed', 'subscription.past_due', 'subscription.cancelled', 'payment.reversed'];

/** Un aviso de la pasarela, ya leído. Lo que la pasarela no manda queda en null. */
export interface PaymentEvent {
  readonly eventId: string;
  readonly type: PaymentEventType;
  readonly reference: string | null;
  readonly providerRef: string | null;
  readonly subscriptionRef: string | null;
  readonly amount: string | null;
  readonly currency: string | null;
  readonly periodEnd: Date | null;
  readonly occurredAt: Date;
}

export interface PaymentProvider {
  readonly key: PaymentProviderKey | 'none';
  /** ¿La suscripción se cobra sobre un producto propio de la pasarela? (Kunfu Pay sí). Entonces `createSubscriptionProduct` se llama antes de la primera venta de cada plan y precio. */
  readonly needsSubscriptionProduct: boolean;
  createSubscriptionProduct(creds: PaymentCredentials, input: SubscriptionProductInput): Promise<ProviderProduct>;
  /** Crea la página de pago. Falla con `PaymentProviderError` si la pasarela no responde o rechaza. */
  createCheckout(creds: PaymentCredentials, input: CheckoutInput): Promise<CheckoutResult>;
  /**
   * Comprueba la firma del aviso sobre el cuerpo EXACTO y lo lee. Firma inválida ⇒ `PaymentSignatureError` (nunca se lee un cuerpo sin firma válida). Un evento que no entendemos se omite.
   */
  parseWebhook(creds: PaymentCredentials, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentEvent[];
  /**
   * Cancela en la pasarela una suscripción que ya no se usa (p. ej., la vieja con el cobro pendiente cuando la empresa pagó una nueva), para que no se vuelva a cobrar. `checkoutRef` es el
   * `providerRef` que devolvió `createCheckout`. Que ya esté cancelada no es un error; no poder confirmarlo, sí. Falla con `PaymentProviderError`.
   */
  cancelSubscription(creds: PaymentCredentials, checkoutRef: string): Promise<void>;
}

export class PaymentSignatureError extends Error {
  constructor() {
    super('firma del aviso de pago inválida');
  }
}

export class PaymentProviderError extends Error {
  constructor(
    readonly code: 'unavailable' | 'rejected' | 'not_configured',
    message: string,
    /** El código HTTP de la pasarela, cuando hubo respuesta (solo para decidir; nunca se muestra). */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Sin pasarela: nada se cobra en línea. */
export class NoPaymentProvider implements PaymentProvider {
  readonly key = 'none' as const;
  readonly needsSubscriptionProduct = false;
  createSubscriptionProduct(): Promise<ProviderProduct> {
    return Promise.reject(new PaymentProviderError('not_configured', 'No hay pasarela de pago'));
  }
  createCheckout(): Promise<CheckoutResult> {
    return Promise.reject(new PaymentProviderError('not_configured', 'No hay pasarela de pago'));
  }
  parseWebhook(): PaymentEvent[] {
    throw new PaymentSignatureError();
  }
  cancelSubscription(): Promise<void> {
    return Promise.reject(new PaymentProviderError('not_configured', 'No hay pasarela de pago'));
  }
}

/** Nuestra referencia de una orden: `<empresa>.<orden>`, los dos UUID. La pasarela la devuelve tal cual. */
export const orderReference = (organizationId: string, orderId: string): string => `${organizationId}.${orderId}`;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const REFERENCE_RE = new RegExp(`^(${UUID})\\.(${UUID})$`, 'i');
export function parseOrderReference(ref: string | null): { organizationId: string; orderId: string } | null {
  const m = ref ? REFERENCE_RE.exec(ref) : null;
  return m ? { organizationId: m[1]!.toLowerCase(), orderId: m[2]!.toLowerCase() } : null;
}
