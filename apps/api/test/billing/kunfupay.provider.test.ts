// ADR-103 — Adaptador de Kunfu Pay probado contra un servidor SIMULADO (no hay red real): rutas, cabeceras, cuerpos, idempotencia, errores, lectura de avisos y que la clave no se filtre.
// El contract test común (fake y Kunfu Pay) está en payment.contract.ts.
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakePaymentProvider, FAKE_PAYMENT_SIGNATURE_HEADER, KunfuPayProvider, kunfuBaseUrl, KUNFUPAY_SIGNATURE_HEADER, PaymentProviderError, signFakePayment } from '../../src/modules/billing';
import { CREDS, paymentProviderContract, REFERENCE } from './payment.contract';

interface Seen { method: string; url: string; apiKey: string | undefined; idem: string | undefined; body: unknown }
let server: Server;
let origin = '';
const seen: Seen[] = [];
let reply: (req: IncomingMessage, res: ServerResponse, body: unknown) => void = () => undefined;
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
/** Lo que contestaría Kunfu Pay en cada ruta (según su documentación). */
const kunfu = (req: IncomingMessage, res: ServerResponse) => {
  if (req.url === '/api/v1/external/checkout/sessions') return json(res, 201, { id: 'chk_1', checkoutUrl: 'https://store.kunfupay.com/simple-abc/chk_1', status: 'pending', expiresAt: Date.now() + 86_400_000 });
  if (req.url === '/api/v1/external/subscriptions/products') return json(res, 201, { id: 'prod_1', name: 'Sales Smart · Pro', paymentPlans: [{ id: 'pp_1', price: 29.9, currency: 'USD', billingInterval: { unit: 'month', count: 1 } }] });
  if (req.url === '/api/v1/external/subscriptions/sub_contract_1/cancel') return json(res, 200, { id: 'sub_contract_1', status: 'canceled' });
  if (req.url === '/api/v1/external/subscriptions/create') return json(res, 201, { id: 'subsess_1', checkoutUrl: 'https://store.kunfupay.com/subscribe/subsess_1', status: 'pending' });
  return json(res, 404, { code: 'NOT_FOUND' });
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? (JSON.parse(raw) as unknown) : null;
      seen.push({ method: req.method ?? '', url: req.url ?? '', apiKey: req.headers['x-api-key'] as string | undefined, idem: req.headers['idempotency-key'] as string | undefined, body });
      reply(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
  reply = kunfu;
});

const provider = (timeoutMs?: number) => new KunfuPayProvider({ baseUrl: origin, ...(timeoutMs ? { timeoutMs } : {}) });
const sign = (body: string, secret = CREDS.values['webhook_secret']!) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
function delivery(eventType: string, payload: Record<string, unknown>, eventId = 'evt_1', timestamp = 1798300000000) {
  const body = JSON.stringify({ eventId, eventType, payload, timestamp });
  return { body: Buffer.from(body), headers: { [KUNFUPAY_SIGNATURE_HEADER]: sign(body) } };
}
const fail = async (p: Promise<unknown>): Promise<PaymentProviderError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(PaymentProviderError);
  return e as PaymentProviderError;
};

describe('contract test del puerto PaymentProvider', () => {
  it('lo cumple el fake', async () => {
    await paymentProviderContract(new FakePaymentProvider(), (reference, providerRef, amount, currency) => {
      const body = JSON.stringify({ events: [{ id: 'evt_fake_1', type: 'checkout.paid', reference, checkout_id: providerRef, amount, currency }] });
      return { body: Buffer.from(body), headers: { [FAKE_PAYMENT_SIGNATURE_HEADER]: signFakePayment(body, CREDS.values['webhook_secret']!) } };
    });
  });

  it('lo cumple Kunfu Pay contra el servidor simulado', async () => {
    await paymentProviderContract(provider(), (reference, providerRef, amount, currency) => delivery('payment.completed', { checkoutSessionId: providerRef, externalReference: reference, amount: Number(amount), currency, status: 'completed' }));
  });
});

describe('cobros', () => {
  it('créditos: link de pago simple con el importe en unidades mayores, nuestra referencia y una llave de idempotencia de la orden', async () => {
    const r = await provider().createCheckout(CREDS, { reference: REFERENCE, mode: 'payment', amount: '10.50', currency: 'EUR', description: '500 créditos IA', successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no' });
    expect(r).toEqual({ providerRef: 'chk_1', checkoutUrl: 'https://store.kunfupay.com/simple-abc/chk_1' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/v1/external/checkout/sessions', apiKey: CREDS.values['api_key'], idem: `ss-pay-${REFERENCE}` });
    expect(seen[0]!.body).toEqual({ amount: 10.5, currency: 'EUR', description: '500 créditos IA', externalReference: REFERENCE, metadata: { sales_smart_reference: REFERENCE }, successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no' });
  });

  it('planes: crea el producto con el precio en unidades menores y cobra la sesión con su plan de pago', async () => {
    const p = provider();
    const prod = await p.createSubscriptionProduct(CREDS, { key: 'plan-1-abc', name: 'Sales Smart · Pro', amount: '29.90', currency: 'USD', interval: 'year' });
    expect(prod).toEqual({ productId: 'prod_1', planId: 'pp_1' });
    expect(seen[0]).toMatchObject({ url: '/api/v1/external/subscriptions/products', idem: 'ss-product-plan-1-abc' });
    expect(seen[0]!.body).toEqual({ name: 'Sales Smart · Pro', currency: 'USD', paymentPlans: [{ name: 'Anual', amount: 2990, billingInterval: { unit: 'year', count: 1 } }] });
    const r = await p.createCheckout(CREDS, { reference: REFERENCE, mode: 'subscription', amount: '29.90', currency: 'USD', description: 'Plan Pro', interval: 'year', successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no', product: prod });
    expect(r).toEqual({ providerRef: 'subsess_1', checkoutUrl: 'https://store.kunfupay.com/subscribe/subsess_1' });
    expect(seen[1]).toMatchObject({ url: '/api/v1/external/subscriptions/create', idem: `ss-sub-${REFERENCE}` });
    expect(seen[1]!.body).toEqual({ productId: 'prod_1', paymentPlanId: 'pp_1', externalReference: REFERENCE, metadata: { sales_smart_reference: REFERENCE }, successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no' });
  });

  it('al subir de plan, el producto lleva el descuento solo del primer cobro y la sesión llega con el código puesto', async () => {
    const p = provider();
    const product = await p.createSubscriptionProduct(CREDS, { key: 'cambio-1', name: 'Sales Smart · Pro', amount: '100.00', currency: 'USD', interval: 'month', firstPayment: { code: 'CAMBIO-ABC', discount: '25.80' } });
    expect((seen[0]!.body as { paymentPlans: unknown[] }).paymentPlans).toEqual([{ name: 'Mensual', amount: 10000, billingInterval: { unit: 'month', count: 1 }, vouchers: [{ code: 'CAMBIO-ABC', discount: 25.8, type: 'amount', applicationScope: 'FIRST_SUBSCRIPTION_PAYMENT' }] }]);
    await p.createCheckout(CREDS, { reference: REFERENCE, mode: 'subscription', amount: '74.20', currency: 'USD', description: 'Plan Pro', interval: 'month', successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no', product, voucher: 'CAMBIO-ABC' });
    expect(seen[1]!.body).toMatchObject({ productId: 'prod_1', voucher: 'CAMBIO-ABC' });
  });

  it('si al crear el producto no viene el plan de pago, lo consulta', async () => {
    reply = (req, res) => {
      if (req.url === '/api/v1/external/subscriptions/products') return json(res, 201, { id: 'prod_9' });
      if (req.url === '/api/v1/external/products/prod_9') return json(res, 200, { id: 'prod_9', paymentPlans: [{ id: 'pp_9' }] });
      return json(res, 404, {});
    };
    expect(await provider().createSubscriptionProduct(CREDS, { key: 'k-0001', name: 'X', amount: '5', currency: 'USD', interval: 'month' })).toEqual({ productId: 'prod_9', planId: 'pp_9' });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['POST /api/v1/external/subscriptions/products', 'GET /api/v1/external/products/prod_9']);
  });

  it('cancela una suscripción: un 404 o 409 solo vale si Kunfu Pay confirma que ya está cancelada; una caída falla, y un id raro ni se envía', async () => {
    await provider().cancelSubscription(CREDS, 'sub_contract_1');
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/v1/external/subscriptions/sub_contract_1/cancel' });
    for (const status of [404, 409]) {
      let now = 'canceled';
      reply = (q, res) => (q.method === 'GET' ? json(res, 200, { id: 'sub_x', status: now }) : json(res, status, { code: 'RESOURCE_CONFLICT' }));
      await provider().cancelSubscription(CREDS, 'sub_x');
      // un cobro sin resolver la bloquea: sigue viva y no se da por cancelada
      now = 'active';
      expect((await fail(provider().cancelSubscription(CREDS, 'sub_x'))).code).toBe('rejected');
      reply = (_q, res) => json(res, status, {});
      expect((await fail(provider().cancelSubscription(CREDS, 'sub_x'))).code).toBe('rejected');
    }
    reply = (_q, res) => json(res, 503, {});
    expect((await fail(provider().cancelSubscription(CREDS, 'sub_x'))).code).toBe('unavailable');
    reply = kunfu;
    const before = seen.length;
    expect((await fail(provider().cancelSubscription(CREDS, '../otra/ruta'))).code).toBe('rejected');
    expect(seen).toHaveLength(before);
  });

  it('rechaza antes de llamar: moneda que Kunfu Pay no cobra, precio bajo el mínimo o suscripción sin producto', async () => {
    const p = provider();
    expect((await fail(p.createCheckout(CREDS, { reference: REFERENCE, mode: 'payment', amount: '10', currency: 'GBP', description: 'x', successUrl: 'https://a.test', cancelUrl: 'https://a.test' }))).code).toBe('rejected');
    expect((await fail(p.createSubscriptionProduct(CREDS, { key: 'k-0001', name: 'X', amount: '0.50', currency: 'USD', interval: 'month' }))).code).toBe('rejected');
    expect((await fail(p.createSubscriptionProduct(CREDS, { key: 'k-0001', name: 'X', amount: '10', currency: 'MXN', interval: 'month' }))).code).toBe('rejected');
    expect((await fail(p.createCheckout(CREDS, { reference: REFERENCE, mode: 'subscription', amount: '10', currency: 'USD', description: 'x', successUrl: 'https://a.test', cancelUrl: 'https://a.test' }))).code).toBe('not_configured');
    expect((await fail(p.createCheckout({ values: { webhook_secret: 's' } }, { reference: REFERENCE, mode: 'payment', amount: '10', currency: 'USD', description: 'x', successUrl: 'https://a.test', cancelUrl: 'https://a.test' }))).code).toBe('not_configured');
    expect(seen).toHaveLength(0);
  });

  it('traduce los errores sin la clave ni el cuerpo: clave rechazada, límite, caída, rechazo con código y página que no es de Kunfu Pay', async () => {
    const input = { reference: REFERENCE, mode: 'payment' as const, amount: '10', currency: 'USD', description: 'x', successUrl: 'https://a.test', cancelUrl: 'https://a.test' };
    const cases: Array<[(res: ServerResponse) => void, string, RegExp]> = [
      [(res) => json(res, 401, { error: 'bad key' }), 'not_configured', /rechazó la clave/],
      [(res) => json(res, 429, { code: 'integration_api_rate_limit_exceeded', retryAfterSeconds: 12 }), 'unavailable', /no pudo atender/],
      [(res) => json(res, 503, {}), 'unavailable', /no pudo atender/],
      [(res) => json(res, 409, { code: 'CHECKOUT_IDEMPOTENCY_CONFLICT', error: `clave ${CREDS.values['api_key']}` }), 'rejected', /\(CHECKOUT_IDEMPOTENCY_CONFLICT\)$/],
      [(res) => json(res, 201, { id: 'x', checkoutUrl: 'https://evil.example/pay' }), 'unavailable', /no se pudo usar/],
      [(res) => json(res, 201, { id: 'x', checkoutUrl: 'http://store.kunfupay.com/pay' }), 'unavailable', /no se pudo usar/],
    ];
    for (const [answer, code, msg] of cases) {
      reply = (_q, res) => answer(res);
      const e = await fail(provider().createCheckout(CREDS, input));
      expect(e.code).toBe(code);
      expect(e.message).toMatch(msg);
      expect(e.message).not.toContain(CREDS.values['api_key']!);
      expect(e.message).not.toContain(origin);
    }
    reply = () => undefined; // nunca contesta
    expect((await fail(provider(150).createCheckout(CREDS, input))).message).toBe('No se pudo contactar a Kunfu Pay');
  });

  it('la dirección de la API de «Proveedores» solo puede ser https de kunfupay.com', () => {
    expect(kunfuBaseUrl(undefined)).toBe('https://api.kunfupay.com');
    expect(kunfuBaseUrl('')).toBe('https://api.kunfupay.com');
    expect(kunfuBaseUrl('https://sandbox.kunfupay.com/')).toBe('https://sandbox.kunfupay.com');
    for (const bad of ['http://api.kunfupay.com', 'https://kunfupay.com.evil.test', 'https://user:pw@api.kunfupay.com', 'https://api.kunfupay.com:8443', 'no-es-url', 'https://evilkunfupay.com']) {
      expect(() => kunfuBaseUrl(bad), bad).toThrow(PaymentProviderError);
    }
  });
});

describe('avisos', () => {
  const p = new KunfuPayProvider();
  const parse = (d: { body: Buffer; headers: Record<string, string> }) => p.parseWebhook(CREDS, d.body, d.headers);

  it('pago simple completado o fallido: nuestra referencia, la sesión, el importe y la hora del aviso', () => {
    expect(parse(delivery('payment.completed', { checkoutSessionId: 'chk_1', externalReference: REFERENCE, amount: 29.99, currency: 'USD', status: 'completed', customerEmail: 'x@y.test' }))).toEqual([
      { eventId: 'evt_1', type: 'checkout.paid', reference: REFERENCE, providerRef: 'chk_1', subscriptionRef: null, amount: '29.99', currency: 'USD', periodEnd: null, occurredAt: new Date(1798300000000) },
    ]);
    expect(parse(delivery('payment.failed', { checkoutSessionId: 'chk_1', metadata: { sales_smart_reference: REFERENCE } }))[0]).toMatchObject({ type: 'checkout.failed', reference: REFERENCE });
  });

  it('suscripción: activada = pagada, cobro renovado con su fin de periodo, fallido y suspendida = pago pendiente, cancelada; sin comparar el importe local', () => {
    const base = { subscriptionSessionId: 'subsess_1', subscriptionId: 'sub_1', externalReference: REFERENCE, amount: 38, currency: 'USD', currentPeriodEnd: 1800900000000 };
    expect(parse(delivery('subscription.activated', base))[0]).toEqual({ eventId: 'evt_1', type: 'checkout.paid', reference: REFERENCE, providerRef: 'subsess_1', subscriptionRef: 'sub_1', amount: null, currency: null, periodEnd: new Date(1800900000000), occurredAt: new Date(1798300000000) });
    expect(parse(delivery('subscription.payment_succeeded', base))[0]).toMatchObject({ type: 'subscription.renewed', periodEnd: new Date(1800900000000) });
    expect(parse(delivery('subscription.payment_failed', base))[0]!.type).toBe('subscription.past_due');
    expect(parse(delivery('subscription.suspended', base))[0]!.type).toBe('subscription.past_due');
    expect(parse(delivery('subscription.canceled', base))[0]!.type).toBe('subscription.cancelled');
  });

  it('un reembolso, una disputa o un contracargo se leen como «revertido»; las fechas en segundos se entienden y una absurda no decide nada', () => {
    for (const t of ['refund.completed', 'dispute.opened', 'payment.refunded', 'payment.chargeback']) expect(parse(delivery(t, { externalReference: REFERENCE }))[0], t).toMatchObject({ type: 'payment.reversed', reference: REFERENCE });
    const base = { subscriptionSessionId: 'subsess_1', externalReference: REFERENCE };
    expect(parse(delivery('subscription.activated', { ...base, currentPeriodEnd: 1800900000 }, 'evt_1', 1798300000))[0]).toMatchObject({ periodEnd: new Date(1800900000000), occurredAt: new Date(1798300000000) });
    const odd = parse(delivery('subscription.activated', { ...base, currentPeriodEnd: 9e15 }, 'evt_1', 5))[0]!;
    expect(odd.periodEnd).toBeNull();
    expect(Math.abs(odd.occurredAt.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('los eventos que no conocemos no se aplican; un cuerpo roto o sin id tampoco', () => {
    for (const t of ['productPayment.completed', 'algo.nuevo', 'constructor', 'toString']) expect(parse(delivery(t, { externalReference: REFERENCE }))).toEqual([]);
    const noId = JSON.stringify({ eventType: 'payment.completed', payload: { externalReference: REFERENCE } });
    expect(p.parseWebhook(CREDS, Buffer.from(noId), { [KUNFUPAY_SIGNATURE_HEADER]: sign(noId) })).toEqual([]);
    expect(p.parseWebhook(CREDS, Buffer.from('{roto'), { [KUNFUPAY_SIGNATURE_HEADER]: sign('{roto') })).toEqual([]);
  });

  it('la firma debe ser «sha256=» y 64 hexadecimales del cuerpo exacto', () => {
    const d = delivery('payment.completed', { checkoutSessionId: 'chk_1', externalReference: REFERENCE, amount: 1, currency: 'USD' });
    const hex = d.headers[KUNFUPAY_SIGNATURE_HEADER]!.slice(7);
    for (const bad of [hex, `sha1=${hex}`, `sha256=${hex.slice(2)}`, `sha256=${'0'.repeat(64)}`]) {
      expect(() => p.parseWebhook(CREDS, d.body, { [KUNFUPAY_SIGNATURE_HEADER]: bad }), bad).toThrow();
    }
    expect(parse(d)).toHaveLength(1);
    expect(p.parseWebhook(CREDS, d.body, { [KUNFUPAY_SIGNATURE_HEADER]: `SHA256=${hex.toUpperCase()}` })).toHaveLength(1);
  });
});
