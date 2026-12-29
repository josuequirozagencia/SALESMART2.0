import { useSearchParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Spinner } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { SettingsNav } from '../app/SettingsNav';
import { CreditPackChoices, PlanChoices } from './PlanChoices';
import { goToCheckout, money, STATUS_LABEL, useBilling, type BillingOverview, type Order } from './useBilling';

const day = (iso: string): string => new Date(iso).toLocaleDateString('es', { dateStyle: 'long' });
const when = (iso: string): string => new Date(iso).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });
const pill = (o: Order): PillKind => (o.status === 'paid' ? 'ok' : o.status === 'pending' ? 'info' : 'muted');

const USAGE_LABEL = { users: 'Usuarios', connections: 'Conexiones', queues: 'Departamentos' } as const;

/** Lo que usa la empresa de lo que incluye su plan. Por encima del límite nada se borra: solo no se puede agregar más. */
function Usage({ usage }: { usage: BillingOverview['usage'] }) {
  const keys = Object.keys(USAGE_LABEL) as (keyof typeof USAGE_LABEL)[];
  const over = keys.some((k) => usage[k].max !== null && usage[k].used > usage[k].max);
  return (
    <>
      <dl aria-label="Lo que usas de tu plan" className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-[13px]">
        {keys.map((k) => (
          <div key={k} className="flex gap-1.5">
            <dt className="text-muted">{USAGE_LABEL[k]}</dt>
            <dd className={usage[k].max !== null && usage[k].used > usage[k].max ? 'font-semibold text-warn' : 'font-semibold'}>{usage[k].max === null ? usage[k].used : `${usage[k].used} de ${usage[k].max}`}</dd>
          </div>
        ))}
      </dl>
      {over ? <p className="mt-1 text-[12px] text-muted">Usas más de lo que incluye tu plan. No se borra nada, pero no podrás agregar más hasta liberar espacio o cambiar de plan.</p> : null}
    </>
  );
}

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
  const next = d?.plans.find((p) => p.id === d.subscription?.next_plan_id);
  return (
    <div className="grid gap-4">
      <SettingsNav />
      <section aria-label="Plan y pagos" className="grid gap-5">
        {back === 'listo' ? <Alert kind="ok">Recibimos tu pago. En cuanto la pasarela lo confirme, se activa tu plan o se suman tus créditos (suele tardar unos segundos).</Alert> : null}
        {back === 'cancelado' ? <Alert kind="info">No se hizo ningún cobro. Puedes intentarlo de nuevo cuando quieras.</Alert> : null}
        {q.isLoading ? <Spinner label="Cargando tu plan" /> : null}
        {q.isError && !d ? <Alert>{friendlyError(q.error, 'No pudimos cargar tu plan.')}</Alert> : null}
        {d ? (
          <>
            <div className="rounded-2xl border border-line bg-surface p-4">
              <h2 className="text-[12px] font-semibold text-muted">Tu plan</h2>
              <p className="text-[20px] font-bold">{d.plan ? d.plan.name : 'Prueba gratuita'}</p>
              <Usage usage={d.usage} />
              {d.subscription?.status === 'active' ? <p className="text-[13px] text-muted">Pagado hasta el {day(d.subscription.current_period_end)}</p> : null}
              {d.subscription?.status === 'past_due' ? (
                <p className="text-[13px] text-warn">El último cobro no se pudo hacer. Paga tu plan de nuevo aquí abajo para no quedar en pausa; no se borra nada y la cuenta se reactiva sola al pagar.</p>
              ) : null}
              {d.subscription?.status === 'cancelled' ? <p className="text-[13px] text-muted">
                  {next ? `Elegiste bajar a ${next.name}. ` : 'El cobro automático está detenido. '}Tu plan está pagado hasta el {day(d.subscription.current_period_end)}. Después tienes 3 días para pagar {next ? next.name : 'un plan'}; si no, la cuenta queda en pausa, sin borrar nada.
                </p> : null}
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
