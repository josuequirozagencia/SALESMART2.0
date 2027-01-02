import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@sales-smart/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { Database, formFields, forms, formSubmissions, tags, type TenantTx } from '../../db';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { FormBookingService, type FormAgenda } from '../appointments';
import { AdReferralsService } from '../ad-referrals';
import { adIdOf, AttributionService, type LandingVisit, registrationEventId, scheduleEventId } from '../attribution';
import { writeAudit } from '../audit';
import { CAPTCHA_VERIFIER, type CaptchaVerifier } from '../auth';
import { channelOfForm, ContactsService } from '../contacts';
import { CustomValuesService } from '../custom-fields';
import { DomainEventBus } from '../events';
import { OpportunitiesService } from '../opportunities';
import { FormRoutesService, OrgDirectoryService } from '../organizations';
import { OutreachService } from '../outreach';
import { DistributionService } from '../queues';
import { FormFollowUpService } from './form-follow-up.service';
import { ContactTaggingService } from '../tags';
import { hostOfOrigin, isDisqualified, oneLine, originAllowed, validateSubmission, type FieldSpec, type Submission } from './form-model';
import type { PublicSubmitDto } from './forms.dto';

type FormRow = typeof forms.$inferSelect;

/** Lo que la página necesita para dibujar el formulario. Nada interno: ni destino, ni dominios, ni cola. */
export interface PublicForm {
  id: string;
  name: string;
  /** Lo que se lee antes de contestar. `intro` es texto con marcas simples: la página lo dibuja con nodos. */
  heading: string | null;
  intro: string | null;
  fields: Array<{ key: string; kind: string; label: string; required: boolean; options: string[] | null; placeholder: string | null }>;
  /** El código del teléfono cuando no se puede saber el país del visitante (ADR-109). */
  phone_prefix: string;
  consent_text: string;
  thanks_message: string;
  redirect_url: string | null;
  /** El botón de enviar (ADR-98). */
  design: { button_color: string; button_shape: string; button_text: string };
  captcha: { provider: 'turnstile' | 'fake' | 'none'; site_key: string | null };
  /** El paso del calendario (ADR-104); null = este formulario no agenda (o su agenda no está disponible y solo recibe el lead). */
  booking: { order: 'form_first' | 'calendar_first'; type_name: string; duration_minutes: number; timezone: string; modality: string } | null;
}

export interface SubmitResult {
  ok: true;
  event_id: string;
  /** ¿Este envío se marcó como «Lead»? La página solo cuenta el Lead del Pixel cuando es verdadero. */
  lead: boolean;
  /** El evento «Registro completado» de este envío (el Pixel de la página manda el mismo); null = el formulario no lo marca. */
  registration_event_id: string | null;
  message: string;
  redirect_url: string | null;
  /** Qué sigue (ADR-104): `open` = ya puede elegir hora (`/book`); `not_qualified` = sus respuestas no pasan el filtro; null = el formulario no agenda. */
  booking: { status: 'open' | 'not_qualified' } | null;
}

export interface BookResult {
  ok: true;
  /** El mismo identificador del `Schedule` que manda el servidor: el Pixel de la página lo repite y Meta cuenta una sola cita. */
  event_id: string;
  starts_at: string;
  duration_minutes: number;
  timezone: string;
  type_name: string;
  /** La videollamada: con su enlace en cuanto Google lo entrega; `pending` = llegará después. */
  video: { state: 'none' | 'pending' | 'ready' | 'failed'; url: string | null } | null;
  place: string | null;
  /** Saldrá una confirmación por WhatsApp. */
  whatsapp: boolean;
  message: string;
  redirect_url: string | null;
}

/** Cuánto tiempo después de enviar el formulario se puede elegir la hora. */
const BOOK_WINDOW_MS = 24 * 60 * 60_000;
const agendaOf = (f: FormRow): FormAgenda | null => (f.bookingTypeId ? { typeId: f.bookingTypeId, agendaId: f.bookingAgendaId, ownerId: f.ownerId, queueId: f.queueId, days: f.bookingDays } : null);

interface Loaded {
  form: FormRow;
  fields: FieldSpec[];
}

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
/** `_fbc` y `_fbp`: el primero lleva el `fbclid` completo, que en los anuncios puede pasar de 200 caracteres. Más largo no se recorta (un clic cortado no le sirve a Meta): se descarta. */
const COOKIE = /^[\w.-]{1,500}$/;
const IDEM = /^[A-Za-z0-9_.:-]{8,100}$/;

/**
 * Recepción PÚBLICA de un formulario (M9.1, ADR-09/54; F07). No hay sesión: la credencial es el token opaco de la URL (que solo permite ENVIAR) y la empresa sale de ahí, nunca del cuerpo.
 * Un token desconocido, un formulario borrado, en borrador o pausado responden lo mismo (404). El `Origin` debe ser uno de los dominios autorizados del formulario (o la propia aplicación): es un
 * freno para páginas ajenas, no una autenticación (cualquiera puede escribir esa cabecera fuera de un navegador); la protección real es el captcha, la trampa, los límites y la validación.
 * Un envío válido **no crea una conversación**: crea o completa el contacto (sin pisar lo que ya tiene), lo deja en la oportunidad, la cola y las etiquetas del formulario y, si el formulario marca «Lead», emite el evento Lead.
 * Idempotente por `Idempotency-Key`: reintentar devuelve el mismo resultado sin repetir nada.
 */
@Injectable()
export class FormSubmitService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(FormRoutesService) private readonly routes: FormRoutesService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(ContactTaggingService) private readonly tagging: ContactTaggingService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
    @Inject(AttributionService) private readonly attribution: AttributionService,
    @Inject(AdReferralsService) private readonly ads: AdReferralsService,
    @Inject(DistributionService) private readonly distribution: DistributionService,
    @Inject(FormFollowUpService) private readonly followUp: FormFollowUpService,
    @Inject(FormBookingService) private readonly booking: FormBookingService,
    @Inject(OutreachService) private readonly outreach: OutreachService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(DomainEventBus) private readonly events: DomainEventBus,
    @Inject(CAPTCHA_VERIFIER) private readonly captcha: CaptchaVerifier,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /**
   * La definición pública del formulario (para dibujarlo). `onAllowed` se llama en cuanto el `Origin` resulta permitido (el controlador pone ahí las cabeceras CORS: así también las respuestas de
   * error posteriores, como un dato inválido, las llevan y la página puede leerlas; un origen NO permitido no las recibe).
   */
  async definition(token: string, origin: string | undefined, onAllowed?: (origin: string) => void): Promise<PublicForm> {
    return this.withForm(token, async ({ form, fields }) => {
      this.assertOrigin(form, origin, onAllowed);
      const agenda = agendaOf(form);
      const info = agenda ? await this.booking.info(agenda) : null;
      return {
        form: {
          id: token,
          name: form.name,
          heading: form.heading,
          intro: form.intro,
          fields: fields.map((f) => ({ key: f.key, kind: f.kind, label: f.label, required: f.required, options: f.options ? [...f.options] : null, placeholder: f.placeholder })),
          phone_prefix: form.phonePrefix,
          consent_text: form.consentText,
          thanks_message: form.thanksMessage,
          redirect_url: form.redirectUrl,
          design: { button_color: form.buttonColor, button_shape: form.buttonShape, button_text: form.buttonText },
          captcha: { provider: this.cfg.signup.captchaProvider, site_key: this.cfg.signup.captchaProvider === 'turnstile' ? (this.cfg.providers.turnstileSiteKey ?? null) : this.cfg.signup.captchaProvider === 'fake' ? 'fake' : null },
          booking: info ? { order: form.bookingOrder as 'form_first' | 'calendar_first', type_name: info.typeName, duration_minutes: info.durationMinutes, timezone: info.timeZone, modality: info.modality } : null,
        },
      };
    }).then((r) => r.form);
  }

  /** Lo que hace falta para la página alojada del formulario: su nombre y los dominios que pueden incrustarla. 404 uniforme como el resto. */
  async hostedPage(token: string): Promise<{ name: string; domains: readonly string[] }> {
    return this.withForm(token, ({ form }) => ({ name: form.name, domains: form.allowedDomains }));
  }

  /** Respuesta al preflight CORS: el origen permitido o 403. */
  async preflight(token: string, origin: string | undefined, onAllowed: (origin: string) => void): Promise<void> {
    await this.withForm(token, ({ form }) => {
      if (!origin) throw new ForbiddenError('ORIGIN_NOT_ALLOWED', 'Este formulario no se puede enviar desde ahí');
      this.assertOrigin(form, origin, onAllowed);
    });
  }

  async submit(token: string, origin: string | undefined, idemKey: string | undefined, body: PublicSubmitDto, meta: { ip: string | null; userAgent: string | null }, onAllowed: (origin: string) => void, now = new Date()): Promise<SubmitResult> {
    if (!idemKey || !IDEM.test(idemKey)) throw new ValidationError([{ path: 'Idempotency-Key', code: 'required', message: 'Falta la cabecera Idempotency-Key (8 a 100 caracteres: letras, números y - _ . :)' }]);
    const route = await this.routes.resolve(token);
    if (!route) throw new NotFoundError();
    return TenantContext.run({ organizationId: route.organizationId }, async () => {
      const loaded = await this.load(route.formId);
      if (!loaded) throw new NotFoundError();
      const { form, fields } = loaded;
      if (!origin) throw new ForbiddenError('ORIGIN_NOT_ALLOWED', 'Este formulario no se puede enviar desde ahí');
      this.assertOrigin(form, origin, onAllowed);
      const agenda = agendaOf(form);
      const bookable = agenda !== null && (await this.booking.info(agenda)) !== null;
      const reply = (eventId: string, disqualified: boolean | null): SubmitResult =>
        bookable && disqualified === true
          ? { ok: true, event_id: eventId, lead: form.markLead, registration_event_id: form.markRegistration ? registrationEventId(eventId) : null, message: form.disqualifiedMessage, redirect_url: null, booking: { status: 'not_qualified' } }
          : { ok: true, event_id: eventId, lead: form.markLead, registration_event_id: form.markRegistration ? registrationEventId(eventId) : null, message: form.thanksMessage, redirect_url: form.redirectUrl, booking: bookable && disqualified === false ? { status: 'open' } : null };

      // Campo trampa: lo llenan los programas, no las personas. Se responde «bien» sin guardar nada (para no enseñarle al programa qué lo delató)
      if (body.hp && body.hp.trim() !== '') return reply(`lead:form:${sha256(idemKey).slice(0, 24)}`, null);

      // Un reintento (misma llave) devuelve lo ya hecho, antes de gastar captcha o trabajo
      const prior = await this.db.withTenant((tx) => this.submission(tx, form.id, idemKey));
      if (prior) return reply(prior.eventId, prior.disqualified);

      if (!body.consent) throw new ValidationError([{ path: 'consent', code: 'required', message: 'Debes aceptar el consentimiento para enviar el formulario' }]);
      if (!this.captcha.available) throw new AppError(503, 'CAPTCHA_UNAVAILABLE', 'El formulario no está disponible por ahora');
      if (!body.captcha_token || !(await this.captcha.verify({ token: body.captcha_token, ...(meta.ip ? { ip: meta.ip } : {}) }))) throw new AppError(400, 'CAPTCHA_FAILED', 'No pudimos comprobar que eres una persona: inténtalo de nuevo');
      const checked = validateSubmission(fields, body.values, form.phonePrefix);
      if (!checked.ok) throw new ValidationError(checked.errors);

      const dir = await this.directory.current(); // identidad: ANTES de la transacción de negocio
      try {
        const disqualified = agenda !== null && isDisqualified(fields, checked.submission.clean);
        const eventId = await this.db.withTenant((tx) => this.record(tx, form, checked.submission, disqualified, body, idemKey, meta, dir, now));
        await this.rememberAds(route.organizationId, visitsOf(body, now));
        return reply(eventId, disqualified);
      } catch (e) {
        // Dos envíos con la misma llave a la vez: gana uno; el otro devuelve lo que guardó el primero
        if ((e as { cause?: { code?: string } }).cause?.code === '23505') {
          const again = await this.db.withTenant((tx) => this.submission(tx, form.id, idemKey));
          if (again) return reply(again.eventId, again.disqualified);
        }
        throw e;
      }
    });
  }

  /** Las horas libres de la agenda del formulario. 404 uniforme si no agenda. */
  async slots(token: string, origin: string | undefined, from: string | null, onAllowed: (origin: string) => void): Promise<{ timezone: string; duration_minutes: number; days: Array<{ date: string; slots: string[] }>; next_from: string | null }> {
    return this.withForm(token, async ({ form }) => {
      this.assertOrigin(form, origin, onAllowed);
      const agenda = agendaOf(form);
      if (!agenda) throw new NotFoundError();
      const r = await this.booking.slots(agenda, from);
      return { timezone: r.timeZone, duration_minutes: r.durationMinutes, days: r.days, next_from: r.nextFrom };
    });
  }

  /**
   * Agenda la hora elegida para el envío que se hizo con esta misma `Idempotency-Key` (la llave la inventa la página y no viaja en ninguna respuesta: solo la conoce quien envió). El envío debe ser de las
   * últimas 24 horas y haber pasado el filtro. Repetirlo devuelve la cita ya hecha.
   */
  async book(token: string, origin: string | undefined, idemKey: string | undefined, startsAt: string, onAllowed: (origin: string) => void, now = new Date()): Promise<BookResult> {
    if (!idemKey || !IDEM.test(idemKey)) throw new ValidationError([{ path: 'Idempotency-Key', code: 'required', message: 'Falta la cabecera Idempotency-Key del envío' }]);
    return this.withForm(token, async ({ form, fields }) => {
      if (!origin) throw new ForbiddenError('ORIGIN_NOT_ALLOWED', 'Este formulario no se puede enviar desde ahí');
      this.assertOrigin(form, origin, onAllowed);
      const agenda = agendaOf(form);
      if (!agenda) throw new NotFoundError();
      const sub = await this.db.withTenant((tx) => this.submission(tx, form.id, idemKey));
      if (!sub || now.getTime() - sub.createdAt.getTime() > BOOK_WINDOW_MS) throw new NotFoundError();
      if (sub.disqualified) throw new ConflictError('NOT_QUALIFIED', form.disqualifiedMessage);
      const phoneKey = fields.find((f) => f.mapsTo === 'phone')?.key;
      const phone = phoneKey ? sub.payload[phoneKey] : undefined;
      const emailKey = fields.find((f) => f.mapsTo === 'email')?.key;
      const email = emailKey ? sub.payload[emailKey] : undefined;
      const channelId = form.bookingChannelId;
      const r = await this.booking.book({
        agenda,
        formId: form.id,
        submissionId: sub.id,
        contactId: sub.contactId,
        email: typeof email === 'string' && email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null,
        startsAt: new Date(startsAt),
        confirm:
          channelId && typeof phone === 'string'
            ? {
                template: form.bookingTemplateId ? { id: form.bookingTemplateId, params: form.bookingParams } : null,
                openConversation: (tx, ownerId) => this.outreach.openConversation(tx, { contactId: sub.contactId, phone, channelId, queueId: form.queueId, ownerId, now }),
              }
            : null,
      });
      return { ok: true, event_id: scheduleEventId(r.appointmentId), starts_at: r.startsAt.toISOString(), duration_minutes: r.durationMinutes, timezone: r.timeZone, type_name: r.typeName, video: r.video, place: r.place, whatsapp: r.whatsapp, message: form.thanksMessage, redirect_url: form.redirectUrl };
    });
  }

  // ------------------------------------------------------------------ interno

  private async submission(tx: TenantTx, formId: string, key: string): Promise<Pick<typeof formSubmissions.$inferSelect, 'id' | 'eventId' | 'disqualified' | 'contactId' | 'payload' | 'createdAt'> | null> {
    const [r] = await tx
      .select({ id: formSubmissions.id, eventId: formSubmissions.eventId, disqualified: formSubmissions.disqualified, contactId: formSubmissions.contactId, payload: formSubmissions.payload, createdAt: formSubmissions.createdAt })
      .from(formSubmissions)
      .where(and(eq(formSubmissions.formId, formId), eq(formSubmissions.idempotencyKey, key)))
      .limit(1);
    return r ?? null;
  }

  /** Todo lo que pasa con un envío válido, en UNA transacción: o queda todo o no queda nada. */
  private async record(tx: TenantTx, form: FormRow, s: Submission, disqualified: boolean, body: PublicSubmitDto, idemKey: string, meta: { ip: string | null; userAgent: string | null }, dir: { timeZone: string; assignable: ReadonlySet<string> }, now: Date): Promise<string> {
    const { id: contactId, created } = await this.contacts.findOrCreateByPhone(tx, s.phone, 'form', s.name, 'api');
    // El canal se fija una sola vez, cuando este envío crea el contacto: sale del utm_source (facebook, instagram…) y, sin él, queda como «other»
    if (created) await this.contacts.setChannelOnCreate(tx, contactId, channelOfForm(cleanUtm(body.utm)));
    // Completa lo que falta SIN pisar lo que la empresa ya tiene
    await this.contacts.completeProfile(tx, contactId, { name: s.name, email: s.email }, 'api');
    const filled = Object.keys(s.custom).length > 0 ? await this.custom.fillEmpty(tx, contactId, s.custom) : null;
    if (filled) for (const ch of filled.changes) await this.audit(tx, contactId, ch.key, ch.newValue);
    await this.contacts.grantConsentIfUnknown(tx, contactId, 'api');

    // Responsable: el que ya tiene el contacto (cartera primero); si no, el asesor fijo del formulario (ADR-98) mientras pueda recibir trabajo; si no, el que reparte el departamento
    let ownerId = await this.contacts.ownerOf(tx, contactId);
    if (!ownerId && form.ownerId && dir.assignable.has(form.ownerId)) {
      await this.contacts.assignOwnerIfNone(tx, contactId, form.ownerId);
      ownerId = form.ownerId;
    } else if (form.queueId) {
      const a = await this.distribution.assignFor(tx, form.queueId, { now, timeZone: dir.timeZone, assignable: dir.assignable }, { contactOwnerId: ownerId });
      if (a.ownerId && !ownerId) {
        await this.contacts.assignOwnerIfNone(tx, contactId, a.ownerId);
        ownerId = a.ownerId;
      }
    }
    await this.opportunities.openForLead(tx, { contactId, pipelineId: form.pipelineId, stageId: form.stageId, ownerId });
    if (form.extraTagId) {
      const [t] = await tx.select({ id: tags.id }).from(tags).where(eq(tags.id, form.extraTagId)).limit(1);
      if (t) await this.tagging.addCustom(tx, contactId, [t.id]);
    }

    // Seguimiento: primer mensaje de WhatsApp (si hay) y tarea para el responsable; el resultado queda anotado en el envío
    const follow = await this.followUp.run(tx, { form, contactId, name: s.name, phone: s.phone, ownerId, now });
    // La tabla es de solo inserción: el id se decide antes, para que el evento Lead (que lo lleva en su identificador) y el envío se escriban de una vez
    const submissionId = uuidv7();
    const eventId = body.event_id ?? `lead:form:${submissionId}`;
    await tx.insert(formSubmissions).values({ id: submissionId, formId: form.id, contactId, idempotencyKey: idemKey, payload: s.clean, utm: cleanUtm(body.utm), sourceUrl: cleanUrl(body.source_url), ipHash: meta.ip ? sha256(meta.ip).slice(0, 32) : null, eventId, contactCreated: created, followUp: follow, disqualified });
    await this.attribution.onFormLead(
      tx,
      {
        contactId,
        eventId,
        phone: s.phone,
        email: s.email,
        fbc: body.fbc && COOKIE.test(body.fbc) ? body.fbc : null,
        fbp: body.fbp && COOKIE.test(body.fbp) ? body.fbp : null,
        ip: meta.ip,
        userAgent: meta.userAgent ? oneLine(meta.userAgent, 300) : null,
        sourceUrl: cleanUrl(body.source_url),
        formName: form.name,
        queueId: form.queueId,
        utm: cleanUtm(body.utm),
        visits: visitsOf(body, now),
        mark: form.markLead,
        registration: form.markRegistration,
      },
      now,
    );
    await this.events.emit(tx, { type: 'form_submitted', contactId, key: `form_submitted:${submissionId}`, formId: form.id, submissionId, disqualified });
    return eventId;
  }

  /**
   * Los anuncios de las llegadas quedan anotados para que la tarea de siempre le pida a Meta su nombre, campaña y miniatura (ADR-55): quien viene de una página no trae la imagen, solo el id. Es un adorno: si
   * falla, el envío ya está guardado.
   */
  private async rememberAds(organizationId: string, visits: readonly LandingVisit[]): Promise<void> {
    const ids = new Set(visits.map((v) => adIdOf(v.utm)).filter((x): x is string => x !== null));
    try {
      for (const sourceId of ids) await this.ads.remember({ sourceId, headline: null, body: null, sourceUrl: null, platform: null }, null, organizationId);
    } catch (e) {
      this.log.warn({ err: (e as Error).name }, 'formulario: no se pudo anotar el anuncio de una llegada');
    }
  }

  /** Cada campo personalizado que el formulario llenó queda en la auditoría del contacto con origen `api`. */
  private async audit(tx: TenantTx, contactId: string, key: string, value: unknown): Promise<void> {
    await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: `custom.${key}`, oldValue: null, newValue: value, source: 'api' });
  }

  private assertOrigin(form: FormRow, origin: string | undefined, onAllowed?: (origin: string) => void): void {
    if (origin === undefined) return; // una navegación o una lectura del mismo sitio no manda `Origin`
    const own = this.cfg.frontend.baseUrl ? hostOfOrigin(this.cfg.frontend.baseUrl) : null;
    const host = hostOfOrigin(origin);
    if (!(host && own && host === own) && !originAllowed(origin, form.allowedDomains)) throw new ForbiddenError('ORIGIN_NOT_ALLOWED', 'Este formulario no se puede enviar desde ese sitio');
    onAllowed?.(origin);
  }

  /** Carga el formulario del token DENTRO del contexto de su empresa; 404 uniforme si no existe, está borrado o no está publicado. */
  private async withForm<T>(token: string, fn: (l: Loaded) => T | Promise<T>): Promise<T> {
    const route = await this.routes.resolve(token);
    if (!route) throw new NotFoundError();
    return TenantContext.run({ organizationId: route.organizationId }, async () => {
      const loaded = await this.load(route.formId);
      if (!loaded) throw new NotFoundError();
      return fn(loaded);
    });
  }

  private async load(formId: string): Promise<Loaded | null> {
    return this.db.withTenant(async (tx) => {
      const [form] = await tx.select().from(forms).where(and(eq(forms.id, formId), isNull(forms.deletedAt), eq(forms.status, 'published'))).limit(1);
      if (!form) return null;
      const rows = await tx.select().from(formFields).where(eq(formFields.formId, formId)).orderBy(asc(formFields.position));
      return { form, fields: rows.map((f) => ({ key: f.key, kind: f.kind as FieldSpec['kind'], label: f.label, mapsTo: f.mapsTo, required: f.required, options: f.options, placeholder: f.placeholder, disqualify: f.disqualify })) };
    });
  }
}

/** Parámetros de campaña y de clic que se guardan (los demás se descartan): `utm_*`, `fbclid` y `gclid`, de a lo sumo 200 caracteres (500 los de clic) y 10 claves. */
export function cleanUtm(utm: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(utm ?? {})) {
    if (Object.keys(out).length >= 10) break;
    const key = k.toLowerCase();
    if (/^(utm_[a-z0-9_]{1,30}|fbclid|gclid)$/.test(key)) out[key] = oneLine(v, key.startsWith('utm_') ? 200 : 500);
  }
  return out;
}

/** La página de origen: solo http(s) y acotada; lo demás se descarta. */
export function cleanUrl(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, 500) : null;
  } catch {
    return null;
  }
}

const VISIT_MAX_AGE_MS = 180 * 86_400_000;
/**
 * Las llegadas que recordaba el navegador (ADR-107), de la más antigua a la más reciente. Las manda la página: las que no se entienden, del futuro o de hace más de 180 días se descartan sin impedir el envío.
 * Sin ninguna (una página que no las guarda) vale la llegada actual, si trae datos de campaña.
 */
export function visitsOf(body: Pick<PublicSubmitDto, 'visits' | 'utm' | 'source_url'>, now: Date): LandingVisit[] {
  const out: LandingVisit[] = [];
  for (const raw of (Array.isArray(body.visits) ? body.visits : []).slice(0, 5) as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const v = raw as Record<string, unknown>;
    const at = typeof v['at'] === 'number' ? v['at'] : NaN;
    if (!(at <= now.getTime() + 5 * 60_000 && at > now.getTime() - VISIT_MAX_AGE_MS)) continue;
    const pairs = v['utm'] && typeof v['utm'] === 'object' ? Object.entries(v['utm']).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '') : [];
    const utm = cleanUtm(Object.fromEntries(pairs));
    if (Object.keys(utm).length > 0) out.push({ at: new Date(Math.min(at, now.getTime())), utm, url: typeof v['url'] === 'string' ? cleanUrl(v['url']) : null });
  }
  const current = cleanUtm(body.utm);
  if (out.length === 0 && Object.keys(current).length > 0) out.push({ at: now, utm: current, url: cleanUrl(body.source_url) });
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}
