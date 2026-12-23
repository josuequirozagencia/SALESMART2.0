import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { money } from '../../lib/format';

export interface AiTeamSummary {
  period: { from: string; to: string };
  scope: 'all' | 'own';
  currency: string;
  conversations: { total: number; only_ai: number; only_team: number; both: number; unanswered: number };
  messages: { ai: number; team: number; automatic: number };
  response: { ai: { count: number; median_seconds: number }; team: { count: number; median_seconds: number } };
  handoffs: { total: number; reasons: Array<{ reason: string; count: number }>; taken_by_team: number };
  appointments: { ai: number; team: number; other: number };
  sales: { with_ai: { count: number; revenue: string }; without_ai: { count: number; revenue: string } };
  credits: number | null;
}

/** Lo que hizo la IA frente al equipo en el periodo (ADR-97). */
export function useAiTeam(p: { from: string; to: string }) {
  return useQuery({ queryKey: ['analytics', 'ai-team', p], retry: false, staleTime: 30_000, queryFn: () => api<AiTeamSummary>(`/analytics/ai-team?from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`) });
}

/** Motivos por los que la IA pasa una conversación a una persona, en palabras sencillas. */
const REASONS: Readonly<Record<string, string>> = {
  requested: 'El cliente pidió hablar con una persona',
  turn_limit: 'Llegó al máximo de respuestas seguidas',
  unsupported_media: 'Envió algo que el agente no puede leer',
  ai_error: 'Falló el servicio de IA',
  no_support: 'No encontró respaldo para responder',
  agent_decision: 'El agente decidió pasarla',
  empty_reply: 'El agente no pudo responder',
  no_credits: 'Sin créditos',
  audio_too_long: 'Audio demasiado largo',
  media_blocked: 'Archivo bloqueado',
  daily_limit: 'Límite diario',
  audio_off: 'El agente no escucha audios',
  no_transcription: 'No hay transcripción de audio',
  audio_unreadable: 'No se pudo entender el audio',
};

const n = (v: number): string => v.toLocaleString('es-EC');

/** Un tiempo de espera legible: «45 s», «6 min», «2 h 5 min», «1 d 3 h». */
export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${Math.floor(h / 24)} d`;
}

/**
 * «La IA y tu equipo» (ADR-97): quién atendió a los clientes en el periodo, cuánto esperaron, qué citas y ventas hubo y cuántas veces la IA necesitó a una persona. No aparece si la IA no hizo nada
 * (una empresa sin agente no ve ruido) ni mientras carga o si falla. El asesor ve lo suyo; el administrador, toda la empresa.
 */
export function AiTeamCard({ period }: { period: { from: string; to: string } }) {
  const q = useAiTeam(period);
  const s = q.data;
  if (!s || (s.messages.ai === 0 && s.appointments.ai === 0)) return null;
  const c = s.conversations;
  const time = (t: { count: number; median_seconds: number }): string => (t.count > 0 ? duration(t.median_seconds) : '—');
  const sale = (v: { count: number; revenue: string }): string => `${n(v.count)} · ${money(v.revenue, s.currency)}`;
  const rows: Array<{ label: string; hint?: string; ai: string; team: string }> = [
    { label: 'Conversaciones atendidas', hint: 'En las que solo respondió la IA o solo el equipo', ai: n(c.only_ai), team: n(c.only_team) },
    { label: 'Mensajes enviados', ai: n(s.messages.ai), team: n(s.messages.team) },
    { label: 'Espera típica del cliente', hint: 'La mitad esperó menos; cuenta noches y fines de semana', ai: time(s.response.ai), team: time(s.response.team) },
    { label: 'Citas agendadas', ai: n(s.appointments.ai), team: n(s.appointments.team) },
  ];
  return (
    <section aria-label="La IA y tu equipo" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="min-w-0">
        <h2 className="text-[16px] font-bold">La IA y tu equipo</h2>
        <p className="text-[12.5px] text-muted">{s.scope === 'all' ? 'Toda la empresa' : 'Solo tus conversaciones, citas y ventas'} · en el periodo elegido</p>
      </div>
      <table className="w-full border-collapse text-[13px]">
        <caption className="sr-only">Comparación entre la IA y el equipo</caption>
        <thead>
          <tr className="text-left text-[11.5px] uppercase tracking-wide text-muted"><th scope="col" className="py-1 pr-3"><span className="sr-only">Indicador</span></th><th scope="col" className="w-[24%] py-1 pr-2 text-right">IA</th><th scope="col" className="w-[24%] py-1 text-right">Equipo</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="border-t border-line align-top">
              <th scope="row" className="py-1.5 pr-3 text-left font-semibold">{r.label}{r.hint ? <span className="block text-[11.5px] font-normal text-muted">{r.hint}</span> : null}</th>
              <td className="whitespace-nowrap py-1.5 pr-3 text-right font-mono">{r.ai}</td>
              <td className="whitespace-nowrap py-1.5 text-right font-mono">{r.team}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="grid gap-x-6 gap-y-1 text-[13px] min-[560px]:grid-cols-2">
        <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Atendidas por la IA y el equipo</dt><dd className="font-mono">{n(c.both)}</dd></div>
        <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Sin respuesta todavía</dt><dd className="font-mono">{n(c.unanswered)}</dd></div>
        <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Ventas donde la IA ya había escrito</dt><dd className="text-right font-mono">{sale(s.sales.with_ai)}</dd></div>
        <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Ventas sin la IA</dt><dd className="text-right font-mono">{sale(s.sales.without_ai)}</dd></div>
        <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Veces que una persona tomó el control</dt><dd className="font-mono">{n(s.handoffs.taken_by_team)}</dd></div>
        {s.credits !== null ? <div className="flex justify-between gap-3 border-t border-line pt-1.5"><dt>Créditos de IA gastados</dt><dd className="font-mono">{n(s.credits)}</dd></div> : null}
      </dl>
      {s.handoffs.total > 0 ? (
        <div className="grid gap-1 text-[13px]">
          <h3 className="text-[12px] font-semibold text-muted">La IA pasó a una persona {s.handoffs.total === 1 ? '1 vez' : `${n(s.handoffs.total)} veces`}</h3>
          <ul className="grid gap-0.5">
            {s.handoffs.reasons.map((r) => <li key={r.reason} className="flex justify-between gap-3"><span className="min-w-0">{REASONS[r.reason] ?? 'Otro motivo'}</span><span className="font-mono">{n(r.count)}</span></li>)}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
