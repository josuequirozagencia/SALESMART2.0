import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { appointments, contactTags, contactTouchEvents, Database, sales, tags } from '../../db';
import { ContactsService, type ContactScope } from '../contacts';

export type JourneyStepType =
  | 'click' | 'form' | 'message' | 'lead' | 'registration'
  | 'appointment_scheduled' | 'appointment_completed' | 'appointment_cancelled'
  | 'sale' | 'sale_cancelled';

export interface JourneyStep {
  type: JourneyStepType;
  at: string;
  /** Solo en los clics: el primero y el último que se conocen. */
  first: boolean;
  last: boolean;
  source: string | null;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  ad_id: string | null;
  /** Cita: su tipo y su hora. Venta: el producto. */
  detail: string | null;
  starts_at: string | null;
  amount: string | null;
  currency: string | null;
}

/** Qué parte de la agenda y de las ventas ve quien pregunta: null = nada; `all` = toda la empresa; si no, solo lo suyo. */
export interface JourneyAccess {
  userId: string;
  appointments: 'all' | 'own' | null;
  sales: 'all' | 'own' | null;
}

const MAX = 200;
const KIND: Readonly<Record<string, JourneyStepType>> = { ad_click: 'click', page_visit: 'click', form_submit: 'form', message_in: 'message' };

/**
 * El recorrido del contacto (ADR-107), del primer clic a la venta: junta lo que ya se guarda (toques, etiquetas «Lead» y «Registro completado», citas y ventas) en una sola línea de tiempo. Solo lectura y derivado: no
 * hay una tabla del recorrido que se pueda desfasar. El contacto respeta el alcance de la persona (404) y las citas y ventas, sus propios permisos.
 */
@Injectable()
export class JourneyService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contacts: ContactsService,
  ) {}

  async get(scope: ContactScope, access: JourneyAccess, contactId: string): Promise<{ steps: JourneyStep[] }> {
    return this.db.withTenant(async (tx) => {
      await this.contacts.visibleContactIn(tx, scope, contactId);
      const steps: Array<{ at: Date; step: Partial<JourneyStep> & { type: JourneyStepType } }> = [];
      const touches = await tx.select().from(contactTouchEvents).where(eq(contactTouchEvents.contactId, contactId)).orderBy(asc(contactTouchEvents.occurredAt), asc(contactTouchEvents.id)).limit(MAX);
      for (const t of touches) {
        const type = KIND[t.kind];
        if (type) steps.push({ at: t.occurredAt, step: { type, source: t.source, campaign: t.campaign, adset: t.adset, ad: t.ad ?? t.headline, ad_id: t.adId } });
      }
      const marks = await tx
        .select({ key: tags.systemKey, at: contactTags.setAt })
        .from(contactTags)
        .innerJoin(tags, and(eq(tags.organizationId, contactTags.organizationId), eq(tags.id, contactTags.tagId)))
        .where(and(eq(contactTags.contactId, contactId), inArray(tags.systemKey, ['lead', 'registration'])));
      for (const m of marks) steps.push({ at: m.at, step: { type: m.key as 'lead' | 'registration' } });
      if (access.appointments) {
        const rows = await tx.select().from(appointments).where(and(eq(appointments.contactId, contactId), access.appointments === 'all' ? undefined : eq(appointments.ownerId, access.userId))).orderBy(asc(appointments.createdAt)).limit(MAX);
        for (const a of rows) {
          const info = { detail: a.kind, starts_at: a.startsAt.toISOString() };
          steps.push({ at: a.createdAt, step: { type: 'appointment_scheduled', ...info } });
          if (a.completedAt) steps.push({ at: a.completedAt, step: { type: 'appointment_completed', ...info } });
          if (a.cancelledAt) steps.push({ at: a.cancelledAt, step: { type: 'appointment_cancelled', ...info } });
        }
      }
      if (access.sales) {
        const rows = await tx.select().from(sales).where(and(eq(sales.contactId, contactId), access.sales === 'all' ? undefined : eq(sales.sellerId, access.userId))).orderBy(asc(sales.createdAt)).limit(MAX);
        for (const s of rows) {
          const info = { detail: s.productName, amount: s.amount, currency: s.currency };
          steps.push({ at: s.createdAt, step: { type: 'sale', ...info } });
          if (s.cancelledAt) steps.push({ at: s.cancelledAt, step: { type: 'sale_cancelled', ...info } });
        }
      }
      // Orden estable: lo del mismo instante (el envío, su etiqueta y su cita) queda en el orden en que se agregó
      steps.sort((a, b) => a.at.getTime() - b.at.getTime());
      const clicks = steps.filter((s) => s.step.type === 'click');
      return {
        steps: steps.map((s) => ({
          source: null, campaign: null, adset: null, ad: null, ad_id: null, detail: null, starts_at: null, amount: null, currency: null,
          ...s.step,
          at: s.at.toISOString(),
          first: s === clicks[0],
          last: clicks.length > 0 && s === clicks[clicks.length - 1],
        })),
      };
    });
  }
}
