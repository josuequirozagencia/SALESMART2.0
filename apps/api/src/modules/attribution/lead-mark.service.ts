import { Inject, Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { contacts, conversations, Database, metaEvents, type TenantTx } from '../../db';
import { ContactsService, type ContactScope } from '../contacts';
import { SystemTagsService } from '../tags';
import { emailHash, leadAlreadyOut, leadEventId, phoneHash } from './attribution.service';
import { MetaSettingsService } from './meta-settings.service';

export interface LeadMarkResult {
  lead: boolean;
  /** `queued`: salió a la cola hacia Meta; `skipped`: se marcó pero no hay a quién atribuirlo (no llegó por un anuncio); `none`: sin cambio de evento (ya estaba, ya había salido o se quitó). */
  event: 'queued' | 'skipped' | 'none';
}

const NO_AD = 'El contacto no llegó por un anuncio de Meta: no hay a quién atribuir el Lead';

/**
 * La etiqueta del sistema «Lead» y su evento hacia Meta, juntos. La coloca una persona (2026-11-23) o una automatización con las condiciones que ponga la empresa (2026-12-29); nada más.
 * El evento sale UNA vez por contacto (`lead-tag:<contacto>`): quitar la etiqueta y volverla a poner no manda otro, y si se quita mientras sigue en cola, se cancela. De dónde sale:
 * 1. el contacto llegó por un anuncio que abre WhatsApp (`ctwa_clid`): evento de mensajería;
 * 2. llenó un formulario que no marca Lead solo: el evento que quedó EN ESPERA (`held`) con los datos de esa visita;
 * 3. ninguna de las dos: se omite con su motivo o, si la empresa lo encendió, sale al pixel como conversión de chat con el teléfono y el correo con huella SHA-256.
 */
@Injectable()
export class LeadMarkService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(SystemTagsService) private readonly tags: SystemTagsService,
    @Inject(MetaSettingsService) private readonly settings: MetaSettingsService,
  ) {}

  /** A mano: el contacto se busca con el alcance de la persona (404 uniforme si no lo ve). */
  async set(scope: ContactScope, contactId: string, on: boolean, now = new Date()): Promise<LeadMarkResult> {
    return this.db.withTenant(async (tx) => {
      await this.contacts.visibleContactIn(tx, scope, contactId);
      const { event } = await this.markIn(tx, contactId, on, 'manual', now);
      return { lead: on, event };
    });
  }

  /** Dentro de la transacción de quien llama, que ya comprobó que el contacto es de su empresa y visible. `changed`: la etiqueta cambió ahora. */
  async markIn(tx: TenantTx, contactId: string, on: boolean, source: 'manual' | 'automation', now = new Date()): Promise<{ changed: boolean; event: LeadMarkResult['event'] }> {
    const changed = await this.tags.setMark(tx, contactId, 'lead', on, source);
    if (!changed) return { changed, event: 'none' };
    const [prior] = await tx.select().from(metaEvents).where(eq(metaEvents.eventId, leadEventId(contactId))).for('update').limit(1);
    if (!on) {
      if (prior?.status === 'pending') await tx.update(metaEvents).set({ status: 'cancelled', updatedAt: now }).where(eq(metaEvents.id, prior.id));
      return { changed, event: 'none' };
    }
    // Lo que ya salió no se repite; lo que esperaba la etiqueta o se canceló antes de salir, sale ahora. Lo omitido se vuelve a evaluar: pudo llegar un clic o encenderse la opción sin clic
    const waiting = prior?.status === 'held' || prior?.status === 'cancelled';
    if (prior && !waiting && (prior.status !== 'skipped' || (await leadAlreadyOut(tx, contactId)))) return { changed, event: 'none' };

    const built = await this.payloadFor(tx, contactId, waiting ? prior.payload : null, now);
    const status = built ? 'pending' : 'skipped';
    const row = { status, sendAfter: now, attempts: 0, lastError: built ? null : NO_AD, payload: built ?? { ...this.base(contactId, now), action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data: {} }, createdAt: now, updatedAt: now };
    if (prior) await tx.update(metaEvents).set(row).where(eq(metaEvents.id, prior.id));
    else {
      const queueId = built?.['action_source'] === 'chat' ? await this.queueOf(tx, contactId) : null;
      await tx.insert(metaEvents).values({ ...row, eventId: leadEventId(contactId), type: 'Lead', contactId, queueId });
    }
    return { changed, event: built ? 'queued' : 'skipped' };
  }

  // La hora del evento es la de la calificación: es el hecho que se le cuenta a Meta (que rechaza los de más de 7 días)
  private base(contactId: string, now: Date): Record<string, unknown> {
    return { event_name: 'Lead', event_time: Math.floor(now.getTime() / 1000), event_id: leadEventId(contactId), custom_data: {} };
  }

  /** El evento a mandar, o null si no hay a quién atribuirlo. `waiting`: el que ya estaba guardado (de un formulario, o cancelado antes de salir). */
  private async payloadFor(tx: TenantTx, contactId: string, waiting: Record<string, unknown> | null, now: Date): Promise<Record<string, unknown> | null> {
    const base = this.base(contactId, now);
    const who = await this.contacts.channelIdentity(tx, contactId);
    const ph = who?.primaryPhone ? { ph: [phoneHash(who.primaryPhone)] } : {};
    const web = waiting?.['action_source'] === 'website' ? waiting : null;
    // El clic guardado en el formulario (`fbc`) es más directo; sin él, manda el del anuncio que abrió el chat
    const webClick = web ? 'fbc' in ((web['user_data'] as Record<string, unknown> | undefined) ?? {}) : false;
    if (who?.ctwaClId && !webClick) return { ...base, action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data: { ...ph, ctwa_clid: who.ctwaClId } };
    if (waiting) return { ...waiting, event_time: base['event_time'] };
    if (!(await this.settings.leadWithoutClick(tx)) || (await leadAlreadyOut(tx, contactId))) return null;
    const [c] = await tx.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
    const userData = { ...ph, ...(c?.email ? { em: [emailHash(c.email)] } : {}) };
    return Object.keys(userData).length > 0 ? { ...base, action_source: 'chat', user_data: userData } : null;
  }

  /** El departamento de su última conversación: decide a qué pixel va (ADR-90). */
  private async queueOf(tx: TenantTx, contactId: string): Promise<string | null> {
    const [chat] = await tx.select({ queueId: conversations.queueId }).from(conversations).where(eq(conversations.contactId, contactId)).orderBy(desc(conversations.createdAt)).limit(1);
    return chat?.queueId ?? null;
  }
}
