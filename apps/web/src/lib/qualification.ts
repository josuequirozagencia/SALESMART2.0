/** La calificación de un contacto tal como la devuelven la lista de Contactos, el tablero, el Inbox y los avisos (ADR-102). */
export interface QualificationSummary {
  interest: string;
  wants_schedule: boolean;
  wants_price: boolean;
}

export const wantsText = (q: QualificationSummary): string => [q.wants_schedule ? 'horarios' : '', q.wants_price ? 'precios' : ''].filter(Boolean).join(' y ');
/** Frase completa: para `title` y lectores de pantalla. */
export const qualifiedLabel = (q: QualificationSummary): string => `Prospecto calificado: ${q.interest} (quiere ${wantsText(q)})`;
