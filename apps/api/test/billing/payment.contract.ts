import { expect } from 'vitest';
import { PaymentSignatureError, type PaymentCredentials, type PaymentProvider } from '../../src/modules/billing';

export const CREDS: PaymentCredentials = { values: { api_key: 'kfp_test_contract.0001', webhook_secret: 'secreto-del-contrato-0001' } };
export const REFERENCE = '11111111-1111-4111-8111-111111111111.22222222-2222-4222-8222-222222222222';

/** Un aviso firmado como la pasarela lo mandaría: un pago completado de nuestra orden, y la cabecera de firma. */
export interface SignedDelivery {
  body: Buffer;
  headers: Record<string, string>;
}

/**
 * Contract test del puerto `PaymentProvider` (CLAUDE.md: cada adaptador tiene fake y contract test). Lo cumplen el fake y Kunfu Pay (este contra un servidor simulado).
 * `paidDelivery(reference, providerRef, amount, currency)` arma el aviso de pago completado con la forma de cada pasarela.
 */
export async function paymentProviderContract(provider: PaymentProvider, paidDelivery: (reference: string, providerRef: string, amount: string, currency: string) => SignedDelivery): Promise<void> {
  // 1) un cobro de un solo pago devuelve una página https y el id del cobro
  const one = await provider.createCheckout(CREDS, { reference: REFERENCE, mode: 'payment', amount: '10.00', currency: 'USD', description: '500 créditos IA', successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no' });
  expect(one.checkoutUrl).toMatch(/^https:\/\//);
  expect(one.providerRef.length).toBeGreaterThan(0);
  // 2) una suscripción: con producto propio si la pasarela lo pide
  const product = provider.needsSubscriptionProduct ? await provider.createSubscriptionProduct(CREDS, { key: 'plan-0001-abcdef0123456789', name: 'Sales Smart · Pro', amount: '29.90', currency: 'USD', interval: 'month' }) : undefined;
  if (product) expect(product.productId.length).toBeGreaterThan(0);
  const sub = await provider.createCheckout(CREDS, {
    reference: REFERENCE,
    mode: 'subscription',
    amount: '29.90',
    currency: 'USD',
    description: 'Plan Pro',
    interval: 'month',
    successUrl: 'https://app.test/ok',
    cancelUrl: 'https://app.test/no',
    ...(product ? { product } : {}),
  });
  expect(sub.checkoutUrl).toMatch(/^https:\/\//);
  // 2b) cancelar una suscripción que ya no se usa no falla
  await provider.cancelSubscription(CREDS, 'sub_contract_1');
  // 3) un aviso bien firmado se lee con nuestra referencia, el cobro y el importe
  const d = paidDelivery(REFERENCE, one.providerRef, '10.00', 'USD');
  const events = provider.parseWebhook(CREDS, d.body, d.headers);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'checkout.paid', reference: REFERENCE, providerRef: one.providerRef, amount: '10.00', currency: 'USD' });
  expect(events[0]!.eventId.length).toBeGreaterThan(0);
  // 4) el mismo cuerpo con otro secreto, sin firma o con un byte cambiado se rechaza
  expect(() => provider.parseWebhook({ values: { ...CREDS.values, webhook_secret: 'otro-secreto-0001' } }, d.body, d.headers)).toThrow(PaymentSignatureError);
  expect(() => provider.parseWebhook(CREDS, d.body, {})).toThrow(PaymentSignatureError);
  const tampered = Buffer.from(d.body.toString('utf8').replace('10.00', '1.00').replace(/10(?!\d)/, '1'));
  expect(() => provider.parseWebhook(CREDS, tampered, d.headers)).toThrow(PaymentSignatureError);
  // 5) sin secreto no se lee ningún aviso
  expect(() => provider.parseWebhook({ values: { api_key: 'x' } }, d.body, d.headers)).toThrow(PaymentSignatureError);
}
