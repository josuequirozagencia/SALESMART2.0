/**
 * Qué acciones (iniciar conversación y registrar venta) se ofrecen sobre un contacto (ADR-85). La acción se muestra siempre y, cuando no se puede, desactivada con su motivo. El servidor decide de
 * verdad (`sales.create`, alcance de contactos); esto solo explica.
 */
export interface SellAccess {
  allowed: boolean;
  /** Motivo para la persona cuando no se puede; null si se puede. */
  reason: string | null;
}

export function sellAccess(sell: boolean, readOnly: boolean): SellAccess {
  if (sell) return { allowed: true, reason: null };
  return { allowed: false, reason: readOnly ? 'En solo lectura no se pueden registrar ventas' : 'No tienes permiso para registrar ventas' };
}

/** «Iniciar conversación»: mismo criterio (`inbox.reply`). Lo que depende del contacto y de cada conexión lo dice el diálogo. */
export function messageAccess(message: boolean, readOnly: boolean): SellAccess {
  if (message) return { allowed: true, reason: null };
  return { allowed: false, reason: readOnly ? 'En solo lectura no se pueden escribir mensajes' : 'No tienes permiso para escribir mensajes' };
}
