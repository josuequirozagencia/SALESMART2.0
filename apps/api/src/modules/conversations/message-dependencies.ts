import { and, eq, inArray } from 'drizzle-orm';
import { messages, type TenantTx } from '../../db';

/** Lo que se le muestra a la persona cuando un mensaje no sale porque falló aquel del que depende. */
export const PREVIOUS_FAILED_TEXT = 'No se envió porque falló un mensaje anterior del que dependía: reintenta primero aquel';

/** Cuánto espera un mensaje dependiente antes de volver a mirar si ya salió aquel del que depende. */
export const DEPENDENCY_WAIT_MS = 15_000;

/**
 * Los mensajes de los que depende este (`meta.after_message_ids`): las fotos de una respuesta dependen de su texto. Un mensaje así nunca sale solo: espera mientras el otro siga en cola y falla si aquel
 * falló para siempre. Es la ÚNICA espera entre mensajes que no depende del orden de escritura (en general sale lo que está listo): solo retiene a quien declara la dependencia. Acotado por RLS.
 */
async function dependencyIn(tx: TenantTx, meta: Record<string, unknown>, status: 'failed' | 'queued'): Promise<boolean> {
  const raw = meta['after_message_ids'];
  const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  if (ids.length === 0) return false;
  const [row] = await tx.select({ id: messages.id }).from(messages).where(and(inArray(messages.id, ids), eq(messages.status, status))).limit(1);
  return row !== undefined;
}

export const previousMessageFailed = (tx: TenantTx, meta: Record<string, unknown>): Promise<boolean> => dependencyIn(tx, meta, 'failed');
export const previousMessagePending = (tx: TenantTx, meta: Record<string, unknown>): Promise<boolean> => dependencyIn(tx, meta, 'queued');
