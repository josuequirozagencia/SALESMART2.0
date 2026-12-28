import { and, inArray, isNull } from 'drizzle-orm';
import { contactQualifications } from './schema';
import type { TenantTx } from './types';

/** La calificación VIGENTE de un contacto tal como la dicen la tabla de Contactos, la tarjeta del tablero y la fila del Inbox (ADR-102). */
export interface QualificationSummary {
  interest: string;
  wants_schedule: boolean;
  wants_price: boolean;
}

/** Lee la tabla directamente (no el módulo `qualification`) para que contactos, oportunidades y bandeja puedan usarlo sin cerrar un ciclo de módulos. Quien no está calificado no sale en el mapa. */
export async function qualificationSummaries(tx: TenantTx, contactIds: readonly string[]): Promise<Map<string, QualificationSummary>> {
  if (contactIds.length === 0) return new Map();
  const rows = await tx
    .select({ contactId: contactQualifications.contactId, interest: contactQualifications.interest, wantsSchedule: contactQualifications.wantsSchedule, wantsPrice: contactQualifications.wantsPrice })
    .from(contactQualifications)
    .where(and(inArray(contactQualifications.contactId, [...contactIds]), isNull(contactQualifications.removedAt)));
  return new Map(rows.map((r) => [r.contactId, { interest: r.interest, wants_schedule: r.wantsSchedule, wants_price: r.wantsPrice }]));
}
