import { Link } from 'react-router-dom';
import { Spinner } from '../../ui/controls';
import { KIND_LABEL, useAiCredits, useCreditsSummary, type CreditsUsage } from '../ai/useAiCredits';
import { CreditPackChoices } from './PlanChoices';
import { money, type BillingOverview } from './useBilling';

const n = (v: number): string => v.toLocaleString('es-EC');
const when = (iso: string): string => new Date(iso).toLocaleDateString('es', { day: 'numeric', month: 'short' });

/** Lo que dura lo disponible, dicho con los datos que hay (sin prometer nada cuando no hubo consumo). */
function pace(u: CreditsUsage): string {
  if (u.available === 0) return 'No te quedan créditos disponibles: los agentes de IA se pausan hasta que haya saldo.';
  if (u.days_left === null) return 'Sin consumo en los últimos 30 días.';
  const days = u.days_left === 0 ? 'menos de un día' : `unos ${n(u.days_left)} ${u.days_left === 1 ? 'día' : 'días'}`;
  return `Te quedan ${days} al ritmo de los últimos 30 días (${n(u.used_30d)} créditos usados).`;
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-surface2 p-3">
      <dt className="text-[12px] text-muted">{label}</dt>
      <dd className="text-[16px] font-bold">{value}</dd>
    </div>
  );
}

function RecentMovements() {
  const q = useAiCredits();
  const items = (q.data?.pages[0]?.items ?? []).slice(0, 5);
  return (
    <div className="grid gap-1">
      <h4 className="text-[12.5px] font-bold text-muted">Historial reciente</h4>
      {items.length === 0 ? <p className="text-[13px] text-muted">{q.isError ? 'No pudimos cargar los movimientos.' : 'Aún no hay movimientos.'}</p> : (
        <ul aria-label="Historial reciente" className="divide-y divide-line">
          {items.map((i) => (
            <li key={i.id} className="flex items-baseline justify-between gap-3 py-2 text-[13px]">
              <span className="min-w-0 break-words">{KIND_LABEL[i.kind]}{i.ref ? ` · ${i.ref}` : ''} <span className="text-[12px] text-muted">{when(i.created_at)}</span></span>
              <b className={`shrink-0 ${i.credits > 0 ? 'text-ok' : 'text-crit'}`}>{i.credits > 0 ? '+' : '−'}{n(Math.abs(i.credits))}</b>
            </li>
          ))}
        </ul>
      )}
      <Link to="/settings/credits" className="justify-self-start py-1 text-[13px] font-semibold text-accent underline max-md:min-h-[44px] max-md:py-3">Ver todos los movimientos</Link>
    </div>
  );
}

function BalanceCard({ paidMonth }: { paidMonth: BillingOverview['credits_paid_month'] }) {
  const q = useCreditsSummary();
  const u = q.data;
  const pct = u && u.reference > 0 ? Math.min(100, Math.round((u.available * 100) / u.reference)) : null;
  const paid = (paidMonth ?? []).map((p) => money(p.amount, p.currency)).join(' + ');
  return (
    <div className="grid content-start gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[15px] font-bold">Créditos IA</h3>
        <span className="text-[12.5px] text-muted">Se descuentan por lo que hacen tus agentes de IA</span>
      </div>
      {q.isLoading ? <Spinner label="Cargando créditos" /> : null}
      {q.isError ? <p className="text-[13px] text-muted">No pudimos cargar tus créditos.</p> : null}
      {u ? (
        <>
          <p className="flex flex-wrap items-baseline gap-2">
            <b className="text-[30px] font-bold">{n(u.available)}</b>
            <span className="text-[13px] text-muted">créditos disponibles{u.held > 0 ? ` · ${n(u.held)} apartados por llamadas en curso` : ''}</span>
          </p>
          {pct !== null ? (
            <div role="img" aria-label={`Queda el ${pct} % de lo que tenías tras la última recarga`} className="h-2.5 overflow-hidden rounded-full bg-surface2">
              <div className={`h-full ${u.low ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
            </div>
          ) : null}
          <p className="text-[12.5px] text-muted">{pace(u)}</p>
          <dl className="grid grid-cols-1 gap-2 min-[560px]:grid-cols-3">
            <Kpi label="Usados en 30 días" value={n(u.used_30d)} />
            <Kpi label="Pagado este mes" value={paid || money('0', 'USD')} />
            <Kpi label="Conversaciones con IA (30 días)" value={n(u.replied_conversations_30d)} />
          </dl>
          {u.low ? <p role="status" className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-[13px] font-medium text-warn">Te queda menos del 30 % de lo que tenías tras la última recarga. Recarga antes de que tus agentes se pausen.</p> : null}
        </>
      ) : null}
      <RecentMovements />
    </div>
  );
}

/** «Créditos IA» y «Comprar créditos», lado a lado en pantallas anchas. */
export function CreditsOverview({ data }: { data: BillingOverview }) {
  return (
    <div className="grid items-start gap-3 min-[1000px]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <BalanceCard paidMonth={data.credits_paid_month} />
      <div className="grid content-start gap-3 rounded-2xl border border-line bg-surface p-4">
        <h3 className="text-[15px] font-bold">Comprar créditos</h3>
        <p className="text-[12.5px] text-muted">Se suman a tu saldo en cuanto se confirma el pago.</p>
        <CreditPackChoices data={data} stacked />
      </div>
    </div>
  );
}
