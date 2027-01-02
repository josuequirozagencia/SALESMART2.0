import { Link, useSearchParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { SettingsNav } from '../app/SettingsNav';
import { CreditsOverview } from './CreditsOverview';
import { OrderList } from './OrderList';
import { PlanChoices } from './PlanChoices';
import { money, PERIOD_LABEL, useBilling, type BillingOverview } from './useBilling';

const day = (iso: string): string => new Date(iso).toLocaleDateString('es', { dateStyle: 'long' });

const USAGE_LABEL = { users: 'Usuarios', connections: 'Conexiones', queues: 'Departamentos' } as const;

/** Cuánto queda de un límite del plan, en palabras. */
function room({ used, max }: { used: number; max: number | null }): string {
  if (max === null) return 'Sin límite en tu plan';
  if (used > max) return 'Por encima de lo que incluye';
  if (used === max) return 'Sin lugares disponibles';
  return `${max - used} ${max - used === 1 ? 'lugar disponible' : 'lugares disponibles'}`;
}

/** Lo que usa la empresa de lo que incluye su plan. Por encima del límite nada se borra: solo no se puede agregar más. */
function Usage({ usage }: { usage: BillingOverview['usage'] }) {
  const keys = Object.keys(USAGE_LABEL) as (keyof typeof USAGE_LABEL)[];
  const over = keys.some((k) => usage[k].max !== null && usage[k].used > usage[k].max);
  return (
    <>
      <dl aria-label="Lo que usas de tu plan" className="grid grid-cols-1 gap-3 min-[720px]:grid-cols-3">
        {keys.map((k) => {
          const { used, max } = usage[k];
          const above = max !== null && used > max;
          return (
            <div key={k} className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-2 rounded-xl border border-line p-3">
              <dt className="text-[13px] font-semibold">{USAGE_LABEL[k]}</dt>
              <dd className={`text-[13px] font-semibold ${above ? 'text-warn' : ''}`}>{max === null ? used : `${used} de ${max}`}</dd>
              <dd className="col-span-2 grid gap-2">
                {max === null ? null : (
                  <span aria-hidden="true" className="block h-2 overflow-hidden rounded-full bg-surface2">
                    <span className={`block h-full ${above ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${max === 0 ? 100 : Math.min(100, Math.round((used * 100) / max))}%` }} />
                  </span>
                )}
                <span className="text-[12px] text-muted">{room(usage[k])}</span>
              </dd>
            </div>
          );
        })}
      </dl>
      {over ? <p className="text-[12px] text-muted">Usas más de lo que incluye tu plan. No se borra nada, pero no podrás agregar más hasta liberar espacio o cambiar de plan.</p> : null}
    </>
  );
}

const SUBSCRIPTION_PILL: Record<NonNullable<BillingOverview['subscription']>['status'], { kind: PillKind; label: string }> = {
  active: { kind: 'ok', label: 'Activo' },
  past_due: { kind: 'warn', label: 'Pago pendiente' },
  cancelled: { kind: 'muted', label: 'Cobro detenido' },
  expired: { kind: 'muted', label: 'Vencido' },
};

/** El plan de hoy: nombre, estado, lo que se cobra, hasta cuándo está pagado y cuánto se usa de él. */
function CurrentPlan({ d }: { d: BillingOverview }) {
  const sub = d.subscription;
  const next = d.plans.find((p) => p.id === sub?.next_plan_id);
  const listed = d.plans.find((p) => p.id === d.plan?.id);
  const price = sub?.price && sub.currency && sub.billing_period ? { amount: sub.price, currency: sub.currency, period: sub.billing_period } : listed ? { amount: listed.price_amount, currency: listed.currency, period: listed.billing_period } : null;
  const pillOf = sub ? SUBSCRIPTION_PILL[sub.status] : d.plan ? SUBSCRIPTION_PILL.active : null;
  return (
    <div className="grid gap-4 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h3 className="text-[12px] font-bold tracking-wide text-muted uppercase">Plan actual</h3>
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[20px] font-bold">{d.plan ? d.plan.name : 'Prueba gratuita'}</p>
            {pillOf ? <Pill kind={pillOf.kind}>{pillOf.label}</Pill> : null}
          </div>
          {d.plan && price ? <p className="text-[13px] text-muted">{money(price.amount, price.currency)} {PERIOD_LABEL[price.period]}</p> : null}
          {sub?.status === 'active' ? <p className="text-[13px] text-muted">Pagado hasta el {day(sub.current_period_end)}</p> : null}
          {sub?.status === 'past_due' ? <p className="text-[13px] text-warn">El último cobro no se pudo hacer. Paga tu plan de nuevo aquí abajo para no quedar en pausa; no se borra nada y la cuenta se reactiva sola al pagar.</p> : null}
          {sub?.status === 'cancelled' ? (
            <p className="text-[13px] text-muted">
              {next ? `Elegiste bajar a ${next.name}. ` : 'El cobro automático está detenido. '}Tu plan está pagado hasta el {day(sub.current_period_end)}. Después tienes 3 días para pagar {next ? next.name : 'un plan'}; si no, la cuenta queda en pausa, sin borrar nada.
            </p>
          ) : null}
        </div>
        {d.plans.length > 0 ? (
          <Button className="max-md:!min-h-[44px]" onClick={() => document.getElementById('planes')?.scrollIntoView?.({ behavior: 'smooth' })}>{d.plan ? 'Cambiar de plan' : 'Ver planes'}</Button>
        ) : null}
      </div>
      <Usage usage={d.usage} />
    </div>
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
        <div className="grid gap-1">
          <h2 className="text-[18px] font-bold">Plan y créditos IA</h2>
          <p className="text-[13px] text-muted">Tu plan, lo que ya usas y cómo recargar créditos para los agentes de IA.</p>
        </div>
        {back === 'listo' ? <Alert kind="ok">Recibimos tu pago. En cuanto la pasarela lo confirme, se activa tu plan o se suman tus créditos (suele tardar unos segundos).</Alert> : null}
        {back === 'cancelado' ? <Alert kind="info">No se hizo ningún cobro. Puedes intentarlo de nuevo cuando quieras.</Alert> : null}
        {q.isLoading ? <Spinner label="Cargando tu plan" /> : null}
        {q.isError && !d ? <Alert>{friendlyError(q.error, 'No pudimos cargar tu plan.')}</Alert> : null}
        {d ? (
          <>
            <CurrentPlan d={d} />
            <div id="planes" className="grid gap-2">
              <h2 className="text-[14px] font-bold">Planes</h2>
              <PlanChoices data={d} />
            </div>
            <CreditsOverview data={d} />
            {d.orders.some((o) => o.status === 'pending') ? (
              <div>
                <h2 className="text-[14px] font-bold">Compras por terminar</h2>
                <OrderList orders={d.orders.filter((o) => o.status === 'pending')} label="Compras por terminar" empty="" />
              </div>
            ) : null}
            <Link to="/settings/payment" className="justify-self-start py-1 text-[13px] font-semibold text-accent underline max-md:min-h-[44px] max-md:py-3">Suscripción, método de pago y tus pagos</Link>
            <p className="text-[12px] text-muted">El pago se hace en la página de la pasarela: tus datos de tarjeta nunca pasan por Sales Smart.</p>
          </>
        ) : null}
      </section>
    </div>
  );
}
