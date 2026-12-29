import { useSearchParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Spinner } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { SettingsNav } from '../app/SettingsNav';
import { CreditPackChoices, PlanChoices } from './PlanChoices';
import { goToCheckout, money, STATUS_LABEL, useBilling, type Order } from './useBilling';

const day = (iso: string): string => new Date(iso).toLocaleDateString('es', { dateStyle: 'long' });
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

/** Configuración › Plan y pagos (ADR-103): el plan de la empresa, los planes y paquetes de créditos que se pagan en línea y las compras recientes. Solo quien administra la empresa. */
export function BillingPage() {
  const q = useBilling();
  const [params] = useSearchParams();
  const back = params.get('pago');
  const d = q.data;
  return (
    <div className="grid gap-4">
      <SettingsNav />
      <section aria-label="Plan y pagos" className="grid gap-5">
        {back === 'listo' ? <Alert kind="ok">Recibimos tu pago. En cuanto la pasarela lo confirme, se activa tu plan o se suman tus créditos (suele tardar unos segundos).</Alert> : null}
        {back === 'cancelado' ? <Alert kind="info">No se hizo ningún cobro. Puedes intentarlo de nuevo cuando quieras.</Alert> : null}
        {q.isLoading ? <Spinner label="Cargando tu plan" /> : null}
        {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar tu plan.')}</Alert> : null}
        {d ? (
          <>
            <div className="rounded-2xl border border-line bg-surface p-4">
              <h2 className="text-[12px] font-semibold text-muted">Tu plan</h2>
              <p className="text-[20px] font-bold">{d.plan ? d.plan.name : 'Prueba gratuita'}</p>
              {d.subscription?.status === 'active' ? <p className="text-[13px] text-muted">Pagado hasta el {day(d.subscription.current_period_end)}</p> : null}
              {d.subscription?.status === 'past_due' ? (
                <p className="text-[13px] text-warn">El último cobro no se pudo hacer. Paga tu plan de nuevo aquí abajo para no quedar en pausa; no se borra nada y la cuenta se reactiva sola al pagar.</p>
              ) : null}
              {d.subscription?.status === 'cancelled' ? <p className="text-[13px] text-muted">Cancelaste el cobro automático. Tu plan quedó pagado hasta el {day(d.subscription.current_period_end)}. Después tienes 3 días para pagar un plan; si no, la cuenta queda en pausa, sin borrar nada.</p> : null}
            </div>
            <div className="grid gap-2">
              <h2 className="text-[14px] font-bold">Planes</h2>
              <PlanChoices data={d} />
            </div>
            <div className="grid gap-2">
              <h2 className="text-[14px] font-bold">Créditos IA</h2>
              <p className="max-w-[70ch] text-[13px] text-muted">Los créditos pagan lo que hacen los agentes de IA. Se suman a tu saldo en cuanto se confirma el pago.</p>
              <CreditPackChoices data={d} />
            </div>
            <div>
              <h2 className="text-[14px] font-bold">Compras recientes</h2>
              {d.orders.length === 0 ? <p className="py-2 text-[13px] text-muted">Aún no hay compras.</p> : <ul aria-label="Compras recientes" className="divide-y divide-line">{d.orders.map((o) => <OrderRow key={o.id} o={o} />)}</ul>}
            </div>
            <p className="text-[12px] text-muted">El pago se hace en la página de la pasarela: tus datos de tarjeta nunca pasan por Sales Smart.</p>
          </>
        ) : null}
      </section>
    </div>
  );
}
