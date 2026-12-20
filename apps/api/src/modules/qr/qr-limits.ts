/**
 * Ritmo de envío de una sesión de WhatsApp por QR (M9.6, ADR-54/ADR-31). Función PURA. NO hay tope diario ni calentamiento (ADR-54, enmienda del 2026-12-20, decisión del responsable): quien conecta por QR
 * acepta el riesgo de que WhatsApp bloquee el número. Queda una sola regla: una pausa mínima entre los mensajes de una misma sesión.
 */
export const MIN_GAP_MS = 4_000;

export type SendGate = { ok: true } | { ok: false; retryAt: Date };

/** ¿Se puede enviar AHORA? `lastSentAt` es la hora del último envío de la sesión; si no pasó la pausa mínima, devuelve cuándo volver a intentar. */
export function sendGate(input: { lastSentAt: Date | null; now: Date }): SendGate {
  if (input.lastSentAt && input.now.getTime() - input.lastSentAt.getTime() < MIN_GAP_MS) return { ok: false, retryAt: new Date(input.lastSentAt.getTime() + MIN_GAP_MS) };
  return { ok: true };
}
