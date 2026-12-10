import { and, inArray, isNull } from 'drizzle-orm';
import { contacts } from './schema';
import type { TenantTx } from './types';

/**
 * Marca que la FICHA de estos contactos cambió (`contacts.updated_at`). «Actualizado» significa «la última vez que cambió un dato de la ficha»: nombre, correo, teléfonos, responsable,
 * consentimiento, etiquetas (personalizadas y del sistema), campos personalizados, empresa vinculada y atribución. NO cuenta llegar o enviar un mensaje, notas, tareas, oportunidades, ventas, citas
 * ni la foto de perfil. Se llama dentro de la transacción de quien cambió el dato, solo cuando de verdad cambió algo; no hay un trigger a propósito (contaría también lo que no es de la ficha).
 */
export async function touchContacts(tx: TenantTx, ids: readonly string[], now: Date = new Date()): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(contacts)
    .set({ updatedAt: now })
    .where(and(inArray(contacts.id, [...new Set(ids)]), isNull(contacts.deletedAt)));
}
