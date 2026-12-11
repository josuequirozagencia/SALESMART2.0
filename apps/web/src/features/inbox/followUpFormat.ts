import { shortDateTime } from '../../lib/format';
import type { PillKind } from '../../ui/Pill';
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
  superseded: 'empezó otro seguimiento',
  window_closed: 'se cerró la ventana de 24 h de WhatsApp',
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

/** El chip de la fila de la lista (ADR-87): siempre ícono + texto, nunca solo color. `null` = nada que mostrar. */
export interface RowChip { kind: PillKind; text: string; label: string }

/**
 * Qué dice la fila de la lista del Inbox sobre el seguimiento: en curso y en pausa siempre; «sin respuesta» mientras sea la cadena vigente; «respondió al paso N» solo 48 h. Lo cancelado no se
 * marca. El texto es corto (en el teléfono, aún más) y la etiqueta accesible lo dice completo.
 */
export function rowChip(m: FollowUpMark | null | undefined, now: number, mobile: boolean): RowChip | null {
  if (!m) return null;
  const n = `${m.step}/${m.total}`;
  if (m.status === 'active') return { kind: 'accent', text: mobile ? `IA ${n}` : `Seguimiento ${n}`, label: `Seguimiento con IA en curso: paso ${m.step} de ${m.total}${m.next_send_at ? `, próximo envío ${shortDateTime(m.next_send_at)}` : ''}` };
  if (m.status === 'paused') return { kind: 'warn', text: mobile ? `IA en pausa ${n}` : `Seguimiento en pausa ${n}`, label: `Seguimiento con IA en pausa: paso ${m.step} de ${m.total}` };
  if (m.status === 'finished_no_reply') return { kind: 'muted', text: mobile ? 'IA sin respuesta' : 'Seguimiento sin respuesta', label: 'El seguimiento con IA terminó y el cliente no respondió' };
  if (m.status === 'replied' && m.replied_at && now - Date.parse(m.replied_at) < REPLIED_CHIP_MS) {
    const step = m.replied_step ?? m.step;
    return { kind: 'ok', text: mobile ? `IA respondió ${step}` : `Respondió al paso ${step}`, label: `El cliente respondió al paso ${step} del seguimiento con IA` };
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
