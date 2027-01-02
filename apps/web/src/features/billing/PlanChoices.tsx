import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { Alert, Button } from '../../ui/controls';
import { goToCheckout, money, PERIOD_LABEL, useCheckout, useNextPlan, useReturnFromCheckout, type BillingOverview, type CheckoutItem, type PlanForSale } from './useBilling';

const limit = (n: number | null, one: string, many: string): string => (n === null ? `${many} ilimitados` : `${n} ${n === 1 ? one : many}`);

const day = (iso: string): string => new Date(iso).toLocaleDateString('es', { day: 'numeric', month: 'long' });

/** Lo que ya usa la empresa y no cabe en ese plan: se conserva, pero no se puede agregar más. */
function overLimit(p: PlanForSale, usage: BillingOverview['usage']): string | null {
  const over = [
    [usage.users.used, p.max_users, 'usuarios'] as const,
    [usage.connections.used, p.max_connections, 'conexiones'] as const,
    [usage.queues.used, p.max_queues, 'departamentos'] as const,
  ].flatMap(([used, max, label]) => (max !== null && used > max ? [`${used} ${label} (incluye ${max})`] : []));
  return over.length > 0 ? `Hoy usas ${over.join(' y ')}. No se borra nada, pero no podrás agregar más.` : null;
}

/** Bajar de plan: se confirma antes, porque detiene el cobro automático del plan actual y no se deshace. */
function LaterChoice({ p, data }: { p: PlanForSale; data: BillingOverview }) {
  const choose = useNextPlan();
  const [asking, setAsking] = useState(false);
  const at = day(p.change.at!);
  const from = day(p.change.pay_from!);
  const extra = overLimit(p, data.usage);
  if (data.subscription?.next_plan_id === p.id) return <p className="text-[13px] font-semibold text-accent">Elegido. Podrás pagarlo desde el {from}.</p>;
  if (!asking) {
    return (
      <Button disabled={!data.payments_available} onClick={() => setAsking(true)}>
        {data.subscription?.plan_id === p.id ? `Seguir con ${p.name}` : `Bajar a ${p.name}`}
      </Button>
    );
  }
  return (
    <div role="group" aria-label={`Confirmar ${p.name}`} className="grid gap-2 text-[13px]">
      <p>
        Conservas tu plan actual hasta el {at} y su cobro automático se detiene. Desde el {from} podrás pagar {p.name}; si no lo pagas, la cuenta queda en pausa 3 días después del {at}, sin borrar nada.
      </p>
      {extra ? <p className="text-warn">{extra}</p> : null}
      {choose.isError ? <Alert>{friendlyError(choose.error, 'No pudimos cambiar el plan. Inténtalo de nuevo.')}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" loading={choose.isPending} onClick={() => choose.mutate(p.id, { onSuccess: () => setAsking(false) })}>
          Confirmar
        </Button>
        <Button disabled={choose.isPending} onClick={() => setAsking(false)}>
          Ahora no
        </Button>
      </div>
    </div>
  );
}

/**
 * Los planes que la empresa puede pagar en línea (ADR-103) con su botón «Pagar». Lo usan «Plan y pagos» y la pantalla de la prueba vencida.
 * Pagar lleva a la página de la pasarela; el plan se activa cuando la pasarela confirma el pago.
 */
export function PlanChoices({ data }: { data: BillingOverview }) {
  const checkout = useCheckout();
  const [busy, setBusy] = useState<string | null>(null);
  useReturnFromCheckout(setBusy);
  const pay = (id: string, item: CheckoutItem) => {
    setBusy(id);
    checkout.mutate({ item }, { onSuccess: (r) => (r.order.checkout_url ? goToCheckout(r.order.checkout_url) : setBusy(null)), onError: () => setBusy(null) });
  };
  if (data.plans.length === 0) return <p className="text-[13px] text-muted">Todavía no hay planes para pagar en línea. Escríbenos y te ayudamos a elegir uno.</p>;
  return (
    <div className="grid gap-3">
      {checkout.isError ? <Alert>{friendlyError(checkout.error, 'No pudimos abrir la página de pago. Inténtalo de nuevo.')}</Alert> : null}
      <ul aria-label="Planes" className="grid gap-3 min-[720px]:grid-cols-2 min-[1100px]:grid-cols-3">
        {data.plans.map((p) => (
          <li key={p.id} className={`grid content-between gap-3 rounded-2xl bg-surface p-4 ${p.change.kind === 'current' ? 'border-2 border-accent' : 'border border-line'}`}>
            <div className="grid gap-1">
              {p.change.kind === 'current' ? <span className="justify-self-start rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-bold text-accent-ink">Tu plan</span> : null}
              <h3 className="text-[15px] font-bold">{p.name}</h3>
              <p className="text-[22px] font-bold">
                {money(p.price_amount, p.currency)} <span className="text-[13px] font-medium text-muted">{PERIOD_LABEL[p.billing_period]}</span>
              </p>
              {p.description ? <p className="text-[13px] text-muted">{p.description}</p> : null}
              <p className="text-[12.5px] text-muted">{limit(p.max_users, 'usuario', 'usuarios')} · {limit(p.max_connections, 'conexión', 'conexiones')} · {limit(p.max_queues, 'departamento', 'departamentos')}</p>
            </div>
            {p.change.kind === 'current' ? (
              <Button disabled>Plan actual</Button>
            ) : p.change.kind === 'unsupported' ? (
              <p className="text-[13px] text-muted">Se cobra en otra moneda. Escríbenos para cambiarte.</p>
            ) : p.change.kind === 'later' ? (
              <LaterChoice p={p} data={data} />
            ) : (
              <div className="grid gap-2">
                {p.change.kind === 'pay' ? (
                  <p className="text-[13px]">
                    Hoy pagas <b>{money(p.change.due_today!, p.currency)}</b>
                    {Number(p.change.credit) > 0 ? `: descontamos ${money(p.change.credit!, p.currency)} por los días que no usaste de tu plan actual` : ''}. El nuevo periodo empieza hoy.
                  </p>
                ) : null}
                <Button variant="primary" loading={busy === p.id} disabled={!data.payments_available || busy !== null} onClick={() => pay(p.id, { item: 'plan', plan_id: p.id })}>
                  {p.change.kind === 'pay' && data.subscription?.plan_id !== p.id ? `Cambiar a ${p.name}` : `Pagar ${p.name}`}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!data.payments_available ? <p className="text-[12.5px] text-muted">El pago en línea aún no está disponible. Escríbenos para activar tu plan.</p> : null}
    </div>
  );
}

/** Los paquetes de créditos IA a la venta, con «Comprar». */
export function CreditPackChoices({ data, stacked = false }: { data: BillingOverview; stacked?: boolean }) {
  const checkout = useCheckout();
  const [busy, setBusy] = useState<string | null>(null);
  useReturnFromCheckout(setBusy);
  if (data.credit_packs.length === 0) return <p className="text-[13px] text-muted">Todavía no hay paquetes de créditos a la venta.</p>;
  return (
    <div className="grid gap-3">
      {checkout.isError ? <Alert>{friendlyError(checkout.error, 'No pudimos abrir la página de pago. Inténtalo de nuevo.')}</Alert> : null}
      <ul aria-label="Paquetes de créditos" className={`grid gap-3 ${stacked ? '' : 'min-[720px]:grid-cols-3'}`}>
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
