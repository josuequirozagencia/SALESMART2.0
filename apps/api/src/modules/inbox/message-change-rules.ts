/**
 * Qué se puede editar o eliminar de lo YA enviado (menú de mensajes, Fase 4; ADR-84). Solo WhatsApp por QR tiene un camino real; los demás canales solo cuentan con la ventana previa de ADR-83.
 * Reglas puras y única fuente para la API (que las vuelve a comprobar) y para lo que el menú ofrece.
 */
export const EDIT_WINDOW_MS = 15 * 60_000;
export const DELETE_WINDOW_MS = 2 * 24 * 3_600_000;

const DELETABLE: ReadonlySet<string> = new Set(['text', 'image', 'video', 'audio', 'document']);
const DELIVERED: ReadonlySet<string> = new Set(['sent', 'delivered', 'read']);

export interface ChangeFacts {
  readonly direction: string;
  readonly senderType: string;
  readonly createdBy: string | null;
  readonly kind: string;
  readonly status: string;
  readonly externalId: string | null;
  readonly dispatchedAt: Date | null;
  readonly meta: Record<string, unknown>;
}

/** `not_ours` del cliente, una nota, o algo que no escribió una persona desde Sales Smart · `unavailable` salió sin los datos que WhatsApp pide para cambiarlo. */
export type ChangeRefusal = 'channel' | 'not_ours' | 'deleted' | 'not_sent' | 'unavailable' | 'not_author' | 'kind' | 'too_late';

export type ChangeAction = 'edit' | 'delete';

/** El chat donde WhatsApp dejó el mensaje (se guarda al enviarlo; interno). */
export const remoteJidOf = (meta: Record<string, unknown>): string | null => (typeof meta['remote_jid'] === 'string' ? meta['remote_jid'] : null);

export const isDeleted = (meta: Record<string, unknown>): boolean => typeof meta['deleted'] === 'object' && meta['deleted'] !== null;

/**
 * Por qué no se puede; `null` = se puede. Editar es solo de quien lo escribió (no se ponen palabras en boca de otra persona); eliminar, de quien lo escribió o de quien ve todo.
 * Los permisos de la conversación (quién puede responder, que no esté finalizada) se comprueban aparte.
 */
export function changeRefusal(action: ChangeAction, m: ChangeFacts, provider: string, viewer: { userId: string; viewAll: boolean }, now: Date): ChangeRefusal | null {
  if (provider !== 'evolution' && provider !== 'waha') return 'channel';
  if (m.direction !== 'out' || m.senderType !== 'human' || m.createdBy === null || m.kind === 'note') return 'not_ours';
  if (isDeleted(m.meta)) return 'deleted';
  if (!DELIVERED.has(m.status)) return 'not_sent';
  if (!m.externalId || !m.dispatchedAt || !remoteJidOf(m.meta)) return 'unavailable';
  if (m.createdBy !== viewer.userId && !(action === 'delete' && viewer.viewAll)) return 'not_author';
  if (action === 'edit' ? m.kind !== 'text' : !DELETABLE.has(m.kind)) return 'kind';
  if (now.getTime() >= m.dispatchedAt.getTime() + (action === 'edit' ? EDIT_WINDOW_MS : DELETE_WINDOW_MS)) return 'too_late';
  return null;
}

/** Hasta cuándo se puede (para que el menú lo ofrezca solo mientras sirve); `null` = ahora no se puede. */
export function changeUntil(action: ChangeAction, m: ChangeFacts, provider: string, viewer: { userId: string; viewAll: boolean }, now: Date): Date | null {
  if (changeRefusal(action, m, provider, viewer, now) !== null) return null;
  return new Date(m.dispatchedAt!.getTime() + (action === 'edit' ? EDIT_WINDOW_MS : DELETE_WINDOW_MS));
}
