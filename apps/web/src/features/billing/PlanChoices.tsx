import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { Alert, Button } from '../../ui/controls';
import { goToCheckout, money, PERIOD_LABEL, useCheckout, type BillingOverview, type CheckoutItem } from './useBilling';

const limit = (n: number | null, one: string, many: string): string => (n === null ? `${many} ilimitados` : `${n} ${n === 1 ? one : many}`);

/**
 * Los planes que la empresa puede pagar en línea (ADR-102) con su botón «Pagar». Lo usan «Plan y pagos» y la pantalla de la prueba vencida.
 * Pagar lleva a la página de la pasarela; el plan se activa cuando la pasarela confirma el pago.
 */
export function PlanChoices({ data }: { data: BillingOverview }) {
  const checkout = useCheckout();
  const [busy, setBusy] = useState<string | null>(null);
  const pay = (id: string, item: CheckoutItem) => {
    setBusy(id);
    checkout.mutate({ item }, { onSuccess: (r) => (r.order.checkout_url ? goToCheckout(r.order.checkout_url) : setBusy(null)), onError: () => setBusy(null) });
  };
  const current = data.subscription?.status === 'active' ? data.subscription.plan_id : null;
  if (data.plans.length === 0) return <p className="text-[13px] text-muted">Todavía no hay planes para pagar en línea. Escríbenos y te ayudamos a elegir uno.</p>;
  return (
    <div className="grid gap-3">
      {checkout.isError ? <Alert>{friendlyError(checkout.error, 'No pudimos abrir la página de pago. Inténtalo de nuevo.')}</Alert> : null}
      <ul aria-label="Planes" className="grid gap-3 min-[720px]:grid-cols-2 min-[1100px]:grid-cols-3">
        {data.plans.map((p) => (
          <li key={p.id} className="grid content-between gap-3 rounded-2xl border border-line bg-surface p-4">
            <div className="grid gap-1">
              <h3 className="text-[15px] font-bold">{p.name}</h3>
              <p className="text-[22px] font-bold">
                {money(p.price_amount, p.currency)} <span className="text-[13px] font-medium text-muted">{PERIOD_LABEL[p.billing_period]}</span>
              </p>
              {p.description ? <p className="text-[13px] text-muted">{p.description}</p> : null}
              <p className="text-[12.5px] text-muted">{limit(p.max_users, 'usuario', 'usuarios')} · {limit(p.max_connections, 'conexión', 'conexiones')}</p>
            </div>
            {current === p.id ? (
              <p className="text-[13px] font-semibold text-ok">Es tu plan actual</p>
            ) : (
              <Button variant="primary" loading={busy === p.id} disabled={!data.payments_available || busy !== null} onClick={() => pay(p.id, { item: 'plan', plan_id: p.id })}>
                Pagar {p.name}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {!data.payments_available ? <p className="text-[12.5px] text-muted">El pago en línea aún no está disponible. Escríbenos para activar tu plan.</p> : null}
    </div>
  );
}

/** Los paquetes de créditos IA a la venta, con «Comprar». */
export function CreditPackChoices({ data }: { data: BillingOverview }) {
  const checkout = useCheckout();
  const [busy, setBusy] = useState<string | null>(null);
  if (data.credit_packs.length === 0) return <p className="text-[13px] text-muted">Todavía no hay paquetes de créditos a la venta.</p>;
  return (
    <div className="grid gap-3">
      {checkout.isError ? <Alert>{friendlyError(checkout.error, 'No pudimos abrir la página de pago. Inténtalo de nuevo.')}</Alert> : null}
      <ul aria-label="Paquetes de créditos" className="grid gap-3 min-[720px]:grid-cols-3">
        {data.credit_packs.map((k) => (
          <li key={k.id} className="grid gap-2 rounded-2xl border border-line bg-surface p-4">
            <h3 className="text-[14px] font-bold">{k.name}</h3>
            <p className="text-[13px] text-muted">{k.credits.toLocaleString('es-EC')} créditos IA</p>
            <p className="text-[18px] font-bold">{money(k.price_amount, k.currency)}</p>
            <Button
              loading={busy === k.id}
              disabled={!data.payments_available || busy !== null}
              onClick={() => {
                setBusy(k.id);
                checkout.mutate({ item: { item: 'credits', credit_pack_id: k.id } }, { onSuccess: (r) => (r.order.checkout_url ? goToCheckout(r.order.checkout_url) : setBusy(null)), onError: () => setBusy(null) });
              }}
            >
              Comprar
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
