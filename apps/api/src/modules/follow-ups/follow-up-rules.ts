/**
 * Reglas puras de los seguimientos automáticos del agente (v11 S5, ADR-68). Sin base de datos ni reloj: reciben una «foto» de la conversación y deciden. Así lo que se prueba aquí es exactamente lo que decide
 * el motor.
 */

export const SCENARIO = 'stopped_replying' as const;
/** ADR-99: la secuencia de una etapa del pipeline («la oportunidad entra en la etapa»). Es el escenario de sus pasos; la secuencia se guarda con la llave `stageKey`. */
export const STAGE_SCENARIO = 'stage' as const;
export const stageKey = (stageId: string): string => `${STAGE_SCENARIO}:${stageId}`;
/** Una secuencia de etapa no se vuelve a armar en la misma conversación si ya envió algo en este plazo (mover la oportunidad de ida y vuelta no repite mensajes). */
export const STAGE_REARM_MS = 24 * 3_600_000;

/** ¿La conversación ya la atiende una persona? (aceptada, o el agente quedó pausado o la pasó a una persona). */
export function isAttended(conversationStatus: string, agentState: string | null): boolean {
  return conversationStatus === 'working' || conversationStatus === 'waiting' || agentState === 'paused' || agentState === 'handed_off';
}
export const MAX_STEPS = 5;
export const MIN_DELAY_MINUTES = 5;
export const MAX_DELAY_MINUTES = 7 * 24 * 60;
export const MAX_FIXED_TEXT = 1000;
/** Cuánto espera un paso que no pudo salir por algo pasajero antes de reintentar. */
export const RETRY_MS = 60_000;
/** Una tarea que murió a medias deja el paso «tomado»: pasado este tiempo se retoma. */
export const LEASE_MS = 3 * 60_000;
export const RUN_BATCH = 20;

/** Variables propias de los seguimientos, además de las de todo mensaje automático (`message-variables`): el nombre del agente. */
export const OWN_VARIABLES = ['mi_nombre'] as const;

/** Por qué un paso pendiente ya no hace falta. */
export type CancelReason =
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
  | 'stage_changed';

/** Por qué un paso que sí hacía falta no pudo salir. */
export type SkipReason = 'window_closed' | 'no_credits' | 'missing_variable' | 'automation_unavailable' | 'daily_limit' | 'channel_unavailable' | 'ai_unavailable' | 'empty_reply' | 'attachment_unavailable' | 'attachment_infected' | 'template_unavailable';

/** Estos motivos terminan la cadena: los pasos que faltan tampoco podrían salir (la ventana de WhatsApp no se reabre sola, no hay créditos, el canal no sirve o se llegó al tope del día). */
export const ENDS_CHAIN: ReadonlySet<SkipReason> = new Set<SkipReason>(['window_closed', 'no_credits', 'channel_unavailable', 'daily_limit', 'attachment_unavailable', 'attachment_infected']);

export interface RunFacts {
  readonly chainInboundAt: Date;
  readonly ownerId: string | null;
  /** ADR-87: una cadena `manual` la activó una persona a propósito: no exige que el agente esté atendiendo en vivo (suele estar pausado porque esa persona aceptó el chat). ADR-98: una `form` nace del envío de un formulario, antes de que el agente conteste nada: tampoco lo exige. */
  readonly origin?: 'auto' | 'manual' | 'form' | 'stage';
}

/** Lo que hay que saber de la conversación EN ESTE INSTANTE para decidir si un paso todavía hace falta. */
export interface Snapshot {
  readonly conversation: { readonly status: string; readonly deleted: boolean; readonly ownerId: string | null; readonly lastInboundAt: Date | null } | null;
  /** Consentimiento del contacto (`revoked` cancela). */
  readonly consent: string | null;
  /** El agente existe, no está borrado y está activo. */
  readonly agentActive: boolean;
  /** El agente de la conexión de la conversación sigue siendo este. */
  readonly agentLinked: boolean;
  /** Estado del agente en la conversación; `null` si nunca intervino. */
  readonly agentState: string | null;
  /** Una persona escribió (mensaje humano, también desde el teléfono) después de armar la cadena. */
  readonly humanWroteAfterAnchor: boolean;
  readonly enabled: boolean;
  readonly stepExists: boolean;
  /** ADR-99 (solo secuencias de etapa): la oportunidad del contacto ya no está en la etapa. */
  readonly stageLeft?: boolean;
  /** ADR-99: la secuencia de etapa también sale en chats que ya atiende una persona. */
  readonly includeAttended?: boolean;
}

/** `null` si el paso sigue haciendo falta; si no, el motivo por el que se cancela. El orden importa: lo más definitivo primero. */
export function cancelReason(run: RunFacts, s: Snapshot): CancelReason | null {
  const c = s.conversation;
  if (!c || c.deleted || c.status === 'closed') return 'conversation_closed';
  if (s.consent === 'revoked') return 'consent_revoked';
  if (c.lastInboundAt && c.lastInboundAt.getTime() > run.chainInboundAt.getTime()) return 'client_replied';
  if (s.humanWroteAfterAnchor) return 'human_intervened';
  if (run.origin === 'stage') {
    // ADR-99: la arma el movimiento de la oportunidad, no el agente: no exige que esté conversando. En un chat atendido solo sale si la regla lo permite
    if (s.stageLeft) return 'stage_changed';
    if (!s.includeAttended && isAttended(c.status, s.agentState)) return 'agent_stopped';
  } else if (run.origin !== 'manual' && s.agentState !== 'active' && !(run.origin === 'form' && s.agentState === null)) return 'agent_stopped';
  if (c.ownerId !== run.ownerId) return 'owner_changed';
  if (!s.agentActive || !s.agentLinked) return 'agent_unavailable';
  if (!s.enabled) return 'disabled';
  if (!s.stepExists) return 'step_removed';
  return null;
}

/** ¿Hay que armar una cadena nueva? Solo si el cliente escribió después de la última cadena (cada mensaje del cliente gana a lo sumo UNA) y hay un mensaje del cliente al que referirse. */
export function shouldStartChain(i: { lastInboundAt: Date | null; existingChainInboundAts: readonly Date[] }): boolean {
  if (!i.lastInboundAt) return false;
  return !i.existingChainInboundAts.some((d) => d.getTime() === i.lastInboundAt!.getTime());
}

// ---------------------------------------------------------------------------------------------- plantillas de respaldo (ADR-94)

/** Las conexiones cuya ventana de 24 h se salva con una plantilla aprobada: WhatsApp oficial y WhatsApp por el puente de Zernio. */
export function supportsStepTemplate(provider: string, network: string | null): boolean {
  return provider === 'meta_cloud' || (provider === 'zernio' && network === 'whatsapp');
}

/**
 * Qué hacer cuando a un paso con mensaje le toca fuera de la ventana: con plantilla propia para esta conexión, sale la plantilla; sin ella se omite y la cadena solo sigue si algún paso POSTERIOR tiene
 * plantilla (sin ventana y sin plantillas por delante, ya no podría salir nada).
 */
export function outsideWindow(position: number, positionsWithTemplate: readonly number[]): { send: boolean; endsChain: boolean } {
  const send = positionsWithTemplate.includes(position);
  return { send, endsChain: !send && !positionsWithTemplate.some((p) => p > position) };
}

/** La hora de un paso: `ancla + retraso`; si cae fuera del horario, al próximo instante abierto (`next` lo calcula el calendario de la cola; `null` = no hay). */
export function dueAt(anchor: Date, delayMinutes: number): Date {
  return new Date(anchor.getTime() + delayMinutes * 60_000);
}

// ---------------------------------------------------------------------------------------------- archivos de los pasos (v15)

/** Archivos que lleva a lo sumo un paso manual. */
export const MAX_FILES_PER_STEP = 3;
/** Un archivo subido que no se asignó a ningún paso al guardar la secuencia vence a las 24 h. */
export const FILE_UNASSIGNED_TTL_MS = 24 * 60 * 60_000;
/** Pasada esta espera acumulada, un paso por WhatsApp OFICIAL cae fuera de la ventana de 24 h del último mensaje del cliente (se cuenta desde que el agente respondió, que es segundos después). */
export const WINDOW_MINUTES = 24 * 60;

/** Lo que se le dice a quien pone un archivo en un paso que caería fuera de la ventana de WhatsApp oficial. */
export const FILES_OUTSIDE_WINDOW_MESSAGE = 'Después de 24 h por WhatsApp oficial solo puedes enviar una plantilla: este paso cae fuera de la ventana, así que no puede llevar archivos. Quita el archivo o acorta la espera.';
export const FILES_GHL_MESSAGE = 'Por GoHighLevel solo se pueden enviar mensajes de texto: este agente atiende una conexión de GoHighLevel, así que los pasos no pueden llevar archivos.';

/** La espera acumulada (en minutos) hasta cada paso: lo que pasa desde que el agente respondió hasta que le toca. `delays` en orden de paso. */
export function cumulativeMinutes(delays: readonly number[]): number[] {
  let total = 0;
  return delays.map((d) => (total += d));
}

/** ¿Este paso, por su espera acumulada, cae dentro de la ventana de 24 h de WhatsApp oficial? (cuenta desde que el agente respondió; con 24 h justas ya está fuera). */
export function insideOfficialWindow(cumulativeMin: number): boolean {
  return cumulativeMin < WINDOW_MINUTES;
}

export interface OutgoingFile {
  readonly id: string;
  readonly kind: 'image' | 'video' | 'audio' | 'document';
}

export type OutgoingPart = { readonly type: 'text'; readonly body: string } | { readonly type: 'file'; readonly fileId: string; readonly kind: OutgoingFile['kind']; readonly caption: string | null };

/**
 * Los mensajes que sale de un paso con archivos, EN ORDEN (uno por mensaje): si el primero es imagen, video o documento, el texto va como su pie; si es audio (que no lleva pie), el texto va en un
 * mensaje aparte ANTES. Los demás archivos no llevan pie. Sin archivos, solo el texto.
 */
export function planParts(text: string, files: readonly OutgoingFile[]): OutgoingPart[] {
  if (files.length === 0) return [{ type: 'text', body: text }];
  const first = files[0]!;
  const captionable = first.kind !== 'audio';
  const parts: OutgoingPart[] = [];
  if (!captionable) parts.push({ type: 'text', body: text });
  files.forEach((f, i) => parts.push({ type: 'file', fileId: f.id, kind: f.kind, caption: i === 0 && captionable ? text : null }));
  return parts;
}
