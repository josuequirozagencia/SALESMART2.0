import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { Button } from '../../ui/controls';

export interface FollowUpsSummary {
  period: { from: string; to: string };
  scope: 'all' | 'own';
  chains: { started: number; auto: number; manual: number; active: number; paused: number; replied: number; finished_no_reply: number; cancelled: number; recovered: number };
  reply_rate: number;
  steps: Array<{ step: number; sent: number; replied_here: number }>;
  by_agent: Array<{ agent_id: string; agent: string; started: number; replied: number; finished_no_reply: number; steps_sent: number }>;
}

/** Los seguimientos con IA del periodo (ADR-87, Fase 6). */
export function useFollowUpsSummary(p: { from: string; to: string }) {
  return useQuery({ queryKey: ['follow-ups', 'summary', p], retry: false, staleTime: 30_000, queryFn: () => api<FollowUpsSummary>(`/follow-ups/summary?from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`) });
}

const n = (v: number): string => v.toLocaleString('es-EC');
const pct = (v: number): string => `${v.toLocaleString('es-EC', { maximumFractionDigits: 1 })} %`;

function Cell({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="grid gap-0.5 rounded-xl border border-line px-3 py-2">
      <span className="text-[11.5px] font-semibold uppercase tracking-wide text-muted">{label}</span>
      <b className="font-mono text-[20px] leading-tight">{value}</b>
      {detail ? <span className="text-[11.5px] text-muted">{detail}</span> : null}
    </div>
  );
}

/**
 * «Seguimientos del periodo» (ADR-87, Fase 6): cuántos seguimientos con IA empezaron en el periodo, cuántos clientes respondieron y en qué paso, y cuántos terminaron sin respuesta.
 * No aparece si no hubo ninguno (una empresa que no usa seguimientos no ve ruido) ni mientras carga o si falla. El asesor ve lo de sus conversaciones; el administrador, toda la empresa.
 */
export function FollowUpsSummaryCard({ period, onDownload, downloading = false }: { period: { from: string; to: string }; onDownload?: (() => void) | undefined; downloading?: boolean }) {
  const q = useFollowUpsSummary(period);
  const s = q.data;
  if (!s || s.chains.started === 0) return null;
  const c = s.chains;
  return (
    <section aria-label="Seguimientos del periodo" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[16px] font-bold">Seguimientos con IA del periodo</h2>
          <p className="text-[12.5px] text-muted">{s.scope === 'all' ? 'Los de toda la empresa' : 'Solo los de tus conversaciones'} · los que empezaron en el periodo</p>
        </div>
        {onDownload ? <Button loading={downloading} onClick={onDownload} aria-label="Descargar CSV de los seguimientos">Descargar CSV</Button> : null}
      </div>
      <div className="grid grid-cols-2 gap-2 min-[560px]:grid-cols-3 lg:grid-cols-6">
        <Cell label="Empezaron" value={n(c.started)} detail={c.manual > 0 ? `${n(c.manual)} activados a mano` : undefined} />
        <Cell label="Respondieron" value={n(c.replied)} detail={`Respuesta ${pct(s.reply_rate)}`} />
        <Cell label="Sin respuesta" value={n(c.finished_no_reply)} detail="Terminaron sin que el cliente escribiera" />
        <Cell label="En curso" value={n(c.active + c.paused)} detail={c.paused > 0 ? `${n(c.paused)} en pausa` : undefined} />
        <Cell label="Cancelados" value={n(c.cancelled)} detail="Alguien intervino o se canceló" />
        <Cell label="Recuperados" value={n(c.recovered)} detail="Respondieron tras terminar" />
      </div>
      {s.steps.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[320px] border-collapse text-[13px]">
            <caption className="pb-1 text-left text-[12px] font-semibold text-muted">Por paso</caption>
            <thead>
              <tr className="text-left text-[11.5px] uppercase tracking-wide text-muted"><th scope="col" className="py-1 pr-3">Paso</th><th scope="col" className="py-1 pr-3 text-right">Enviados</th><th scope="col" className="py-1 text-right">Respondieron aquí</th></tr>
            </thead>
            <tbody>
              {s.steps.map((r) => <tr key={r.step} className="border-t border-line"><th scope="row" className="py-1 pr-3 text-left font-semibold">Paso {r.step}</th><td className="py-1 pr-3 text-right font-mono">{n(r.sent)}</td><td className="py-1 text-right font-mono">{n(r.replied_here)}</td></tr>)}
            </tbody>
          </table>
        </div>
      ) : null}
      {s.by_agent.length > 1 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px] border-collapse text-[13px]">
            <caption className="pb-1 text-left text-[12px] font-semibold text-muted">Por agente</caption>
            <thead>
              <tr className="text-left text-[11.5px] uppercase tracking-wide text-muted"><th scope="col" className="py-1 pr-3">Agente</th><th scope="col" className="py-1 pr-3 text-right">Empezaron</th><th scope="col" className="py-1 pr-3 text-right">Respondieron</th><th scope="col" className="py-1 text-right">Sin respuesta</th></tr>
            </thead>
            <tbody>
              {s.by_agent.map((a) => <tr key={a.agent_id} className="border-t border-line"><th scope="row" className="py-1 pr-3 text-left font-semibold">{a.agent}</th><td className="py-1 pr-3 text-right font-mono">{n(a.started)}</td><td className="py-1 pr-3 text-right font-mono">{n(a.replied)}</td><td className="py-1 text-right font-mono">{n(a.finished_no_reply)}</td></tr>)}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
