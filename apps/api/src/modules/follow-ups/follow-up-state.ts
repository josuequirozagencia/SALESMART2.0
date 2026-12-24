/**
 * Reglas PURAS del estado del seguimiento como dato (ADR-87). Sin base de datos ni reloj: lo que se prueba aquí es exactamente lo que decide el servicio de estado.
 *
 * Una «cadena» es una secuencia de pasos de seguimiento de UNA conversación. Su `status`:
 *   active ⇄ paused · active|paused → finished_no_reply | replied | cancelled · finished_no_reply → replied (dentro de la ventana de recuperación)
 */

export type ChainStatus = 'active' | 'paused' | 'finished_no_reply' | 'replied' | 'cancelled';
export type ChainOrigin = 'auto' | 'manual' | 'form' | 'stage';
export type SilenceKind = 'never_replied' | 'stopped_replying';

/** Por qué terminó una cadena (los motivos que el motor ya produce, más los de las acciones de una persona y el fin natural). */
export type EndedReason =
  | 'client_replied'
  | 'human_intervened'
  | 'agent_stopped'
  | 'conversation_closed'
  | 'owner_changed'
  | 'consent_revoked'
  | 'agent_unavailable'
  | 'disabled'
  | 'step_removed'
  | 'superseded'
  | 'window_closed'
  | 'no_credits'
  | 'daily_limit'
  | 'channel_unavailable'
  | 'attachment_unavailable'
  | 'attachment_infected'
  | 'sequence_finished'
  | 'cancelled_by_user'
  | 'client_replied_early'
  | 'stage_changed';

/** Cuánto después de terminar sin respuesta todavía cuenta como «recuperado» que el cliente escriba (pasado esto es una conversación normal). */
export const RECOVERY_WINDOW_MS = 7 * 24 * 3_600_000;
/** Cuánto tiempo se muestra «Respondió al paso N» en la lista (el filtro «Respondió» sigue disponible después). */
export const REPLIED_CHIP_MS = 48 * 3_600_000;

/** `never_replied` si el contacto jamás escribió en la conversación. Los mensajes recuperados («ponerse al día») SÍ cuentan: son mensajes reales del cliente. */
export function silenceKindOf(inboundMessages: number): SilenceKind {
  return inboundMessages > 0 ? 'stopped_replying' : 'never_replied';
}

export const isLive = (s: ChainStatus): boolean => s === 'active' || s === 'paused';

/** ¿Un mensaje del cliente que llega ahora cambia esta cadena? Viva: sí. Terminada sin respuesta: solo dentro de la ventana de recuperación. */
export function replyApplies(chain: { status: ChainStatus; endedAt: Date | null }, at: Date): 'replied' | 'recovered' | null {
  if (isLive(chain.status)) return 'replied';
  if (chain.status === 'finished_no_reply' && chain.endedAt && at.getTime() - chain.endedAt.getTime() <= RECOVERY_WINDOW_MS) return 'recovered';
  return null;
}

/** El estado y el motivo con que termina una cadena cuando un paso se resuelve. `sequenceDone`: ya no hay otro paso que armar. */
export function endOfChain(i: { stepStatus: 'sent' | 'skipped' | 'cancelled'; reason: string | null; endsChain: boolean; sequenceDone: boolean }): { status: 'finished_no_reply' | 'replied' | 'cancelled'; reason: EndedReason } | null {
  if (i.stepStatus === 'cancelled') {
    if (i.reason === 'client_replied') return { status: 'replied', reason: 'client_replied' };
    return { status: 'cancelled', reason: (i.reason ?? 'agent_unavailable') as EndedReason };
  }
  if (i.endsChain) return { status: 'cancelled', reason: (i.reason ?? 'channel_unavailable') as EndedReason };
  if (i.sequenceDone) return { status: 'finished_no_reply', reason: 'sequence_finished' };
  return null;
}

// ---------------------------------------------------------------------------------------------- ¿se puede activar a mano?

export type BlockReason =
  | 'no_permission'
  | 'conversation_closed'
  | 'consent_revoked'
  | 'no_agent'
  | 'agent_inactive'
  | 'no_steps'
  | 'disabled'
  | 'already_active'
  | 'client_replied'
  | 'no_messages'
  | 'channel_unavailable'
  | 'channel_unsupported'
  | 'window_closed'
  | 'no_credits';

export const BLOCK_MESSAGE: Record<BlockReason, string> = {
  no_permission: 'No tienes permiso para activar el seguimiento en esta conversación.',
  conversation_closed: 'La conversación está finalizada.',
  consent_revoked: 'El contacto pidió no ser contactado: no se le enviarán mensajes.',
  no_agent: 'Esta conexión no tiene un agente de IA asignado.',
  agent_inactive: 'El agente de esta conexión está apagado.',
  no_steps: 'El agente no tiene pasos de seguimiento configurados. Agrégalos en Agentes IA › Seguimiento.',
  disabled: 'El seguimiento de este agente está deshabilitado. Habilítalo en Agentes IA › Seguimiento.',
  already_active: 'Ya hay un seguimiento activo en esta conversación.',
  client_replied: 'El cliente ya respondió: no hay nada que seguir.',
  no_messages: 'Todavía no hay un mensaje tuyo o del agente al que el cliente deba responder.',
  channel_unavailable: 'La conexión no está activa.',
  channel_unsupported: 'Este canal no admite el seguimiento automático.',
  window_closed: 'En WhatsApp oficial solo se puede enviar texto dentro de las 24 h desde el último mensaje del cliente. Fuera de ese plazo, o si el cliente nunca escribió, agrega una plantilla a los pasos en Agentes IA › Seguimiento.',
  no_credits: 'No hay créditos de IA disponibles.',
};

export interface ActivationFacts {
  readonly canReply: boolean;
  readonly conversation: { readonly status: string; readonly deleted: boolean };
  readonly consent: string | null;
  readonly agent: { readonly exists: boolean; readonly active: boolean; readonly steps: number; readonly enabled: boolean } | null;
  /** Hay una cadena viva (activa o pausada) en la conversación. */
  readonly liveChain: boolean;
  /** El último mensaje no interno de la conversación: su dirección. `null`: no hay ninguno. */
  readonly lastMessage: 'in' | 'out' | null;
  readonly channel: { readonly provider: string; readonly status: string };
  /** ¿Se puede escribir texto libre ahora mismo? (ventana de 24 h de WhatsApp oficial). Si no, el primer paso solo podría salir si la ventana está abierta cuando le toque. */
  readonly windowOpen: boolean;
  readonly hasCredits: boolean;
}

/** `null` si se puede activar; si no, el PRIMER motivo que lo impide (de lo más definitivo a lo más remediable). */
export function activationBlock(f: ActivationFacts): BlockReason | null {
  if (!f.canReply) return 'no_permission';
  if (f.conversation.deleted || f.conversation.status === 'closed') return 'conversation_closed';
  if (f.consent === 'revoked') return 'consent_revoked';
  if (f.liveChain) return 'already_active';
  if (!f.agent || !f.agent.exists) return 'no_agent';
  if (!f.agent.active) return 'agent_inactive';
  if (f.agent.steps === 0) return 'no_steps';
  if (!f.agent.enabled) return 'disabled';
  if (f.channel.status !== 'active') return 'channel_unavailable';
  if (f.channel.provider === 'ghl') return 'channel_unsupported';
  if (f.lastMessage === null) return 'no_messages';
  if (f.lastMessage === 'in') return 'client_replied';
  if (!f.windowOpen) return 'window_closed';
  if (!f.hasCredits) return 'no_credits';
  return null;
}

/** La hora del primer paso de una activación manual: se cuenta DESDE LA ACTIVACIÓN (no desde el último mensaje: pulsar el botón no debe disparar un envío inmediato por un mensaje viejo). */
export function firstDueAt(activatedAt: Date, delayMinutes: number): Date {
  return new Date(activatedAt.getTime() + delayMinutes * 60_000);
}

/** Al reanudar una cadena pausada: lo que ya venció sale en el siguiente tramo abierto (se vuelve a calcular al procesarlo); lo que aún no vence conserva su hora. */
export function dueAfterResume(due: Date, now: Date): Date {
  return due.getTime() > now.getTime() ? due : now;
}
