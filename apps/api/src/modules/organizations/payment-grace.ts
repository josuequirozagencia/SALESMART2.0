/**
 * Pago fallido del plan (ADR-103, regla del responsable del 2026-12-26): la empresa conserva el acceso 3 días desde el cobro que no pasó, recibe un correo ese día y un recordatorio el día 2,
 * y luego queda en pausa. La pausa no borra nada: al pagar, la cuenta se reactiva sola. Funciones puras: la hora y la fecha del cobro pendiente las pasa quien llama.
 */
const DAY_MS = 86_400_000;
/** Días de acceso que conserva la empresa desde el cobro que no pasó. */
export const PAYMENT_GRACE_DAYS = 3;
/** Día (desde el cobro que no pasó) en que sale el recordatorio por correo. */
export const PAYMENT_REMINDER_DAY = 2;

/** Cuándo queda en pausa una empresa con un cobro pendiente desde `dueAt`. */
export function paymentPauseAt(dueAt: Date): Date {
  return new Date(dueAt.getTime() + PAYMENT_GRACE_DAYS * DAY_MS);
}

/** ¿Está en pausa por falta de pago? Solo cuando pasó la gracia; sin cobro pendiente, nunca. */
export function isPaymentPaused(dueAt: Date | null, now: Date): boolean {
  return dueAt !== null && paymentPauseAt(dueAt).getTime() <= now.getTime();
}

/** ¿Toca el recordatorio? Desde el día 2 del cobro pendiente. */
export function isReminderDue(dueAt: Date, now: Date): boolean {
  return dueAt.getTime() + PAYMENT_REMINDER_DAY * DAY_MS <= now.getTime();
}
