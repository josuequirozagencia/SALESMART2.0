import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Spinner } from '../../ui/controls';
import { SettingsNav } from '../app/SettingsNav';
import { OrderList } from './OrderList';
import { money, PERIOD_LABEL, useBilling, type BillingOverview } from './useBilling';

const day = (iso: string): string => new Date(iso).toLocaleDateString('es', { dateStyle: 'long' });

const LINK = 'inline-flex min-h-[44px] items-center justify-center rounded-[11px] border border-line bg-surface px-4 text-[13px] font-semibold hover:bg-surface2';
const LINK_PRIMARY = 'inline-flex min-h-[44px] items-center justify-center rounded-[11px] bg-accent px-4 text-[13px] font-semibold text-accent-ink';

function Card({ title, aside, children }: { title: string; aside?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[15px] font-bold">{title}</h3>
        {aside ? <span className="text-[12.5px] text-muted">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

function Fact({ term, value }: { term: string; value: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 text-[13.5px]">
      <dt className="text-muted">{term}</dt>
      <dd className="font-bold">{value}</dd>
    </div>
  );
}

/** Qué se cobra, cuándo y si se renueva solo. «Cancelar renovación» todavía no se puede hacer desde la aplicación. */
function Subscription({ d }: { d: BillingOverview }) {
  const sub = d.subscription;
  if (!sub) {
    return (
      <Card title="Suscripción al plan">
        <p className="text-[13px] text-muted">{d.plan ? `Tu plan ${d.plan.name} no tiene un cobro automático.` : 'Estás en la prueba gratuita: todavía no hay ningún cobro.'}</p>
        <div className="mt-auto"><Link to="/settings/billing" className={LINK}>Ver planes</Link></div>
      </Card>
    );
  }
  const period = sub.billing_period;
  const charge = sub.price && sub.currency && period ? money(sub.price, sub.currency) : null;
  const active = sub.status === 'active';
  return (
    <Card title="Suscripción al plan">
      <dl className="grid gap-2">
        <Fact term="Plan" value={d.plan?.name ?? 'Sin plan'} />
        {charge && period ? <Fact term={`Cobro ${period === 'yearly' ? 'anual' : 'mensual'}`} value={`${charge} ${PERIOD_LABEL[period]}`} /> : null}
        <Fact term={active ? 'Próximo cobro' : 'Pagado hasta'} value={day(sub.current_period_end)} />
        <Fact term="Renovación" value={active ? 'Automática' : sub.status === 'past_due' ? 'El último cobro falló' : 'Detenida'} />
      </dl>
      {sub.status === 'past_due' ? <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-[12.5px] text-warn">No pudimos cobrar tu plan. Págalo para no quedar en pausa; no se borra nada.</p> : null}
      <div className="mt-auto flex flex-wrap items-center gap-2">
        {active ? null : <Link to="/settings/billing" className={LINK_PRIMARY}>Pagar ahora</Link>}
        {active ? <Button disabled className="!min-h-[44px]" aria-describedby="sin-cancelar">Cancelar renovación</Button> : null}
      </div>
      {active ? <p id="sin-cancelar" className="text-[12px] text-muted">Cancelar la renovación todavía no se puede hacer desde aquí. Escríbenos y la detenemos.</p> : null}
    </Card>
  );
}

/** Sales Smart no guarda tarjetas: el pago ocurre en la página de la pasarela. */
function PaymentMethod({ available }: { available: boolean }) {
  return (
    <Card title="Método de pago">
      <div className="grid gap-1 rounded-xl border border-dashed border-line-strong bg-surface2 p-4">
        <p className="text-[13.5px] font-bold">Sales Smart no guarda tu tarjeta</p>
        <p className="text-[12.5px] text-muted">Pagas en la página segura de la pasarela. El número, el código de seguridad y el vencimiento nunca pasan por nuestros servidores.</p>
      </div>
      <p className="text-[13px] text-muted">{available ? 'El pago en línea está disponible.' : 'El pago en línea aún no está disponible. Escríbenos para activar tu plan o recargar créditos.'}</p>
    </Card>
  );
}

function PaidCredits({ d }: { d: BillingOverview }) {
  const bought = d.orders.filter((o) => o.kind === 'credits' && o.status === 'paid').slice(0, 3);
  const month = d.credits_paid_month ?? [];
  const spent = month.map((m) => `${money(m.amount, m.currency)} en ${m.credits.toLocaleString('es-EC')} créditos`).join(' + ');
  return (
    <Card title="Consumo pagado (créditos IA)" aside="Recarga cuando la necesites">
      {bought.length === 0 ? <p className="text-[13px] text-muted">Aún no has recargado créditos.</p> : (
        <ul aria-label="Recargas recientes" className="divide-y divide-line">
          {bought.map((o) => (
            <li key={o.id} className="flex flex-wrap justify-between gap-x-3 py-2 text-[13.5px]">
              <span className="min-w-0 break-words">{o.item_name} <span className="text-[12px] text-muted">{day(o.paid_at ?? o.created_at)}</span></span>
              <b>{money(o.amount, o.currency)}</b>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[13px] text-muted">Gasto del mes: {spent || 'nada todavía'}</p>
      <div className="mt-auto flex flex-wrap gap-2">
        <Link to="/settings/billing" className={LINK_PRIMARY}>Comprar créditos</Link>
        <Link to="/settings/credits" className={LINK}>Ver movimientos</Link>
      </div>
    </Card>
  );
}

/** Configuración › Suscripción y pago: cómo se cobra el plan y los créditos, y los pagos hechos. Solo quien administra la empresa. */
export function PaymentPage() {
  const q = useBilling();
  const d = q.data;
  return (
    <div className="grid gap-4">
      <SettingsNav />
      <div className="grid gap-1">
        <h2 className="text-[18px] font-bold">Suscripción y método de pago</h2>
        <p className="text-[13px] text-muted">Cómo se cobra tu plan y tus créditos IA.</p>
      </div>
      {q.isLoading ? <Spinner label="Cargando tus pagos" /> : null}
      {q.isError && !d ? <Alert>{friendlyError(q.error, 'No pudimos cargar tus pagos.')}</Alert> : null}
      {d ? (
        <div className="grid items-stretch gap-3 min-[900px]:grid-cols-2">
          <Subscription d={d} />
          <PaymentMethod available={d.payments_available} />
          <PaidCredits d={d} />
          <Card title="Pagos" aside="Los 10 más recientes">
            <p className="text-[12.5px] text-muted">Sales Smart todavía no emite facturas: aquí ves tus pagos y su estado.</p>
            <OrderList orders={d.orders} label="Pagos" empty="Sin pagos todavía." />
          </Card>
        </div>
      ) : null}
    </div>
  );
}
