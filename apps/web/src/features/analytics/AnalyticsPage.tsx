import { useMemo, useState } from 'react';
import { saveBlob } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { durationHms, money, shortDate, shortDateTime } from '../../lib/format';
import { Alert, Button, Spinner } from '../../ui/controls';
import { exportReport, useAdvisorExport, useExportsLog, useRefreshExports, useReport, useSetAdvisorExport, type Report, type ReportColumn, type ReportName, type WinningMode } from './useAnalytics';
import { PAGE_TITLE } from '../../ui/PageHeader';
import { useNow } from '../../lib/useNow';
import type { DateFilter } from '../contacts/contactDates';
import { DateRangeFilter } from '../contacts/DateRangeFilter';
import { useCompanyProfile } from '../organization/useCompanyProfile';
import { MAX_PERIOD_DAYS, periodRange } from './periodRange';
import { CampaignsSummaryCard } from '../campaigns/CampaignsSummaryCard';
import { useAdCreatives } from '../contacts/useAdCreatives';
import { AiTeamCard } from './AiTeamCard';
import { FollowUpsSummaryCard } from './FollowUpsSummaryCard';

type TabName = ReportName | 'downloads';
const TABS: ReadonlyArray<{ name: ReportName; label: string }> = [
  { name: 'sales', label: 'Ventas' },
  { name: 'appointments', label: 'Citas' },
  { name: 'funnel', label: 'Embudo' },
  { name: 'advisors', label: 'Asesores' },
  { name: 'winning_ads', label: 'Escalamiento' },
];
const REPORT_LABEL: Record<ReportName, string> = { sales: 'Ventas', appointments: 'Citas', funnel: 'Embudo', advisors: 'Asesores', winning_ads: 'Escalamiento', follow_ups: 'Seguimientos con IA' };
const MODES: ReadonlyArray<{ value: WinningMode; label: string; hint: string }> = [
  { value: 'cohort', label: 'Por llegada', hint: 'Cuenta a quienes llegaron en el periodo y cuántos de ellos ya compraron (aunque la venta sea después).' },
  { value: 'conversion', label: 'Por conversión', hint: 'Cuenta las citas y ventas que ocurrieron en el periodo, sin importar cuándo llegó el contacto.' },
];

/** El texto de una celda según el tipo de su columna (dinero con la moneda de la empresa, personas por su nombre). */
function cell(col: ReportColumn, value: unknown, currency: string): string {
  if (value === null || value === undefined || value === '') return '—';
  if (col.type === 'money') return money(String(value), currency);
  if (col.type === 'duration') return durationHms(Number(value));
  if (col.type === 'person') return typeof value === 'object' && value && 'name' in value ? String((value as { name: string }).name) || '—' : String(value);
  return String(value);
}

/** Solo enlaces https: la dirección del anuncio llega en el mensaje del cliente y no se confía en ella para otra cosa. */
const safeAdHref = (u: string | null | undefined): string | null => (u && /^https:\/\/\S+$/.test(u) ? u : null);

/** La celda «Anuncio» del reporte «Escalamiento» (antes «Anuncio ganador»): miniatura, titular, id completo y enlace al anuncio (v20). Sin miniatura se muestra el nombre o el titular como texto. */
function AdCell({ name, id, creative }: { name: unknown; id: unknown; creative: { headline: string | null; thumbnail_url: string | null; source_url?: string | null; ad_name?: string | null; adset_name?: string | null; campaign_name?: string | null } | undefined }) {
  const title = creative?.ad_name ?? creative?.headline ?? (typeof name === 'string' ? name : 'Anuncio sin título');
  const where = [creative?.campaign_name, creative?.adset_name].filter((x): x is string => !!x).join(' · ');
  const adId = typeof id === 'string' ? id : null;
  const href = safeAdHref(creative?.source_url);
  return (
    <div className="flex items-center gap-2.5">
      {creative?.thumbnail_url ? <img src={creative.thumbnail_url} alt={`Miniatura del anuncio «${title}»`} width={40} height={40} loading="lazy" className="h-10 w-10 shrink-0 rounded-md border border-line object-cover" /> : null}
      <div className="grid min-w-0">
        <span className="break-words">{title}</span>
        {where ? <span className="break-words text-[11.5px] text-muted">{where}</span> : null}
        {adId ? (
          <span className="flex flex-wrap items-center gap-x-2 text-[11.5px] text-muted">
            {/* ID completo: dos anuncios distintos de Meta pueden compartir titular y el principio y el final del número */}
            <span className="select-all font-mono">ID {adId}</span>
            {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="font-semibold text-accent hover:underline">Ver anuncio</a> : null}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function ReportTable({ r }: { r: Report }) {
  const winning = r.report === 'winning_ads';
  const ads = useAdCreatives(winning ? r.rows.map((row) => (typeof row['ad_id'] === 'string' ? row['ad_id'] : null)) : []);
  const right = (c: ReportColumn): string => (c.type === 'money' || c.type === 'number' || c.type === 'duration' ? 'whitespace-nowrap text-right font-mono' : '');
  return (
    <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
      <table className="w-full min-w-[640px] text-[13px]">
        <caption className="sr-only">{r.title}</caption>
        <thead>
          <tr className="border-b border-line text-left text-[12px] text-muted">
            {r.columns.map((c) => <th key={c.key} scope="col" className={`px-3 py-2 font-semibold ${right(c)}`}>{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {r.rows.map((row, i) => (
            <tr key={i} className="border-b border-line last:border-0">
              {r.columns.map((c, ci) => (
                <td key={c.key} className={`px-3 py-2 ${right(c)}`}>
                  {winning && ci === 0 && typeof row['ad_id'] === 'string' ? <AdCell name={row[c.key]} id={row['ad_id']} creative={ads.data?.items[row['ad_id']]} /> : cell(c, row[c.key], r.currency)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {r.totals ? (
          <tfoot>
            <tr className="border-t border-line bg-surface2 font-semibold">
              {r.columns.map((c, i) => <td key={c.key} className={`px-3 py-2 ${right(c)}`}>{r.totals![c.key] !== undefined ? cell(c, r.totals![c.key], r.currency) : i === 0 ? 'Total' : ''}</td>)}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

/**
 * «Descargas» (solo quien administra): el interruptor que permite o no la descarga de reportes al asesor y el registro de cada descarga con quién la hizo. El servidor vuelve a
 * exigir ambas cosas; esto solo lo muestra.
 */
function Downloads() {
  const setting = useAdvisorExport(true);
  const toggle = useSetAdvisorExport();
  const log = useExportsLog(true);
  const items = log.data?.pages.flatMap((p) => p.items) ?? [];
  const on = setting.data?.advisor_export;
  return (
    <div className="grid gap-4">
      <section aria-label="Permiso de descarga" className="grid gap-2 rounded-2xl border border-line bg-surface p-4">
        <label className="flex items-start gap-2 text-[13.5px]">
          <input type="checkbox" role="switch" aria-label="Permitir que los asesores descarguen reportes" className="mt-1" checked={on ?? true} disabled={on === undefined || toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
          <span>
            <b>Permitir que los asesores descarguen reportes</b>
            <span className="block text-[12px] text-muted">{on === false ? 'Desactivado: los asesores siguen viendo su tablero, pero no pueden descargar el CSV. Tú sí puedes.' : 'Activado: el asesor descarga solo lo suyo. Cada descarga queda registrada aquí abajo.'}</span>
          </span>
        </label>
        {setting.isError ? <Alert>{friendlyError(setting.error, 'No se pudo leer el permiso')}</Alert> : null}
        {toggle.isError ? <Alert>{friendlyError(toggle.error, 'No se pudo cambiar el permiso')}</Alert> : null}
      </section>
      <section aria-label="Registro de descargas" className="grid gap-2">
        <h2 className="text-[15px] font-bold">Registro de descargas</h2>
        {log.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando las descargas" /></div> : null}
        {log.isError ? <Alert>{friendlyError(log.error, 'No se pudo cargar el registro')}</Alert> : null}
        {log.isSuccess && items.length === 0 ? <p className="py-6 text-center text-[13.5px] text-muted">Todavía nadie ha descargado un reporte.</p> : null}
        {items.length > 0 ? (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[640px] text-[13px]">
              <caption className="sr-only">Descargas de reportes</caption>
              <thead>
                <tr className="border-b border-line text-left text-[12px] text-muted">
                  {['Fecha', 'Persona', 'Reporte', 'Periodo', 'Filas', 'Alcance'].map((h) => <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id} className="border-b border-line last:border-0">
                    <td className="px-3 py-2">{shortDateTime(r.at)}</td>
                    <td className="px-3 py-2">{r.by?.name || '—'}</td>
                    <td className="px-3 py-2">{REPORT_LABEL[r.report]}</td>
                    <td className="px-3 py-2">{shortDate(r.from)} – {shortDate(new Date(new Date(r.to).getTime() - 1).toISOString())}</td>
                    <td className="px-3 py-2 font-mono">{r.rows}</td>
                    <td className="px-3 py-2">{r.scope === 'all' ? 'Toda la empresa' : 'Solo lo suyo'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {log.hasNextPage ? <div><Button loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>Cargar más</Button></div> : null}
      </section>
    </div>
  );
}

/**
 * Analítica (M6.5, ADR-51): cuatro reportes (ventas, citas, embudo y asesores) del periodo elegido, en la hora de la empresa. El asesor ve lo suyo; el administrador, todo. Descargar
 * el CSV lo puede hacer quien el servidor autorice (el asesor solo si el administrador lo permite) y cada descarga queda registrada; el administrador ve ese registro en «Descargas».
 */
export function AnalyticsPage() {
  const [tab, setTab] = useState<TabName>('sales');
  const [dates, setDates] = useState<DateFilter>({ preset: 'last_30d', from: '', to: '' });
  const [mode, setMode] = useState<WinningMode>('cohort');
  const zone = useCompanyProfile().data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = useNow(60_000);
  const { from, to, cut } = periodRange(dates, zone, now);
  const period = useMemo(() => ({ from, to }), [from, to]);
  const report: ReportName = tab === 'downloads' ? 'sales' : tab;
  const q = useReport(report, period, mode);
  const canExport = q.data?.access.export === true;
  const canManage = q.data?.access.manage === true;
  const refreshLog = useRefreshExports();
  const [exporting, setExporting] = useState<ReportName | null>(null);
  const [error, setError] = useState<string>();

  const download = (name: ReportName): void => {
    setError(undefined);
    setExporting(name);
    exportReport(name, period, mode)
      .then((d) => { saveBlob(d); void refreshLog(); })
      .catch((e: unknown) => setError(friendlyError(e, 'No se pudo descargar el reporte')))
      .finally(() => setExporting(null));
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className={PAGE_TITLE}>Analítica</h1>
        {tab !== 'downloads' ? (
          <div className="flex flex-wrap items-center gap-2">
            <DateRangeFilter label="Periodo" value={dates} onChange={setDates} allowAny={false} />
            {canExport ? <Button loading={exporting === report} disabled={exporting !== null} onClick={() => download(report)}>Descargar CSV</Button> : null}
          </div>
        ) : null}
      </div>
      <div role="tablist" aria-label="Reportes" className="flex flex-wrap gap-1 border-b border-line">
        {TABS.map((t) => (
          <button key={t.name} type="button" role="tab" aria-selected={tab === t.name} onClick={() => setTab(t.name)} className={`-mb-px border-b-2 px-3 py-2 text-[13.5px] font-semibold ${tab === t.name ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'}`}>{t.label}</button>
        ))}
        {canManage ? (
          <button type="button" role="tab" aria-selected={tab === 'downloads'} onClick={() => setTab('downloads')} className={`-mb-px border-b-2 px-3 py-2 text-[13.5px] font-semibold ${tab === 'downloads' ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'}`}>Descargas</button>
        ) : null}
      </div>
      {tab === 'downloads' ? <Downloads /> : (
        <>
          {cut ? <Alert>El periodo puede ser de hasta un año: se muestran los últimos {MAX_PERIOD_DAYS} días del rango.</Alert> : null}
          <AiTeamCard period={period} />
          <CampaignsSummaryCard period={period} />
          <FollowUpsSummaryCard period={period} onDownload={canExport ? () => download('follow_ups') : undefined} downloading={exporting === 'follow_ups'} />
          {q.isPending ? <div className="grid place-items-center py-10 text-muted"><Spinner label="Cargando el reporte" /></div> : null}
          {q.isError ? <Alert>{friendlyError(q.error, 'No se pudo cargar el reporte')}</Alert> : null}
          {error ? <Alert>{error}</Alert> : null}
          {tab === 'winning_ads' ? (
            <fieldset className="grid gap-1">
              <legend className="sr-only">Cómo contar</legend>
              <div className="flex flex-wrap gap-4">
                {MODES.map((m) => (
                  <label key={m.value} className="flex items-center gap-2 text-[13.5px]">
                    <input type="radio" name="winning-mode" value={m.value} checked={mode === m.value} onChange={() => setMode(m.value)} />
                    {m.label}
                  </label>
                ))}
              </div>
              <p className="text-[12px] text-muted">{MODES.find((m) => m.value === mode)!.hint}</p>
            </fieldset>
          ) : null}
          {q.data ? (
            <>
              <p className="text-[12.5px] text-muted">{q.data.rows.length} fila(s) · hora de {q.data.timezone}</p>
              {q.data.truncated ? <Alert kind="info">El reporte tiene más filas de las que se muestran; descarga el CSV o acorta el periodo.</Alert> : null}
              {q.data.rows.length === 0 ? <p className="py-8 text-center text-[13.5px] text-muted">No hay datos en este periodo.</p> : <ReportTable r={q.data} />}
              {q.data.note ? <p className="text-[12px] text-muted">{q.data.note}</p> : null}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
