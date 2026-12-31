import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { agendas, agentChannels, agentFollowUps, agentFollowUpSteps, agentFollowUpStepTemplates, agents, appointments, appointmentTypes, calendarConnections, channelAccounts, contacts, Database, formFields, forms, formSubmissions, pipelines, pipelineStages, queues, tags, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../errors';
import { TenantContext } from '../../tenant';
import { FormBookingService, formBookingKey } from '../appointments';
import { writeAudit } from '../audit';
import { CustomValuesService } from '../custom-fields';
import { FormRoutesService, OrgDirectoryService, OrgMembersService } from '../organizations';
import { parseWeek, weekFromJson, weekHasOpenTime, weekToInput, weekToJson } from '../sla';
import { TemplatesService } from '../templates';
import { resolveParam, resolveText } from './form-follow-up.service';
import { customKeyOf, keyFromLabel, normalizeDomains, validateStructure, type FieldSpec } from './form-model';
import type { CreateFormDto, SetFieldsDto, SubmissionsQuery, UpdateFormDto } from './forms.dto';

/** Formularios que puede tener una empresa. */
export const MAX_FORMS = 50;
const AUDIT = 'form';

export interface FieldView {
  id: string;
  key: string;
  kind: string;
  label: string;
  maps_to: string;
  required: boolean;
  options: string[] | null;
  placeholder: string | null;
  /** Respuestas que no califican para agendar (ADR-104). */
  disqualify: string[] | null;
}
export interface FormCard {
  id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'published' | 'paused';
  field_count: number;
  submissions: number;
  last_submission_at: string | null;
  /** El identificador público (solo permite enviar). */
  public_token: string;
  /** Dato de ejemplo creado por el sistema (M10.6): la interfaz lo marca «Ejemplo». */
  is_sample: boolean;
  created_at: string;
}
export interface FormDetail extends FormCard {
  /** Encabezado y texto que ve el visitante. */
  /** ¿Enviarlo marca «Lead» y manda el evento a Meta? */
  mark_lead: boolean;
  mark_registration: boolean;
  heading: string | null;
  intro: string | null;
  queue_id: string | null;
  /** Asesor fijo de los leads de este formulario; null = los reparte el departamento. */
  owner_id: string | null;
  design: { button_color: string; button_shape: string; button_text: string };
  pipeline_id: string | null;
  stage_id: string | null;
  extra_tag_id: string | null;
  consent_text: string;
  thanks_message: string;
  redirect_url: string | null;
  allowed_domains: string[];
  phone_prefix: string;
  follow_up: { task: boolean; channel_id: string | null; template_id: string | null; params: Record<string, string>; text: string | null; ai: boolean };
  /** Agenda del formulario (ADR-104); `type_id` nulo = no agenda. */
  booking: { type_id: string | null; agenda_id: string | null; days: ReturnType<typeof weekToInput> | null; order: 'form_first' | 'calendar_first'; channel_id: string | null; template_id: string | null; params: Record<string, string> };
  disqualified_message: string;
  fields: FieldView[];
  /** Qué le falta para poder publicarse (vacío = lista). */
  missing: string[];
}
export interface SubmissionView {
  id: string;
  at: string;
  contact: { id: string; name: string };
  contact_created: boolean;
  source_url: string | null;
  utm: Record<string, string>;
  values: Record<string, unknown>;
  /** Sus respuestas no pasaron el filtro para agendar. */
  disqualified: boolean;
  /** La cita que reservó con este envío. */
  appointment: { id: string; starts_at: string; status: string } | null;
}

/** Por qué el agente de una conexión puede (o no) seguir a un lead que no contesta: `ready`, o lo que falta. */
export type SequenceState = 'ready' | 'agent_off' | 'disabled' | 'no_steps' | 'needs_template';
export interface FormOptions {
  advisors: Array<{ id: string; name: string }>;
  /** Google Calendar conectado: sin él una videollamada se agenda, pero sin enlace. */
  google_connected: boolean;
  /** Zona de la empresa: las horas que ofrece un formulario con agenda. */
  timezone: string;
  channels: Array<{ id: string; name: string; kind: 'official' | 'qr'; agent: { id: string; name: string; sequence: SequenceState } | null }>;
}
interface BookingChoice {
  typeId: string | null;
  agendaId: string | null;
  days: number[][][] | null;
  channelId: string | null;
  templateId: string | null;
  params: Record<string, string>;
}
interface FollowUpChoice {
  channelId: string | null;
  templateId: string | null;
  text: string | null;
  ai: boolean;
}
/** Datos de ejemplo con los que se prueba la plantilla de la confirmación; sus claves son las variables que se pueden usar. El asesor queda fuera: una cita puede nacer sin asesor. */
const BOOKING_SAMPLE: Readonly<Record<string, string>> = { nombre: 'Ana Pérez', primer_nombre: 'Ana', empresa: 'Tu empresa', fecha: 'lunes, 4 de enero', hora: '10:00', tipo: 'Diagnóstico', enlace_videollamada: 'https://meet.google.com/abc-defg-hij' };
const OFFICIAL = 'meta_cloud';
const QR: readonly string[] = ['evolution', 'waha'];

/** WhatsApp oficial exige además una plantilla en algún paso: el lead aún no escribió, así que no hay ventana de 24 h. */
function sequenceOf(kind: 'official' | 'qr', a: { agentActive: boolean | null; enabled: boolean | null; steps: number; templates: number }): SequenceState {
  if (!a.agentActive) return 'agent_off';
  if (a.steps === 0) return 'no_steps';
  if (!a.enabled) return 'disabled';
  return kind === 'official' && a.templates === 0 ? 'needs_template' : 'ready';
}

type FormRow = typeof forms.$inferSelect;
type FieldRow = typeof formFields.$inferSelect;

const bad = (path: string, code: string, message: string): ValidationError => new ValidationError([{ path, code, message }]);
const specOf = (f: FieldRow): FieldSpec => ({ key: f.key, kind: f.kind as FieldSpec['kind'], label: f.label, mapsTo: f.mapsTo, required: f.required, options: f.options, placeholder: f.placeholder, disqualify: f.disqualify });
const fieldView = (f: FieldRow): FieldView => ({ id: f.id, key: f.key, kind: f.kind, label: f.label, maps_to: f.mapsTo, required: f.required, options: f.options, placeholder: f.placeholder, disqualify: f.disqualify });

/**
 * Formularios embebibles de la empresa (M9.1, ADR-09/54; F07): armar el formulario (campos, destino, dominios), publicarlo o pausarlo y ver lo recibido. Solo quien administra formularios
 * (`forms.manage`). El envío público vive en `FormSubmitService`. Cada cambio queda en la auditoría; el borrado es lógico y libera el nombre.
 */
@Injectable()
export class FormsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(FormRoutesService) private readonly routes: FormRoutesService,
    @Inject(CustomValuesService) private readonly custom: CustomValuesService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(FormBookingService) private readonly booking: FormBookingService,
  ) {}

  // ------------------------------------------------------------------ lectura

  async list(): Promise<{ items: FormCard[]; limits: { max_forms: number } }> {
    const { rows, counts, fieldCounts } = await this.db.withTenant(async (tx) => {
      const rows = await tx.select().from(forms).where(isNull(forms.deletedAt)).orderBy(asc(forms.createdAt), asc(forms.id));
      const ids = rows.map((r) => r.id);
      const subs = ids.length > 0 ? await tx.select({ formId: formSubmissions.formId, n: sql<number>`count(*)::int`, last: sql<Date | null>`max(${formSubmissions.createdAt})` }).from(formSubmissions).where(inArray(formSubmissions.formId, ids)).groupBy(formSubmissions.formId) : [];
      const fcs = ids.length > 0 ? await tx.select({ formId: formFields.formId, n: sql<number>`count(*)::int` }).from(formFields).where(inArray(formFields.formId, ids)).groupBy(formFields.formId) : [];
      return { rows, counts: new Map(subs.map((s) => [s.formId, s])), fieldCounts: new Map(fcs.map((f) => [f.formId, f.n])) };
    });
    const tokens = await this.tokens(rows.map((r) => r.id));
    return {
      items: rows.map((r) => this.card(r, fieldCounts.get(r.id) ?? 0, counts.get(r.id)?.n ?? 0, counts.get(r.id)?.last ?? null, tokens.get(r.id) ?? '')),
      limits: { max_forms: MAX_FORMS },
    };
  }

  async get(id: string): Promise<FormDetail> {
    const { assignable } = await this.directory.current(); // identidad: antes de la transacción
    const { row, fields, n, last, missing } = await this.db.withTenant(async (tx) => {
      const row = await this.byId(tx, id);
      const fields = await tx.select().from(formFields).where(eq(formFields.formId, id)).orderBy(asc(formFields.position));
      const [s] = await tx.select({ n: sql<number>`count(*)::int`, last: sql<Date | null>`max(${formSubmissions.createdAt})` }).from(formSubmissions).where(eq(formSubmissions.formId, id));
      return { row, fields, n: s?.n ?? 0, last: s?.last ?? null, missing: await this.missing(tx, row, fields, assignable) };
    });
    const token = (await this.tokens([id])).get(id) ?? '';
    return { ...this.card(row, fields.length, n, last, token), mark_lead: row.markLead, mark_registration: row.markRegistration, heading: row.heading, intro: row.intro, queue_id: row.queueId, owner_id: row.ownerId, design: { button_color: row.buttonColor, button_shape: row.buttonShape, button_text: row.buttonText }, pipeline_id: row.pipelineId, stage_id: row.stageId, extra_tag_id: row.extraTagId, consent_text: row.consentText, thanks_message: row.thanksMessage, redirect_url: row.redirectUrl, allowed_domains: row.allowedDomains, phone_prefix: row.phonePrefix, follow_up: { task: row.followUpTask, channel_id: row.followUpChannelId, template_id: row.followUpTemplateId, params: row.followUpParams, text: row.followUpText, ai: row.followUpAi }, booking: { type_id: row.bookingTypeId, agenda_id: row.bookingAgendaId, days: row.bookingDays ? weekToInput(weekFromJson(row.bookingDays)) : null, order: row.bookingOrder as 'form_first' | 'calendar_first', channel_id: row.bookingChannelId, template_id: row.bookingTemplateId, params: row.bookingParams }, disqualified_message: row.disqualifiedMessage, fields: fields.map(fieldView), missing };
  }

  /** Lo que el editor ofrece para elegir (ADR-98): las personas que pueden recibir leads y las conexiones de WhatsApp por las que sale el seguimiento, con el agente de IA de cada una. */
  async options(): Promise<FormOptions> {
    const people = await this.members.assignable();
    const { timeZone: timezone } = await this.directory.current();
    const google = await this.db.withTenant(async (tx) => (await tx.select({ status: calendarConnections.status }).from(calendarConnections).limit(1))[0]?.status === 'connected');
    const rows = await this.db.withTenant((tx) =>
      tx
        .select({
          id: channelAccounts.id,
          name: channelAccounts.name,
          provider: channelAccounts.provider,
          agentId: agents.id,
          agentName: agents.name,
          agentActive: agents.active,
          enabled: agentFollowUps.enabled,
          steps: sql<number>`(SELECT count(*)::int FROM ${agentFollowUpSteps} s WHERE s.organization_id = ${channelAccounts.organizationId} AND s.follow_up_id = ${agentFollowUps.id})`,
          templates: sql<number>`(SELECT count(*)::int FROM ${agentFollowUpStepTemplates} t WHERE t.organization_id = ${channelAccounts.organizationId} AND t.follow_up_id = ${agentFollowUps.id} AND t.channel_account_id = ${channelAccounts.id})`,
        })
        .from(channelAccounts)
        .leftJoin(agentChannels, eq(agentChannels.channelId, channelAccounts.id))
        .leftJoin(agents, and(eq(agents.id, agentChannels.agentId), isNull(agents.deletedAt)))
        .leftJoin(agentFollowUps, and(eq(agentFollowUps.agentId, agents.id), eq(agentFollowUps.scenario, 'stopped_replying')))
        .where(and(isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'), inArray(channelAccounts.provider, [OFFICIAL, ...QR])))
        .orderBy(asc(channelAccounts.name), asc(channelAccounts.id)),
    );
    return {
      advisors: people.map((p) => ({ id: p.id, name: p.name })),
      google_connected: google,
      timezone,
      channels: rows.map((r) => {
        const kind = r.provider === OFFICIAL ? ('official' as const) : ('qr' as const);
        return { id: r.id, name: r.name, kind, agent: r.agentId && r.agentName ? { id: r.agentId, name: r.agentName, sequence: sequenceOf(kind, r) } : null };
      }),
    };
  }

  /** Lo recibido por el formulario, lo más reciente primero. */
  async submissions(id: string, q: SubmissionsQuery): Promise<{ items: SubmissionView[]; next_cursor: string | null }> {
    const cur = this.decodeCursor(q.cursor);
    return this.db.withTenant(async (tx) => {
      await this.byId(tx, id);
      const conds = [eq(formSubmissions.formId, id), ...(cur ? [or(lt(formSubmissions.createdAt, cur.at), and(eq(formSubmissions.createdAt, cur.at), lt(formSubmissions.id, cur.id)))!] : [])];
      const rows = await tx
        .select({ s: formSubmissions, contactName: contacts.name })
        .from(formSubmissions)
        .innerJoin(contacts, and(eq(contacts.organizationId, formSubmissions.organizationId), eq(contacts.id, formSubmissions.contactId)))
        .where(and(...conds))
        .orderBy(desc(formSubmissions.createdAt), desc(formSubmissions.id))
        .limit(q.limit + 1);
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      const booked = page.length > 0 ? await tx.select({ key: appointments.idempotencyKey, id: appointments.id, startsAt: appointments.startsAt, status: appointments.status }).from(appointments).where(inArray(appointments.idempotencyKey, page.map(({ s }) => formBookingKey(s.id)))) : [];
      const byKey = new Map(booked.map((b) => [b.key, { id: b.id, starts_at: b.startsAt.toISOString(), status: b.status }]));
      return {
        items: page.map(({ s, contactName }) => ({ id: s.id, at: s.createdAt.toISOString(), contact: { id: s.contactId, name: contactName }, contact_created: s.contactCreated, source_url: s.sourceUrl, utm: s.utm, values: s.payload, disqualified: s.disqualified, appointment: byKey.get(formBookingKey(s.id)) ?? null })),
        next_cursor: rows.length > q.limit && last ? Buffer.from(`${last.s.createdAt.toISOString()}|${last.s.id}`).toString('base64url') : null,
      };
    });
  }

  // ------------------------------------------------------------------ crear, cambiar, publicar, borrar

  /** Un formulario nuevo, en borrador y con lo mínimo (nombre, WhatsApp y correo opcional). */
  async create(input: CreateFormDto): Promise<FormDetail> {
    const userId = TenantContext.current().userId ?? null;
    const row = await this.db
      .withTenant(async (tx) => {
        const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(forms).where(isNull(forms.deletedAt));
        if ((n?.n ?? 0) >= MAX_FORMS) throw new ConflictError('FORM_LIMIT', `Llegaste al máximo de ${MAX_FORMS} formularios: borra alguno para crear otro`);
        const [r] = await tx.insert(forms).values({ name: input.name, description: input.description ?? null, createdBy: userId }).returning();
        await tx.insert(formFields).values([
          { formId: r!.id, position: 0, key: 'nombre', kind: 'text', label: 'Nombre', mapsTo: 'name', required: true, placeholder: 'Tu nombre' },
          { formId: r!.id, position: 1, key: 'whatsapp', kind: 'phone', label: 'WhatsApp', mapsTo: 'phone', required: true, placeholder: 'Tu número de WhatsApp' },
          { formId: r!.id, position: 2, key: 'correo', kind: 'email', label: 'Correo', mapsTo: 'email', required: false, placeholder: 'tucorreo@ejemplo.com' },
        ]);
        await writeAudit(tx, { entityType: AUDIT, entityId: r!.id, newValue: { name: r!.name }, source: 'manual' });
        return r!;
      })
      .catch((e: unknown) => {
        throw this.taken(e) ?? e;
      });
    await this.routes.issue(row.id);
    return this.get(row.id);
  }

  async update(id: string, patch: UpdateFormDto): Promise<FormDetail> {
    const domains = patch.allowed_domains !== undefined ? normalizeDomains(patch.allowed_domains) : null;
    if (domains && domains.bad.length > 0) throw bad('allowed_domains', 'invalid_domain', `Estos dominios no son válidos: ${domains.bad.join(', ')}. Escribe solo el dominio, por ejemplo «mi-sitio.com» o «*.mi-sitio.com»`);
    if (patch.redirect_url) {
      const ok = ((): boolean => {
        try {
          const u = new URL(patch.redirect_url);
          return u.protocol === 'https:' && !u.username && !u.password;
        } catch {
          return false;
        }
      })();
      if (!ok) throw bad('redirect_url', 'invalid_url', 'La dirección de redirección debe empezar con https://');
    }
    // Quién puede recibir leads es un dato de identidad: se lee ANTES de la transacción de la empresa
    if (patch.owner_id && !(await this.directory.current()).assignable.has(patch.owner_id)) throw bad('owner_id', 'not_found', 'Esa persona no existe o no puede recibir leads');
    await this.db
      .withTenant(async (tx) => {
        const cur = await this.byId(tx, id, true);
        await this.assertDestination(tx, { queueId: patch.queue_id, pipelineId: patch.pipeline_id !== undefined ? patch.pipeline_id : cur.pipelineId, stageId: patch.stage_id, extraTagId: patch.extra_tag_id, stageGiven: patch.stage_id !== undefined, pipelineGiven: patch.pipeline_id !== undefined, curStageId: cur.stageId });
        const follow = await this.assertFollowUp(tx, cur, patch);
        const book = await this.assertBooking(tx, cur, patch);
        const set: Partial<typeof forms.$inferInsert> = { updatedAt: new Date() };
        const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
        const note = <K extends keyof typeof forms.$inferInsert>(field: string, key: K, oldV: unknown, newV: (typeof forms.$inferInsert)[K]): void => {
          if (JSON.stringify(oldV) === JSON.stringify(newV)) return;
          set[key] = newV;
          changes.push({ field, oldValue: oldV, newValue: newV });
        };
        if (patch.name !== undefined) note('name', 'name', cur.name, patch.name);
        if (patch.description !== undefined) note('description', 'description', cur.description, patch.description?.trim() || null);
        if (patch.mark_lead !== undefined) note('mark_lead', 'markLead', cur.markLead, patch.mark_lead);
        if (patch.mark_registration !== undefined) note('mark_registration', 'markRegistration', cur.markRegistration, patch.mark_registration);
        if (patch.heading !== undefined) note('heading', 'heading', cur.heading, patch.heading || null);
        if (patch.intro !== undefined && (patch.intro || null) !== cur.intro) note('intro', 'intro', { length: cur.intro?.length ?? 0 }, patch.intro || null);
        if (patch.queue_id !== undefined) note('queue_id', 'queueId', cur.queueId, patch.queue_id);
        if (patch.owner_id !== undefined) note('owner_id', 'ownerId', cur.ownerId, patch.owner_id);
        if (patch.button_color !== undefined) note('button_color', 'buttonColor', cur.buttonColor, patch.button_color);
        if (patch.button_shape !== undefined) note('button_shape', 'buttonShape', cur.buttonShape, patch.button_shape);
        if (patch.button_text !== undefined) note('button_text', 'buttonText', cur.buttonText, patch.button_text);
        if (patch.pipeline_id !== undefined) {
          note('pipeline_id', 'pipelineId', cur.pipelineId, patch.pipeline_id);
          // Cambiar de pipeline sin elegir etapa deja la primera abierta (la etapa de otro pipeline ya no vale)
          if (patch.stage_id === undefined && patch.pipeline_id !== cur.pipelineId) note('stage_id', 'stageId', cur.stageId, null);
        }
        if (patch.stage_id !== undefined) note('stage_id', 'stageId', cur.stageId, patch.stage_id);
        if (patch.extra_tag_id !== undefined) note('extra_tag_id', 'extraTagId', cur.extraTagId, patch.extra_tag_id);
        if (patch.consent_text !== undefined) note('consent_text', 'consentText', { length: cur.consentText.length }, patch.consent_text);
        if (patch.thanks_message !== undefined) note('thanks_message', 'thanksMessage', { length: cur.thanksMessage.length }, patch.thanks_message);
        if (patch.redirect_url !== undefined) note('redirect_url', 'redirectUrl', cur.redirectUrl, patch.redirect_url || null);
        if (domains) note('allowed_domains', 'allowedDomains', cur.allowedDomains, domains.ok);
        if (patch.phone_prefix !== undefined) note('phone_prefix', 'phonePrefix', cur.phonePrefix, patch.phone_prefix);
        if (patch.follow_up_task !== undefined) note('follow_up_task', 'followUpTask', cur.followUpTask, patch.follow_up_task);
        note('follow_up_channel_id', 'followUpChannelId', cur.followUpChannelId, follow.channelId);
        note('follow_up_template_id', 'followUpTemplateId', cur.followUpTemplateId, follow.templateId);
        note('follow_up_text', 'followUpText', cur.followUpText, follow.text);
        note('follow_up_ai', 'followUpAi', cur.followUpAi, follow.ai);
        if (patch.follow_up_params !== undefined) note('follow_up_params', 'followUpParams', cur.followUpParams, patch.follow_up_params);
        note('booking_type_id', 'bookingTypeId', cur.bookingTypeId, book.typeId);
        note('booking_agenda_id', 'bookingAgendaId', cur.bookingAgendaId, book.agendaId);
        note('booking_days', 'bookingDays', cur.bookingDays, book.days);
        note('booking_channel_id', 'bookingChannelId', cur.bookingChannelId, book.channelId);
        note('booking_template_id', 'bookingTemplateId', cur.bookingTemplateId, book.templateId);
        note('booking_params', 'bookingParams', cur.bookingParams, book.params);
        if (patch.booking_order !== undefined) note('booking_order', 'bookingOrder', cur.bookingOrder, patch.booking_order);
        if (patch.disqualified_message !== undefined) note('disqualified_message', 'disqualifiedMessage', cur.disqualifiedMessage, patch.disqualified_message);
        if (changes.length === 0) return;
        await tx.update(forms).set(set).where(eq(forms.id, id));
        for (const c of changes) await writeAudit(tx, { entityType: AUDIT, entityId: id, field: c.field, oldValue: c.oldValue, newValue: c.newValue, source: 'manual' });
      })
      .catch((e: unknown) => {
        throw this.taken(e) ?? e;
      });
    return this.get(id);
  }

  /** Reemplaza los campos del formulario (el constructor guarda todo junto, en orden). Valida la estructura entera y que los campos personalizados existan. */
  async setFields(id: string, input: SetFieldsDto): Promise<FormDetail> {
    const taken = new Set(input.fields.flatMap((f) => (f.key ? [f.key] : [])));
    const specs: FieldSpec[] = input.fields.map((f) => {
      const key = f.key ?? keyFromLabel(f.label, taken);
      taken.add(key);
      return { key, kind: f.kind, label: f.label, mapsTo: f.maps_to, required: f.required, options: f.options ?? null, placeholder: f.placeholder?.trim() || null, disqualify: f.disqualify?.length ? f.disqualify : null };
    });
    const issues = validateStructure(specs);
    if (issues.length > 0) throw new ValidationError(issues);
    await this.db.withTenant(async (tx) => {
      await this.byId(tx, id, true);
      const vars = specs.flatMap((s) => {
        const k = customKeyOf(s.mapsTo);
        return k ? [k] : [];
      });
      if (vars.length > 0) {
        const have = new Set((await this.custom.contactFields(tx, vars)).map((f) => f.key));
        const missing = vars.filter((k) => !have.has(k));
        if (missing.length > 0) throw bad('fields', 'unknown_field', `Estos campos personalizados no existen o están archivados: ${missing.join(', ')}`);
      }
      const before = await tx.select({ key: formFields.key }).from(formFields).where(eq(formFields.formId, id));
      await tx.delete(formFields).where(eq(formFields.formId, id));
      await tx.insert(formFields).values(specs.map((s, i) => ({ formId: id, position: i, key: s.key, kind: s.kind, label: s.label, mapsTo: s.mapsTo, required: s.required, options: s.options ? [...s.options] : null, placeholder: s.placeholder, disqualify: s.disqualify ? [...s.disqualify] : null })));
      await tx.update(forms).set({ updatedAt: new Date() }).where(eq(forms.id, id));
      await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'fields', oldValue: { keys: before.map((b) => b.key) }, newValue: { keys: specs.map((s) => s.key) }, source: 'manual' });
    });
    return this.get(id);
  }

  /** Publica el formulario: desde ese momento recibe envíos. Debe estar completo. */
  async publish(id: string): Promise<FormDetail> {
    const { assignable } = await this.directory.current();
    await this.db.withTenant(async (tx) => {
      const cur = await this.byId(tx, id, true);
      const fields = await tx.select().from(formFields).where(eq(formFields.formId, id)).orderBy(asc(formFields.position));
      const missing = await this.missing(tx, cur, fields, assignable);
      if (missing.length > 0) throw new ConflictError('FORM_INCOMPLETE', `Antes de publicar: ${missing.join('; ')}`);
      await this.setStatus(tx, cur, 'published');
    });
    return this.get(id);
  }

  /** Pausa el formulario: deja de recibir envíos (la página que lo incrusta muestra que no está disponible). */
  async pause(id: string): Promise<FormDetail> {
    await this.db.withTenant(async (tx) => this.setStatus(tx, await this.byId(tx, id, true), 'paused'));
    return this.get(id);
  }

  /** Borrado lógico: el formulario deja de recibir envíos y libera su nombre; lo recibido queda. */
  async remove(id: string): Promise<{ id: string; deleted: true }> {
    return this.db.withTenant(async (tx) => {
      const cur = await this.byId(tx, id, true);
      await tx.update(forms).set({ deletedAt: new Date(), status: 'paused', updatedAt: new Date() }).where(eq(forms.id, id));
      await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'deleted', oldValue: false, newValue: { deleted: true, name: cur.name }, source: 'manual' });
      return { id, deleted: true as const };
    });
  }

  // ------------------------------------------------------------------ interno

  private card(r: FormRow, fieldCount: number, submissions: number, last: Date | null, token: string): FormCard {
    return { id: r.id, name: r.name, description: r.description, status: r.status as FormCard['status'], is_sample: r.isSample, field_count: fieldCount, submissions, last_submission_at: last ? new Date(last).toISOString() : null, public_token: token, created_at: r.createdAt.toISOString() };
  }

  /** Los tokens de los formularios; el que falte (creado sin llegar a emitirlo) se emite ahora. */
  private async tokens(ids: readonly string[]): Promise<Map<string, string>> {
    const have = await this.routes.tokensFor(ids);
    for (const id of ids) if (!have.has(id)) have.set(id, await this.routes.issue(id));
    return have;
  }

  /** Qué le falta a un formulario para poder publicarse. Los dominios NO son un requisito (ADR-98): el enlace público funciona sin ellos; solo hacen falta para incrustarlo en otra página. */
  private async missing(tx: TenantTx, f: FormRow, fields: readonly FieldRow[], assignable: ReadonlySet<string>): Promise<string[]> {
    const agenda = f.bookingTypeId ? await this.booking.problem(tx, { typeId: f.bookingTypeId, agendaId: f.bookingAgendaId, ownerId: f.ownerId, queueId: f.queueId, days: f.bookingDays }, assignable) : null;
    return [...validateStructure(fields.map(specOf)).map((i) => i.message), ...(agenda ? [agenda] : [])];
  }

  /**
   * La agenda del formulario y por dónde sale la confirmación (ADR-104). Quitar el tipo de cita quita lo demás; cambiar de conexión quita la plantilla. Por QR sale el texto del tipo de cita; WhatsApp oficial
   * necesita una plantilla aprobada, porque el lead aún no escribió.
   */
  private async assertBooking(tx: TenantTx, cur: FormRow, patch: UpdateFormDto): Promise<BookingChoice> {
    const same: BookingChoice = { typeId: cur.bookingTypeId, agendaId: cur.bookingAgendaId, days: cur.bookingDays, channelId: cur.bookingChannelId, templateId: cur.bookingTemplateId, params: cur.bookingParams };
    if (patch.booking_type_id === undefined && patch.booking_agenda_id === undefined && patch.booking_days === undefined && patch.booking_channel_id === undefined && patch.booking_template_id === undefined && patch.booking_params === undefined) return same;
    const typeId = patch.booking_type_id !== undefined ? patch.booking_type_id : same.typeId;
    if (typeId === null) {
      if (patch.booking_agenda_id || patch.booking_days || patch.booking_channel_id || patch.booking_template_id) throw bad('booking_type_id', 'required', 'Elige primero el tipo de cita');
      return { typeId: null, agendaId: null, days: null, channelId: null, templateId: null, params: {} };
    }
    const agendaId = patch.booking_agenda_id !== undefined ? patch.booking_agenda_id : same.agendaId;
    const channelId = patch.booking_channel_id !== undefined ? patch.booking_channel_id : same.channelId;
    const kept = channelId === same.channelId ? same : { templateId: null, params: {} };
    const templateId = channelId === null ? null : patch.booking_template_id !== undefined ? patch.booking_template_id : kept.templateId;
    const params: Record<string, string> = templateId === null ? {} : (patch.booking_params ?? kept.params);
    const [type] = await tx.select({ modality: appointmentTypes.modality }).from(appointmentTypes).where(and(eq(appointmentTypes.id, typeId), isNull(appointmentTypes.archivedAt))).limit(1);
    if (!type) throw bad('booking_type_id', 'not_found', 'El tipo de cita no existe o está archivado');
    if (agendaId) {
      const [a] = await tx.select({ id: agendas.id }).from(agendas).where(and(eq(agendas.id, agendaId), isNull(agendas.archivedAt))).limit(1);
      if (!a) throw bad('booking_agenda_id', 'not_found', 'La agenda no existe o está archivada');
    }
    let days = same.days;
    if (patch.booking_days !== undefined) {
      const parsed = patch.booking_days ? parseWeek(patch.booking_days) : null;
      if (parsed && !parsed.ok) throw bad(`booking_days.${parsed.path}`, 'invalid_hours', parsed.message);
      if (parsed?.ok && !weekHasOpenTime(parsed.week)) throw bad('booking_days', 'invalid_hours', 'Elige al menos un día con horas para agendar, o usa el horario de la agenda');
      days = parsed?.ok ? weekToJson(parsed.week) : null;
    }
    const next: BookingChoice = { typeId, agendaId, days, channelId, templateId, params };
    if (channelId === null) {
      if (patch.booking_template_id) throw bad('booking_channel_id', 'needs_channel', 'Elige la conexión de WhatsApp por la que sale la confirmación');
      return next;
    }
    const [ch] = await tx.select({ provider: channelAccounts.provider }).from(channelAccounts).where(and(eq(channelAccounts.id, channelId), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'))).limit(1);
    if (!ch || (ch.provider !== OFFICIAL && !QR.includes(ch.provider))) throw bad('booking_channel_id', 'not_found', 'La conexión no existe, está desactivada o no es de WhatsApp');
    if (QR.includes(ch.provider)) {
      if (templateId !== null) throw bad('booking_template_id', 'not_supported', 'WhatsApp por QR no usa plantillas: sale el mensaje de confirmación del tipo de cita');
      return next;
    }
    if (templateId === null) throw bad('booking_template_id', 'needs_both', 'WhatsApp oficial necesita una plantilla aprobada para enviar la confirmación');
    let row;
    try {
      row = await this.templates.getSendable(tx, channelId, templateId);
    } catch (e) {
      if (e instanceof NotFoundError) throw bad('booking_template_id', 'not_found', 'La plantilla no existe en esa conexión');
      if (e instanceof ConflictError) throw bad('booking_template_id', 'not_sendable', e.message);
      throw e;
    }
    const resolved: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      const text = v.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, name: string) => BOOKING_SAMPLE[name.toLowerCase()] ?? m);
      if (/\{\{[^}]*\}\}/.test(text)) throw bad(`booking_params.${k}`, 'unknown_variable', `Solo puedes usar ${Object.keys(BOOKING_SAMPLE).map((n) => `{{${n}}}`).join(', ')}`);
      if (type.modality !== 'video' && /enlace_videollamada/i.test(v)) throw bad(`booking_params.${k}`, 'unknown_variable', 'Este tipo de cita no es una videollamada: no tiene enlace');
      resolved[k] = text;
    }
    try {
      this.templates.prepare(row, resolved);
    } catch (e) {
      if (e instanceof ValidationError) throw new ValidationError(e.details.map((d) => ({ ...d, path: 'booking_params.' + d.path })));
      throw e;
    }
    return next;
  }

  private async setStatus(tx: TenantTx, cur: FormRow, to: 'published' | 'paused'): Promise<void> {
    if (cur.status === to) return;
    await tx.update(forms).set({ status: to, updatedAt: new Date() }).where(eq(forms.id, cur.id));
    await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'status', oldValue: cur.status, newValue: to, source: 'manual' });
  }

  private async byId(tx: TenantTx, id: string, lock = false): Promise<FormRow> {
    const q = tx.select().from(forms).where(and(eq(forms.id, id), isNull(forms.deletedAt)));
    const [row] = await (lock ? q.for('update') : q).limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  /**
   * El primer mensaje del seguimiento y cómo queda: la conexión va con UNA de dos cosas, la plantilla (WhatsApp oficial: de esa conexión, enviable y con valores que la llenen, probados con un nombre de
   * ejemplo) o un texto (WhatsApp por QR). Quitar la conexión quita lo demás.
   */
  private async assertFollowUp(tx: TenantTx, cur: FormRow, patch: UpdateFormDto): Promise<FollowUpChoice> {
    const same: FollowUpChoice = { channelId: cur.followUpChannelId, templateId: cur.followUpTemplateId, text: cur.followUpText, ai: cur.followUpAi };
    if (patch.follow_up_channel_id === undefined && patch.follow_up_template_id === undefined && patch.follow_up_params === undefined && patch.follow_up_text === undefined && patch.follow_up_ai === undefined) return same;
    const channelId = patch.follow_up_channel_id !== undefined ? patch.follow_up_channel_id : cur.followUpChannelId;
    const kept = channelId === null ? { templateId: null, text: null, ai: false } : same;
    const templateId = patch.follow_up_template_id !== undefined ? patch.follow_up_template_id : kept.templateId;
    const text = patch.follow_up_text !== undefined ? patch.follow_up_text : kept.text;
    const ai = patch.follow_up_ai !== undefined ? patch.follow_up_ai : kept.ai;
    const next: FollowUpChoice = { channelId, templateId, text, ai };
    if (channelId === null) {
      if (templateId !== null || text !== null || ai) throw bad('follow_up_channel_id', 'needs_channel', 'Elige la conexión de WhatsApp por la que sale el seguimiento');
      return next;
    }
    const [ch] = await tx.select({ provider: channelAccounts.provider }).from(channelAccounts).where(and(eq(channelAccounts.id, channelId), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'))).limit(1);
    if (!ch || (ch.provider !== OFFICIAL && !QR.includes(ch.provider))) throw bad('follow_up_channel_id', 'not_found', 'La conexión no existe, está desactivada o no es de WhatsApp');
    if (QR.includes(ch.provider)) {
      if (templateId !== null) throw bad('follow_up_template_id', 'not_supported', 'WhatsApp por QR no usa plantillas: escribe el mensaje');
      if (text === null) throw bad('follow_up_text', 'required', 'Escribe el mensaje que recibirá el lead');
      // Una variable que no existe le llegaría al lead tal cual, con sus llaves
      if (/\{\{[^}]*\}\}/.test(resolveText(text, { name: 'Ana Pérez', formName: 'Formulario' }))) throw bad('follow_up_text', 'unknown_variable', 'Solo puedes usar {{nombre}}, {{primer_nombre}} y {{formulario}}');
      return next;
    }
    if (text !== null) throw bad('follow_up_text', 'not_supported', 'WhatsApp oficial solo permite iniciar la conversación con una plantilla aprobada');
    if (templateId === null) throw bad('follow_up_template_id', 'needs_both', 'Elige la plantilla que recibirá el lead');
    let row;
    try {
      row = await this.templates.getSendable(tx, channelId, templateId);
    } catch (e) {
      if (e instanceof NotFoundError) throw bad('follow_up_template_id', 'not_found', 'La plantilla no existe en esa conexión');
      if (e instanceof ConflictError) throw bad('follow_up_template_id', 'not_sendable', e.message);
      throw e;
    }
    const params = patch.follow_up_params ?? cur.followUpParams;
    try {
      this.templates.prepare(row, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, resolveParam(v, { name: 'Ana Pérez', formName: cur.name })])));
    } catch (e) {
      if (e instanceof ValidationError) throw new ValidationError(e.details.map((d) => ({ ...d, path: 'follow_up_params.' + d.path })));
      throw e;
    }
    return next;
  }

  /** Que la cola, el pipeline, la etapa y la etiqueta existan en esta empresa y encajen entre sí. */
  private async assertDestination(tx: TenantTx, d: { queueId: string | null | undefined; pipelineId: string | null; stageId: string | null | undefined; extraTagId: string | null | undefined; stageGiven: boolean; pipelineGiven: boolean; curStageId: string | null }): Promise<void> {
    const issues: ErrorDetail[] = [];
    if (d.queueId) {
      const [q] = await tx.select({ id: queues.id }).from(queues).where(and(eq(queues.id, d.queueId), isNull(queues.deletedAt))).limit(1);
      if (!q) issues.push({ path: 'queue_id', code: 'not_found', message: 'El departamento no existe' });
    }
    if (d.pipelineGiven && d.pipelineId) {
      const [p] = await tx.select({ id: pipelines.id }).from(pipelines).where(and(eq(pipelines.id, d.pipelineId), isNull(pipelines.deletedAt))).limit(1);
      if (!p) issues.push({ path: 'pipeline_id', code: 'not_found', message: 'El pipeline no existe' });
    }
    if (d.stageGiven && d.stageId) {
      if (!d.pipelineId) issues.push({ path: 'stage_id', code: 'needs_pipeline', message: 'Elige primero el pipeline de la etapa' });
      else {
        const [s] = await tx.select({ kind: pipelineStages.kind, hidden: pipelineStages.isHidden }).from(pipelineStages).where(and(eq(pipelineStages.id, d.stageId), eq(pipelineStages.pipelineId, d.pipelineId), isNull(pipelineStages.deletedAt))).limit(1);
        if (!s) issues.push({ path: 'stage_id', code: 'not_found', message: 'La etapa no es de ese pipeline' });
        else if (s.kind !== 'open' || s.hidden) issues.push({ path: 'stage_id', code: 'invalid_stage', message: 'Un lead nuevo empieza en una etapa abierta y visible' });
      }
    }
    if (d.extraTagId) {
      const [t] = await tx.select({ isSystem: tags.isSystem }).from(tags).where(eq(tags.id, d.extraTagId)).limit(1);
      if (!t) issues.push({ path: 'extra_tag_id', code: 'not_found', message: 'La etiqueta no existe' });
      else if (t.isSystem) issues.push({ path: 'extra_tag_id', code: 'system_tag', message: 'Las etiquetas del sistema las pone el sistema: elige una personalizada' });
    }
    if (issues.length > 0) throw new ValidationError(issues);
  }

  /** El nombre repetido (índice único por empresa) como 409 con un mensaje claro. */
  private taken(e: unknown): ConflictError | null {
    return (e as { cause?: { code?: string } }).cause?.code === '23505' ? new ConflictError('FORM_EXISTS', 'Ya tienes un formulario con ese nombre') : null;
  }

  private decodeCursor(raw: string | undefined): { at: Date; id: string } | null {
    if (!raw) return null;
    const [iso, id] = Buffer.from(raw, 'base64url').toString().split('|');
    const at = iso ? new Date(iso) : null;
    if (!at || Number.isNaN(at.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new ValidationError([{ path: 'cursor', code: 'invalid', message: 'Cursor no válido' }]);
    return { at, id };
  }
}

