import { shortDateTime } from '../../lib/format';
import type { FollowUpChain, FollowUpMark, FollowUpPanel, FollowUpStatus, FollowUpStep } from '../../lib/types';
import { compactSpan } from './inboxFormat';

/** Cuánto tiempo se muestra «Respondió al paso N» en la fila y la barra (D5 del informe: 48 h). */
export const REPLIED_CHIP_MS = 48 * 3_600_000;

export const STATUS_LABEL: Record<FollowUpStatus, string> = {
  active: 'Activo',
  paused: 'En pausa',
  finished_no_reply: 'Terminó sin respuesta',
  replied: 'Respondió',
  cancelled: 'Cancelado',
};

/** Por qué terminó una cadena cancelada, dicho para quien atiende. */
const ENDED: Record<string, string> = {
  client_replied: 'el cliente respondió',
  human_intervened: 'una persona escribió',
  agent_stopped: 'el agente dejó de atender',
  conversation_closed: 'la conversación se finalizó',
  owner_changed: 'cambió quien atiende',
  consent_revoked: 'el contacto pidió no ser contactado',
  agent_unavailable: 'el agente dejó de estar disponible',
  disabled: 'se deshabilitó el seguimiento del agente',
  step_removed: 'se quitó el paso de la secuencia',
  stage_changed: 'la oportunidad salió de la etapa',
  superseded: 'empezó otro seguimiento',
  window_closed: 'se cerró la ventana de 24 h de WhatsApp',
  template_unavailable: 'la plantilla ya no estaba disponible',
  no_credits: 'la empresa se quedó sin créditos de IA',
  daily_limit: 'se llegó al límite diario de seguimientos',
  channel_unavailable: 'la conexión dejó de estar activa',
  cancelled_by_user: 'una persona lo canceló',
  sequence_finished: 'se enviaron todos los pasos',
};
export const endedText = (reason: string | null): string | null => (reason ? (ENDED[reason] ?? null) : null);

const MODE: Record<string, string> = { ai: 'Mensaje de la IA', fixed_text: 'Texto fijo', none: 'Iniciar una automatización' };
export const modeLabel = (mode: string): string => MODE[mode] ?? 'Mensaje';

export const STEP_STATUS: Record<FollowUpStep['status'], string> = {
  pending: 'Pendiente',
  upcoming: 'Siguiente',
  sent: 'Enviado',
  skipped: 'Omitido',
  cancelled: 'Cancelado',
};

/** «Sin respuesta desde hace 3 h» (nada si no hay un mensaje del equipo sin contestar). */
export const silenceText = (since: string | null, now: number): string | null => (since ? `Sin respuesta desde hace ${compactSpan(Math.max(0, now - Date.parse(since)))}` : null);

/** El paso en curso de una cadena viva, contado desde 1 (el último enviado + 1, sin pasar del total). */
export const currentStep = (c: Pick<FollowUpChain, 'step' | 'total'>): number => Math.min(c.total, c.step + 1);

/** «Paso 2 de 3» de una cadena viva; «3 de 3 enviados» al terminar. */
export function progressText(c: FollowUpChain): string {
  if (c.status === 'active' || c.status === 'paused') return `Paso ${currentStep(c)} de ${c.total}`;
  return `${c.step} de ${c.total} ${c.step === 1 ? 'enviado' : 'enviados'}`;
}

/** La marca de la fila de la lista (ADR-87, ADR-88): el ícono de la IA y un número, como en el prototipo; lo completo va en `label` (nombre accesible y título). `null` = nada que mostrar. */
export interface RowChip { tone: 'ok' | 'warn' | 'muted'; paused: boolean; text: string; label: string }

/**
 * Qué dice la fila de la lista del Inbox sobre el seguimiento: en curso (verde) y en pausa (con el ícono de pausa) «paso/total»; «sin respuesta» (gris) mientras sea la cadena vigente; «respondió»
 * solo 48 h, con el paso al que respondió. Lo cancelado no se marca.
 */
export function rowChip(m: FollowUpMark | null | undefined, now: number): RowChip | null {
  if (!m) return null;
  const n = `${m.step}/${m.total}`;
  if (m.status === 'active') return { tone: 'ok', paused: false, text: n, label: `Seguimiento con IA en curso: paso ${m.step} de ${m.total}${m.next_send_at ? `, próximo envío ${shortDateTime(m.next_send_at)}` : ''}` };
  if (m.status === 'paused') return { tone: 'warn', paused: true, text: n, label: `Seguimiento con IA en pausa: paso ${m.step} de ${m.total}` };
  if (m.status === 'finished_no_reply') return { tone: 'muted', paused: false, text: n, label: 'El seguimiento con IA terminó y el cliente no respondió' };
  if (m.status === 'replied' && m.replied_at && now - Date.parse(m.replied_at) < REPLIED_CHIP_MS) {
    const step = m.replied_step ?? m.step;
    return { tone: step > 0 ? 'ok' : 'muted', paused: false, text: String(step), label: `El cliente respondió al paso ${step} del seguimiento con IA` };
  }
  return null;
}

/** Lo que la barra del chat dice y ofrece, calculado aparte para probarlo (la pantalla solo lo dibuja). */
export type BarModel =
  | { kind: 'none' }
  | { kind: 'offer'; text: string }
  | { kind: 'live'; paused: boolean; text: string; detail: string | null }
  | { kind: 'ended'; text: string; again: boolean };

export function barModel(p: FollowUpPanel, now: number): BarModel {
  const chain = p.chain;
  if (chain && (chain.status === 'active' || chain.status === 'paused')) {
    const paused = chain.status === 'paused';
    const next = !paused && chain.next_send_at ? `Próximo envío: ${shortDateTime(chain.next_send_at)}` : paused ? 'Los envíos están detenidos hasta que lo reanudes' : null;
    return { kind: 'live', paused, text: `Seguimiento con IA · ${paused ? 'en pausa · ' : ''}${progressText(chain)}`, detail: next };
  }
  if (chain?.status === 'finished_no_reply') {
    return { kind: 'ended', text: 'El seguimiento terminó y el cliente no respondió.', again: p.can.activate };
  }
  if (chain?.status === 'replied' && chain.replied_at && now - Date.parse(chain.replied_at) < REPLIED_CHIP_MS) {
    return { kind: 'ended', text: chain.replied_step ? `El cliente respondió al paso ${chain.replied_step} del seguimiento.` : 'El cliente respondió al seguimiento.', again: false };
  }
  if (p.can.activate) return { kind: 'offer', text: silenceText(p.silent_since, now) ?? 'El cliente no ha respondido' };
  return { kind: 'none' };
}
