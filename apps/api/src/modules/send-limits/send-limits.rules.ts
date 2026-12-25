/** Reglas puras del tope por contacto (ADR-100). */
export interface SendLimits {
  perDay: number | null;
  perWeek: number | null;
}

export const DAY_MS = 24 * 3_600_000;
export const WEEK_MS = 7 * DAY_MS;

/**
 * Desde cuándo se puede volver a escribir, o `null` si ya se puede. `sent`: las horas de los envíos automáticos sin respuesta de ese contacto, del más reciente al más antiguo.
 */
export function blockedUntil(sent: readonly Date[], limits: SendLimits, now: Date): Date | null {
  let until: number | null = null;
  for (const [max, span] of [[limits.perDay, DAY_MS], [limits.perWeek, WEEK_MS]] as const) {
    if (max === null) continue;
    const inside = sent.filter((d) => d.getTime() > now.getTime() - span);
    if (inside.length < max) continue;
    until = Math.max(until ?? 0, inside[max - 1]!.getTime() + span);
  }
  return until === null ? null : new Date(until);
}
