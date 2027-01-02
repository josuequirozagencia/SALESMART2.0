import { Pill, type PillKind } from '../../ui/Pill';
import { goToCheckout, money, STATUS_LABEL, type Order } from './useBilling';

const when = (iso: string): string => new Date(iso).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });
const pill = (o: Order): PillKind => (o.status === 'paid' ? 'ok' : o.status === 'pending' ? 'info' : 'muted');

function OrderRow({ o }: { o: Order }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5 text-[13.5px]">
      <Pill kind={pill(o)}>{STATUS_LABEL[o.status]}</Pill>
      <b>{o.item_name}</b>
      <span className="text-muted">{money(o.amount, o.currency)}</span>
      <span className="min-w-0 flex-1 text-[12px] text-muted">{when(o.created_at)}{o.failure_reason ? ` · ${o.failure_reason}` : ''}</span>
      {o.checkout_url ? (
        <button type="button" className="min-h-11 text-[13px] font-semibold text-accent underline" onClick={() => goToCheckout(o.checkout_url!)}>
          Terminar el pago
        </button>
      ) : null}
    </li>
  );
}

/** Las compras de la empresa con su estado; una pendiente se puede terminar de pagar. */
export function OrderList({ orders, label, empty }: { orders: Order[]; label: string; empty: string }) {
  if (orders.length === 0) return <p className="py-2 text-[13px] text-muted">{empty}</p>;
  return <ul aria-label={label} className="divide-y divide-line">{orders.map((o) => <OrderRow key={o.id} o={o} />)}</ul>;
}
