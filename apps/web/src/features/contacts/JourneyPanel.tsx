import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { money } from '../../lib/format';
import { Alert, Spinner } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { adIdsOf, adOfTouch, useAdCreatives, type AdCreative } from './useAdCreatives';

export type JourneyType = 'click' | 'form' | 'message' | 'lead' | 'registration' | 'appointment_scheduled' | 'appointment_completed' | 'appointment_cancelled' | 'sale' | 'sale_cancelled';
export interface JourneyStep {
  type: JourneyType;
  at: string;
  first: boolean;
  last: boolean;
  source: string | null;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  ad_id: string | null;
  detail: string | null;
  starts_at: string | null;
  amount: string | null;
  currency: string | null;
}

const LOOK: Record<JourneyType, { title: string; mark: string; kind: PillKind }> = {
  click: { title: 'Clic en el anuncio', mark: '↗', kind: 'info' },
  form: { title: 'Llenó el formulario', mark: '✎', kind: 'info' },
  message: { title: 'Escribió por primera vez', mark: '✉', kind: 'info' },
  lead: { title: 'Lead', mark: '★', kind: 'info' },
  registration: { title: 'Registro completado', mark: '✓', kind: 'info' },
  appointment_scheduled: { title: 'Cita agendada', mark: '◷', kind: 'warn' },
  appointment_completed: { title: 'Asistió a la cita', mark: '✓', kind: 'ok' },
  appointment_cancelled: { title: 'Cita cancelada', mark: '×', kind: 'crit' },
  sale: { title: 'Venta cerrada', mark: '$', kind: 'ok' },
  sale_cancelled: { title: 'Venta anulada', mark: '×', kind: 'crit' },
};
const TONE: Record<PillKind, string> = { accent: 'bg-accent-soft text-accent', info: 'bg-info-soft text-info', ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', crit: 'bg-crit-soft text-crit', muted: 'bg-surface2 text-muted' };
/** Con más pasos que estos se muestran el principio y el final; el resto se abre con un botón. */
const FOLD_FROM = 9;
const DAY = 86_400_000;
const when = (iso: string): string => new Date(iso).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });
/** Cuánto pasó entre dos pasos, en palabras; null si fue casi seguido. */
export function gapLabel(from: string, to: string): string | null {
  const ms = Date.parse(to) - Date.parse(from);
  if (ms < 3_600_000) return null;
  if (ms < DAY) { const h = Math.floor(ms / 3_600_000); return `${h} ${h === 1 ? 'hora' : 'horas'}`; }
  const d = Math.floor(ms / DAY);
  return `${d} ${d === 1 ? 'día' : 'días'}`;
}

/** Título de un clic: el de un anuncio, o una llegada desde otra fuente. */
const clickTitle = (s: JourneyStep): string => (s.ad_id || s.ad || adIdsOf(s).length > 0 || s.source === 'meta_ctwa' ? 'Clic en el anuncio' : 'Llegó a la página');

/** El anuncio del clic: miniatura y nombres. Sin miniatura no se dibuja ningún hueco: se leen los nombres. */
function AdOfClick({ s, items }: { s: JourneyStep; items: Record<string, AdCreative> | undefined }) {
  const { ad, name, campaign, adset, hint } = adOfTouch(s, items);
  if (!name && !campaign && !adset && !hint && !ad?.thumbnail_url) return s.source ? <p className="text-[12.5px] text-muted">Desde {s.source}</p> : null;
  return (
    <div className="mt-1 flex gap-2.5 rounded-xl border border-line bg-surface2 p-2">
      {ad?.thumbnail_url ? <img src={ad.thumbnail_url} alt={`Miniatura del anuncio${name ? ` «${name}»` : ''}`} width={56} height={56} loading="lazy" className="size-14 shrink-0 rounded-lg border border-line object-cover" /> : null}
      <div className="grid min-w-0 content-center gap-0.5 text-[12.5px]">
        {name ? <span className="break-words text-[13px] font-semibold">{name}</span> : null}
        {campaign ? <span className="break-words text-muted">Campaña: {campaign}</span> : null}
        {adset ? <span className="break-words text-muted">Conjunto: {adset}</span> : null}
        {hint ? <span className="text-muted">{hint}</span> : null}
      </div>
    </div>
  );
}

function Step({ s, items, gap, end }: { s: JourneyStep; items: Record<string, AdCreative> | undefined; gap: string | null; end: boolean }) {
  const look = LOOK[s.type];
  const extra: ReactNode =
    s.type === 'click' ? <AdOfClick s={s} items={items} />
    : s.type === 'sale' || s.type === 'sale_cancelled' ? (
      <p className="text-[13px]">{s.amount ? <b className={s.type === 'sale' ? 'text-ok' : 'text-muted line-through'}>{money(s.amount, s.currency ?? 'USD')}</b> : null}{s.detail ? <span className="text-muted">{s.amount ? ' · ' : ''}{s.detail}</span> : null}</p>
    )
    : s.detail || s.starts_at ? <p className="break-words text-[12.5px] text-muted">{[s.detail, s.type === 'appointment_scheduled' && s.starts_at ? `para el ${when(s.starts_at)}` : null].filter(Boolean).join(', ')}</p>
    : null;
  return (
    <li className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 pb-4 last:pb-0">
      {end ? null : <span aria-hidden="true" className="absolute bottom-0 left-[13px] top-7 w-0.5 bg-line" />}
      <span aria-hidden="true" className={`grid size-7 place-items-center rounded-full text-[13px] font-bold ${TONE[look.kind]}`}>{look.mark}</span>
      <div className="grid min-w-0 gap-0.5 pt-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13.5px] font-semibold">{s.type === 'click' ? clickTitle(s) : look.title}</span>
          {s.first ? <Pill kind="info">Primer clic</Pill> : null}
          {s.last && !s.first ? <Pill kind="info">Último clic</Pill> : null}
        </div>
        <span className="text-[12px] text-muted">{when(s.at)}{gap ? ` · ${gap} después` : ''}</span>
        {extra}
      </div>
    </li>
  );
}

/**
 * «Recorrido» del contacto (ADR-107): del primer clic en un anuncio hasta la venta, en orden. Solo lectura; el servidor aplica el alcance por persona (un asesor no ve citas ni ventas de otros).
 */
export function JourneyPanel({ contactId }: { contactId: string }) {
  const q = useQuery({ queryKey: ['contact-journey', contactId], retry: false, queryFn: () => api<{ steps: JourneyStep[] }>(`/contacts/${contactId}/journey`) });
  const ads = useAdCreatives((q.data?.steps ?? []).flatMap(adIdsOf));
  const [all, setAll] = useState(false);
  if (q.isPending) return <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando el recorrido" /></div>;
  if (q.isError) return <Alert>{friendlyError(q.error, 'No se pudo cargar el recorrido')}</Alert>;
  const steps = q.data.steps;
  if (steps.length === 0) return <p className="py-3 text-[13px] text-muted">Todavía no hay pasos registrados para este contacto.</p>;
  const folded = !all && steps.length > FOLD_FROM;
  const shown = folded ? [...steps.slice(0, 3), ...steps.slice(-5)] : steps;
  const click = steps.find((s) => s.type === 'click');
  const sale = [...steps].reverse().find((s) => s.type === 'sale');
  const total = click && sale ? gapLabel(click.at, sale.at) : null;
  return (
    <section aria-label="Recorrido del cliente" className="grid gap-3">
      {total ? <p className="rounded-xl bg-ok-soft px-3 py-2 text-[12.5px] font-semibold text-ok">Del primer clic a la venta: {total}</p> : null}
      <ol className="grid">
        {shown.map((s, i) => (
          <Step key={`${s.type}-${s.at}-${i}`} s={s} items={ads.data?.items} gap={i > 0 && !(folded && i === 3) ? gapLabel(shown[i - 1]!.at, s.at) : null} end={i === shown.length - 1} />
        ))}
      </ol>
      {folded ? <button type="button" onClick={() => setAll(true)} className="min-h-11 justify-self-start text-[12.5px] font-semibold text-accent hover:underline">Ver los {steps.length} pasos</button> : null}
    </section>
  );
}
