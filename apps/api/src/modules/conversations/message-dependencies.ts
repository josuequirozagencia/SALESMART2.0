import { and, eq, inArray } from 'drizzle-orm';
import { messages, type TenantTx } from '../../db';

/** Lo que se le muestra a la persona cuando un mensaje no sale porque falló aquel del que depende. */
export const PREVIOUS_FAILED_TEXT = 'No se envió porque falló un mensaje anterior del que dependía: reintenta primero aquel';

/**
 * ¿Falló alguno de los mensajes de los que depende este (`meta.after_message_ids`)? Un mensaje que acompaña a otro (las fotos de una respuesta) nunca sale solo: el orden de la cola ya hace que
 * espere mientras el anterior siga pendiente; esto cubre el caso en que aquel falló para siempre. La consulta queda acotada a la empresa por RLS.
 */
export async function previousMessageFailed(tx: TenantTx, meta: Record<string, unknown>): Promise<boolean> {
  const raw = meta['after_message_ids'];
  const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  if (ids.length === 0) return false;
  const [row] = await tx.select({ id: messages.id }).from(messages).where(and(inArray(messages.id, ids), eq(messages.status, 'failed'))).limit(1);
  return row !== undefined;
}
