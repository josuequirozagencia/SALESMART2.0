/**
 * Qué acciones de venta se ofrecen sobre un contacto (ADR-85). La acción se muestra siempre y, cuando no se puede, desactivada con su motivo. El servidor decide de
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
