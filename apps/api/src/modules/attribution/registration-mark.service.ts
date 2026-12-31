import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { Database, metaEvents, type TenantTx } from '../../db';
import { ContactsService, type ContactScope } from '../contacts';
import { SystemTagsService } from '../tags';
import { AttributionService, registrationTagEventId } from './attribution.service';

export interface RegistrationMarkResult {
  registration: boolean;
  /** Igual que en «Lead»: `queued` en camino a Meta, `skipped` sin formulario al que atribuirlo, `none` sin cambio de evento. */
  event: 'queued' | 'skipped' | 'none';
}

const NO_FORM = 'El contacto no llenó un formulario: no hay un registro que contarle a Meta';

/**
 * La etiqueta fija «Registro completado» y su evento `CompleteRegistration` (ADR-107). La pone una persona, una automatización o un formulario que lo tenga encendido (ese camino vive en
 * `AttributionService.onFormLead`). Es siempre un evento de sitio web, con los datos de la última visita del contacto a un formulario; si uno ya salió o está por salir, poner la etiqueta no manda otro.
 */
@Injectable()
export class RegistrationMarkService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(SystemTagsService) private readonly tags: SystemTagsService,
    @Inject(AttributionService) private readonly attribution: AttributionService,
  ) {}

  /** A mano: el contacto se busca con el alcance de la persona (404 uniforme si no lo ve). */
  async set(scope: ContactScope, contactId: string, on: boolean, now = new Date()): Promise<RegistrationMarkResult> {
    return this.db.withTenant(async (tx) => {
      await this.contacts.visibleContactIn(tx, scope, contactId);
      const { event } = await this.markIn(tx, contactId, on, 'manual', now);
      return { registration: on, event };
    });
  }

  /** Dentro de la transacción de quien llama, que ya comprobó que el contacto es de su empresa y visible. */
  async markIn(tx: TenantTx, contactId: string, on: boolean, source: 'manual' | 'automation', now = new Date()): Promise<{ changed: boolean; event: RegistrationMarkResult['event'] }> {
    const changed = await this.tags.setMark(tx, contactId, 'registration', on, source);
    if (!changed) return { changed, event: 'none' };
    const eventId = registrationTagEventId(contactId);
    if (!on) {
      await tx.update(metaEvents).set({ status: 'cancelled', updatedAt: now }).where(and(eq(metaEvents.eventId, eventId), eq(metaEvents.status, 'pending')));
      return { changed, event: 'none' };
    }
    const mine = and(eq(metaEvents.contactId, contactId), eq(metaEvents.type, 'CompleteRegistration'));
    const [out] = await tx.select({ id: metaEvents.id }).from(metaEvents).where(and(mine, inArray(metaEvents.status, ['pending', 'sent']))).limit(1);
    if (out) return { changed, event: 'none' };

    const visit = await this.attribution.lastVisit(tx, contactId);
    const row = {
      status: visit ? 'pending' : 'skipped',
      queueId: visit?.queueId ?? null,
      sendAfter: now,
      attempts: 0,
      lastError: visit ? null : NO_FORM,
      payload: { event_name: 'CompleteRegistration', event_time: Math.floor(now.getTime() / 1000), event_id: eventId, custom_data: {}, ...(visit?.payload ?? { action_source: 'system_generated', user_data: {} }) },
      createdAt: now,
      updatedAt: now,
    };
    // Lo que falló o caducó no se revive aquí (se reintenta desde el panel de eventos); lo cancelado u omitido se vuelve a evaluar
    const saved = await tx
      .insert(metaEvents)
      .values({ ...row, eventId, type: 'CompleteRegistration', contactId })
      .onConflictDoUpdate({ target: [metaEvents.organizationId, metaEvents.eventId], set: row, setWhere: inArray(metaEvents.status, ['cancelled', 'skipped']) })
      .returning({ id: metaEvents.id });
    return { changed, event: saved.length === 0 ? 'none' : visit ? 'queued' : 'skipped' };
  }
}
