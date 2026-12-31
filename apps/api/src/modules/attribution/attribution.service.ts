import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Database, metaEvents, type TenantTx } from '../../db';
import { NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { channelOf, ContactsService, ContactTouchesService } from '../contacts';
import { AttributionEndpointsService, OrgDirectoryService } from '../organizations';
import { SystemTagsService } from '../tags';
import type { CtwaWebhookDto } from './attribution.dto';
import { MetaSettingsService } from './meta-settings.service';

/** Ventana de gracia del Purchase (ADR-18/45): por defecto 30 min, máximo 24 h. Su pantalla de configuración llega en M6. */
export const DEFAULT_GRACE_MS = 30 * 60_000;
export const MAX_GRACE_MS = 24 * 60 * 60_000;

/** El Lead que sale al poner la etiqueta: uno por contacto, para siempre. */
export const leadEventId = (contactId: string): string => `lead-tag:${contactId}`;
/** ¿Ya salió (o está por salir) un Lead de este contacto? Sirve para no mandar a Meta el mismo dos veces. */
export async function leadAlreadyOut(tx: TenantTx, contactId: string): Promise<boolean> {
  const rows = await tx.select({ id: metaEvents.id }).from(metaEvents).where(and(eq(metaEvents.contactId, contactId), eq(metaEvents.type, 'Lead'), inArray(metaEvents.status, ['pending', 'sent']))).limit(1);
  return rows.length > 0;
}

/** El «Registro completado» que sale al poner la etiqueta: uno por contacto. */
export const registrationTagEventId = (contactId: string): string => `registration-tag:${contactId}`;
/** El de un envío de formulario: sale del identificador del envío para que el Pixel de la página mande el mismo y Meta cuente uno. */
export const registrationEventId = (formEventId: string): string => `reg:${formEventId}`;

/** El `Schedule` de una cita. */
export const scheduleEventId = (appointmentId: string): string => `schedule:${appointmentId}`;

/** Una llegada a la página del formulario desde un anuncio o un enlace con utm. */
export interface LandingVisit {
  at: Date;
  utm: Record<string, string>;
  url: string | null;
}
/** El id del anuncio que la empresa puso en la dirección (`utm_ad_id={{ad.id}}`): solo dígitos; sin reemplazar o raro no cuenta. */
export const adIdOf = (utm: Record<string, string>): string | null => (/^\d{5,30}$/.test(utm['utm_ad_id'] ?? '') ? utm['utm_ad_id']! : null);

/** De dónde sale la atribución de un evento de este contacto: su visita guardada (sitio web) o el anuncio que abrió el chat. */
export interface EventSignal {
  payload: Record<string, unknown>;
  /** El departamento del formulario: decide el pixel (ADR-90). */
  queueId: string | null;
}

const NO_SIGNAL = { action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data: {} } as const;
const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
/** Huella del teléfono como la pide Meta: solo dígitos (sin «+»), SHA-256. El teléfono en claro NUNCA se guarda en el evento. */
export const phoneHash = (e164: string): string => sha256(e164.replace(/\D/g, ''));
export const emailHash = (email: string): string => sha256(email.trim().toLowerCase());

/** Un clic a registrar: lo mismo que el punto de entrada, pero el teléfono puede faltar (WhatsApp por QR con un contacto que solo trae su código `@lid`). */
export type ClickInput = Omit<CtwaWebhookDto, 'phone'> & {
  phone: string | null;
  /** Conexión nuestra por la que entró el clic (ADR-90): decide a qué cuenta de WhatsApp Business se manda. La pone el servidor; el punto de entrada externo no la conoce. */
  channel_account_id?: string | null;
};

export interface RecordResult {
  contactCreated: boolean;
  /** El mismo clic ya estaba registrado: no se cambió nada. */
  duplicate: boolean;
}

/**
 * Atribución de Meta Ads (M3.3, ADR-45): recibe el clic de Click-to-WhatsApp, lo graba en el contacto (primer toque inmutable, último toque que se sobrescribe),
 * pone la etiqueta del sistema `Lead` y deja el evento hacia Meta en la salida (outbox). El envío real llega en M6; aquí solo se encola.
 * `onSaleTagSet` / `cancelPurchase` los llamará el módulo de ventas (M6): se dejan listos y probados.
 */
@Injectable()
export class AttributionService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(ContactTouchesService) private readonly touches: ContactTouchesService,
    @Inject(SystemTagsService) private readonly tags: SystemTagsService,
    @Inject(AttributionEndpointsService) private readonly endpoints: AttributionEndpointsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(MetaSettingsService) private readonly settings: MetaSettingsService,
  ) {}

  /**
   * Entrada del webhook (sin sesión): la empresa sale del punto de entrada (id opaco + secreto), nunca del cuerpo. Un id desconocido, un secreto equivocado
   * o ausente responden igual (404). Abre el contexto de ESA empresa y registra el clic.
   */
  async ingest(endpointId: string, secret: string | undefined, input: CtwaWebhookDto): Promise<RecordResult> {
    const organizationId = secret ? await this.endpoints.resolve(endpointId, secret) : null;
    if (!organizationId) throw new NotFoundError();
    // Empresa suspendida o eliminada (ADR-59 #5): se acepta y se ignora, para que quien llama no reintente ni se entere de nada
    if (!(await this.directory.isOperating(organizationId))) return { contactCreated: false, duplicate: true };
    return TenantContext.run({ organizationId }, () => this.record(input));
  }

  /** Registra un clic dentro del TenantContext de la empresa (lo establece quien llama). Idempotente por `ctwa_cl_id`. */
  async record(input: CtwaWebhookDto, now = new Date()): Promise<RecordResult> {
    return this.db.withTenant((tx) => this.recordIn(tx, input, now));
  }

  /**
   * Registra un clic de anuncio DENTRO de la transacción de quien llama: el punto de entrada externo (`record`) o el aviso de Meta del primer mensaje (`referral`, M6.6). Graba el primer
   * y el último toque del contacto y el historial (`contact_touch_events`); NO encola ningún evento hacia Meta ni pone la etiqueta `Lead` (desde el 2026-11-23 el Lead lo marca una persona: Meta ya cuenta las
   * conversaciones iniciadas y Pasiel manda sus Lead por GoHighLevel). `contactId` evita buscar de nuevo al contacto cuando ya se tiene.
   */
  async recordIn(tx: TenantTx, input: ClickInput, now = new Date(), known?: { id: string; created: boolean }): Promise<RecordResult> {
    const at = input.occurred_at ? new Date(input.occurred_at) : now;
    {
      if (!known && !input.phone) throw new ValidationError([{ path: 'phone', code: 'required', message: 'Falta el teléfono del contacto' }]);
      const { id, created } = known ?? (await this.contacts.findOrCreateByPhone(tx, input.phone!, input.source));
      // El canal se fija UNA vez, cuando el contacto nace con este clic; un clic posterior no lo cambia
      if (created) await this.contacts.setChannelOnCreate(tx, id, channelOf(input.source, input.placement ?? null));
      const touch = await this.contacts.applyTouch(tx, id, {
        ctwaClId: input.ctwa_cl_id,
        source: input.source,
        campaign: input.campaign_name ?? null,
        adset: input.adset_name ?? null,
        ad: input.ad_name ?? null,
        adId: input.ad_id ?? null,
        channelAccountId: input.channel_account_id ?? null,
        at,
      });
      // El historial lleva TODOS los clics (aunque uno viejo no cambie el último toque); es idempotente por el clic
      await this.touches.record(tx, id, { kind: 'ad_click', at, source: input.source, campaign: input.campaign_name, adset: input.adset_name, ad: input.ad_name, adId: input.ad_id, ctwaClid: input.ctwa_cl_id, headline: input.headline, thumbnailUrl: input.thumbnail_url, sourceUrl: input.source_url, originRef: input.ctwa_cl_id, channelAccountId: input.channel_account_id });
      if (touch.duplicate) return { contactCreated: created, duplicate: true };
      // Ni el Lead hacia Meta ni la etiqueta `Lead` salen solos (decisión del responsable, 2026-11-23): el clic queda en el contacto y el historial; el asesor coloca `Lead` a mano (`LeadMarkService`)
      return { contactCreated: created, duplicate: false };
    }
  }

  /**
   * Un formulario público trajo un contacto (M9.1, ADR-09/54). Con `mark` (el formulario marca «Lead» al enviar): etiqueta del sistema `Lead` y evento Lead hacia Meta como evento de **sitio web** (`action_source: website`). El `event_id` es el MISMO que el
   * Pixel de la página usa para deduplicar (lo manda el visitante; si no, uno propio). Los datos del usuario van con huella SHA-256 (teléfono, correo); `fbc`, `fbp`, la IP y el navegador van
   * como los pide Meta (sin huella) y solo si el visitante los trajo. Se envía sin ventana de gracia; sin credenciales de Meta el evento espera pendiente. Idempotente por `event_id`.
   * Sin `mark` no se etiqueta ni sale nada: los datos del envío quedan en un evento EN ESPERA (`held`) y salen cuando una persona o una automatización pone la etiqueta (`LeadMarkService`).
   */
  async onFormLead(tx: TenantTx, lead: { contactId: string; eventId: string; phone: string; email: string | null; fbc: string | null; fbp: string | null; ip: string | null; userAgent: string | null; sourceUrl: string | null; formName: string; queueId?: string | null; utm?: Record<string, string>; visits?: readonly LandingVisit[]; mark: boolean; registration: boolean }, now = new Date()): Promise<void> {
    const userData: Record<string, unknown> = { ph: [phoneHash(lead.phone)] };
    if (lead.email) userData['em'] = [emailHash(lead.email)];
    if (lead.fbc) userData['fbc'] = lead.fbc;
    if (lead.fbp) userData['fbp'] = lead.fbp;
    if (lead.ip) userData['client_ip_address'] = lead.ip;
    if (lead.userAgent) userData['client_user_agent'] = lead.userAgent;
    const payloadFor = (eventId: string): Record<string, unknown> => ({
      event_name: 'Lead',
      event_time: Math.floor(now.getTime() / 1000),
      event_id: eventId,
      action_source: 'website',
      ...(lead.sourceUrl ? { event_source_url: lead.sourceUrl } : {}),
      user_data: userData,
      custom_data: { form: lead.formName },
    });
    if (lead.mark) {
      await tx
        .insert(metaEvents)
        .values({ eventId: lead.eventId, type: 'Lead', contactId: lead.contactId, queueId: lead.queueId ?? null, sendAfter: now, payload: payloadFor(lead.eventId) })
        .onConflictDoNothing();
      // Lo que otro formulario había dejado en espera ya no hace falta: el Lead de este contacto acaba de salir
      await tx
        .update(metaEvents)
        .set({ status: 'skipped', lastError: 'El Lead de este contacto ya salió con otro formulario', updatedAt: now })
        .where(and(eq(metaEvents.eventId, leadEventId(lead.contactId)), eq(metaEvents.status, 'held')));
      await this.tags.apply(tx, lead.contactId, 'lead');
    } else {
      await this.holdLead(tx, lead.contactId, lead.queueId ?? null, payloadFor(leadEventId(lead.contactId)), now);
    }
    if (lead.registration) await this.formRegistration(tx, lead.contactId, lead.queueId ?? null, payloadFor(lead.eventId), lead.eventId, now);
    await this.recordVisits(tx, lead.contactId, lead.visits ?? []);
    // Historial (M6.6): el envío del formulario es un toque; sus utm dicen de qué campaña vino
    const utm = lead.utm ?? {};
    await this.touches.record(tx, lead.contactId, { kind: 'form_submit', at: now, source: 'form', campaign: utm['utm_campaign'], adset: utm['utm_content'], ad: utm['utm_term'], adId: adIdOf(utm), utm, sourceUrl: lead.sourceUrl, originRef: lead.eventId });
  }

  /**
   * Las llegadas a la página que el navegador recordaba (ADR-107), de la más antigua a la más reciente: van al historial y, si dicen de qué campaña o anuncio vinieron, al primer y último toque del contacto.
   * Idempotente: reenviar el formulario no repite una visita.
   */
  private async recordVisits(tx: TenantTx, contactId: string, visits: readonly LandingVisit[]): Promise<void> {
    for (const v of visits) {
      const at = v.at;
      const t = { source: 'landing', campaign: v.utm['utm_campaign'] ?? null, adset: v.utm['utm_content'] ?? null, ad: v.utm['utm_term'] ?? null, adId: adIdOf(v.utm), at };
      const fresh = await this.touches.record(tx, contactId, { ...t, kind: 'page_visit', utm: v.utm, sourceUrl: v.url, originRef: `visit:${sha256(`${at.toISOString()}|${JSON.stringify(v.utm)}`).slice(0, 40)}` });
      if (fresh && (t.campaign || t.adId)) await this.contacts.applyTouch(tx, contactId, { ctwaClId: null, ...t });
    }
  }

  /**
   * El formulario marca «Registro completado»: pone la etiqueta y encola `CompleteRegistration` como evento de sitio web, con los datos de esa visita. Cada envío es un registro; el `event_id` es el que la
   * página anuncia a su Pixel.
   */
  private async formRegistration(tx: TenantTx, contactId: string, queueId: string | null, payload: Record<string, unknown>, formEventId: string, now: Date): Promise<void> {
    const eventId = registrationEventId(formEventId);
    await tx
      .insert(metaEvents)
      .values({ eventId, type: 'CompleteRegistration', contactId, queueId, sendAfter: now, payload: { ...payload, event_name: 'CompleteRegistration', event_id: eventId } })
      .onConflictDoNothing();
    await this.tags.apply(tx, contactId, 'registration');
  }

  /** Los datos de la última visita de este contacto a un formulario (huellas, `fbc`, `fbp`…), tal como se guardaron para Meta. */
  async lastVisit(tx: TenantTx, contactId: string): Promise<EventSignal | null> {
    const [ev] = await tx
      .select({ payload: metaEvents.payload, queueId: metaEvents.queueId })
      .from(metaEvents)
      .where(and(eq(metaEvents.contactId, contactId), sql`${metaEvents.payload}->>'action_source' = 'website'`))
      .orderBy(desc(sql`(${metaEvents.payload}->>'event_time')::bigint`), desc(metaEvents.id))
      .limit(1);
    if (!ev) return null;
    const url = ev.payload['event_source_url'];
    return { queueId: ev.queueId, payload: { action_source: 'website', ...(url ? { event_source_url: url } : {}), user_data: ev.payload['user_data'] ?? {} } };
  }

  /**
   * A quién atribuir la cita o la venta (ADR-107), con la misma regla que el Lead: el clic guardado en el formulario (`fbc`) manda; sin él, el anuncio que abrió el chat; y si no, la visita al formulario sin clic
   * (Meta la empareja por teléfono y correo con huella). null = no hay a quién atribuirlo.
   */
  private async signalFor(tx: TenantTx, contactId: string): Promise<EventSignal | null> {
    const who = await this.contacts.channelIdentity(tx, contactId);
    const visit = await this.lastVisit(tx, contactId);
    if (visit && 'fbc' in (visit.payload['user_data'] as Record<string, unknown>)) return visit;
    if (who?.ctwaClId && who.primaryPhone) return { queueId: null, payload: { action_source: 'business_messaging', messaging_channel: 'whatsapp', user_data: { ph: [phoneHash(who.primaryPhone)], ctwa_clid: who.ctwaClId } } };
    return visit;
  }

  /** Guarda en espera el Lead de un contacto con los datos de su último envío. Si ya salió uno, está por salir o ya tiene la etiqueta, no hay nada que esperar. */
  private async holdLead(tx: TenantTx, contactId: string, queueId: string | null, payload: Record<string, unknown>, now: Date): Promise<void> {
    if ((await this.tags.forContacts(tx, [contactId])).get(contactId)?.some((t) => t.system_key === 'lead')) return;
    if (await leadAlreadyOut(tx, contactId)) return;
    const row = { status: 'held', queueId, payload, lastError: null, sendAfter: now, updatedAt: now };
    await tx
      .insert(metaEvents)
      .values({ ...row, eventId: leadEventId(contactId), type: 'Lead', contactId })
      .onConflictDoUpdate({ target: [metaEvents.organizationId, metaEvents.eventId], set: row, setWhere: inArray(metaEvents.status, ['held', 'skipped']) });
  }

  /**
   * El sistema pone la etiqueta `Venta` a un contacto (lo hará ventas en M6) y se encola el Purchase por el TOTAL de la venta (ADR-18) con ventana de gracia,
   * cancelable mientras esté pendiente. Si el contacto no llegó por un anuncio de Meta no hay a quién atribuir: queda `skipped` (con el motivo).
   * Dentro de la transacción del que llama (la venta). Idempotente por venta.
   */
  async onSaleTagSet(tx: TenantTx, sale: { contactId: string; saleId: string; amount: number; currency: string; queueId?: string | null; graceMs?: number }, now = new Date()): Promise<{ eventId: string; status: 'pending' | 'skipped' }> {
    // La ventana de gracia la define cada empresa (Configuración › Meta); sin configurar, la de por omisión
    const grace = sale.graceMs ?? (await this.settings.graceMs(tx)) ?? DEFAULT_GRACE_MS;
    if (!Number.isFinite(grace) || grace < 0 || grace > MAX_GRACE_MS) throw new ValidationError([{ path: 'graceMs', code: 'invalid', message: 'La ventana de gracia debe estar entre 0 y 24 horas' }]);
    if (!Number.isFinite(sale.amount) || sale.amount < 0) throw new ValidationError([{ path: 'amount', code: 'invalid', message: 'El monto de la venta no es válido' }]);
    await this.tags.apply(tx, sale.contactId, 'sale');
    const signal = await this.signalFor(tx, sale.contactId);
    const eventId = `purchase:${sale.saleId}`;
    const status = signal ? 'pending' : 'skipped';
    await tx
      .insert(metaEvents)
      .values({
        eventId,
        type: 'Purchase',
        contactId: sale.contactId,
        queueId: signal?.queueId ?? sale.queueId ?? null,
        status,
        sendAfter: signal ? new Date(now.getTime() + grace) : now,
        lastError: signal ? null : 'El contacto no llegó por un anuncio de Meta ni por un formulario: no hay a quién atribuir la compra',
        payload: {
          event_name: 'Purchase',
          event_time: Math.floor(now.getTime() / 1000),
          event_id: eventId,
          ...(signal?.payload ?? NO_SIGNAL),
          custom_data: { value: sale.amount, currency: sale.currency },
        },
      })
      .onConflictDoNothing();
    return { eventId, status };
  }

  /**
   * Se agenda una cita (M6.3, ADR-18): el sistema pone la etiqueta `Cita agendada` y se encola el evento `Schedule` por la CITA (no por la etapa del pipeline), sin ventana de
   * gracia. Sin clic de anuncio no hay a quién atribuir: queda `skipped`. Dentro de la transacción de quien llama; idempotente por cita.
   */
  async onAppointmentCreated(tx: TenantTx, appt: { contactId: string; appointmentId: string; startsAt: Date; queueId?: string | null }, now = new Date()): Promise<{ eventId: string; status: 'pending' | 'skipped' }> {
    await this.tags.apply(tx, appt.contactId, 'appointment');
    const signal = await this.signalFor(tx, appt.contactId);
    const eventId = scheduleEventId(appt.appointmentId);
    const status = signal ? 'pending' : 'skipped';
    await tx
      .insert(metaEvents)
      .values({
        eventId,
        type: 'Schedule',
        contactId: appt.contactId,
        queueId: signal?.queueId ?? appt.queueId ?? null,
        status,
        sendAfter: now,
        lastError: signal ? null : 'El contacto no llegó por un anuncio de Meta ni por un formulario: no hay a quién atribuir la cita',
        payload: {
          event_name: 'Schedule',
          event_time: Math.floor(now.getTime() / 1000),
          event_id: eventId,
          ...(signal?.payload ?? NO_SIGNAL),
          custom_data: { appointment_time: appt.startsAt.toISOString() },
        },
      })
      .onConflictDoNothing();
    return { eventId, status };
  }

  /** Cancela el Purchase de una venta si aún está pendiente (dentro de la ventana de gracia). Devuelve true solo si lo canceló ahora. */
  async cancelPurchase(tx: TenantTx, saleId: string): Promise<boolean> {
    const rows = await tx
      .update(metaEvents)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(and(eq(metaEvents.eventId, `purchase:${saleId}`), eq(metaEvents.status, 'pending')))
      .returning({ contactId: metaEvents.contactId });
    const row = rows[0];
    if (!row) return false;
    await writeAudit(tx, { entityType: 'contact', entityId: row.contactId, field: 'meta_purchase', oldValue: 'pending', newValue: 'cancelled', source: 'automation' });
    return true;
  }
}
