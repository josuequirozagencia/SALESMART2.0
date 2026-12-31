import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { agendas, appointmentTypes } from './agendas';
import { channelAccounts } from './channels';
import { messageTemplates } from './templates';
import { contacts, tags } from './crm';
import { tenantTable } from './helpers';
import { users } from './identity';
import { pipelineStages, pipelines } from './pipelines';
import { queues } from './queues';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Formulario embebible de la empresa (M9.1, ADR-09/54; F07). `draft` (se arma) → `published` (recibe envíos) ⇄ `paused`. El destino de cada envío: `queue_id` (reparte al responsable con la regla de la cola),
 * `pipeline_id`/`stage_id` (la oportunidad que se abre; sin etapa, la primera abierta) y `extra_tag_id` (una etiqueta personalizada además de «Lead»). `allowed_domains`: dominios desde los que se acepta el
 * envío (comprobación de `Origin`; vacío = ninguno). `phone_prefix`: prefijo para teléfonos escritos sin código de país. El token público vive en la tabla de identidad `form_routes`. Borrado lógico.
 */
export const forms = tenantTable(
  'forms',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    description: text('description'),
    /** Encabezado y texto que ve el visitante sobre (o junto a) el formulario. `intro` admite `**negrita**`, viñetas `- ` y enlaces `https://`: la página lo dibuja con nodos, nunca como HTML. */
    /** ¿Enviar este formulario marca «Lead» (etiqueta y evento a Meta)? Nace apagado: lo marca una persona o una automatización, y mientras tanto el evento espera (`held`). */
    markLead: boolean('mark_lead').notNull().default(false),
    /** ¿Enviar este formulario pone «Registro completado» (etiqueta y evento CompleteRegistration a Meta)? Nace apagado (ADR-107). */
    markRegistration: boolean('mark_registration').notNull().default(false),
    heading: text('heading'),
    intro: text('intro'),
    status: text('status').notNull().default('draft'),
    queueId: uuid('queue_id'),
    /** Asesor fijo (ADR-98): recibe los leads de este formulario mientras pueda recibir trabajo; si no puede, reparte el departamento. Un contacto que ya tiene responsable lo conserva. */
    ownerId: uuid('owner_id').references(() => users.id),
    pipelineId: uuid('pipeline_id'),
    stageId: uuid('stage_id'),
    extraTagId: uuid('extra_tag_id'),
    consentText: text('consent_text').notNull().default('Acepto que me contacten por WhatsApp y por teléfono para atender mi solicitud.'),
    thanksMessage: text('thanks_message').notNull().default('¡Gracias! Recibimos tus datos y te contactaremos en breve.'),
    redirectUrl: text('redirect_url'),
    allowedDomains: text('allowed_domains').array().notNull().default(sql`'{}'::text[]`),
    phonePrefix: text('phone_prefix').notNull().default('+593'),
    /** Seguimiento (M9.2): una tarea para el responsable del lead (también es el aviso y el plan B si no puede salir la plantilla). */
    followUpTask: boolean('follow_up_task').notNull().default(true),
    /** Seguimiento por WhatsApp: la conexión y lo que se le envía al lead: una plantilla aprobada (WhatsApp oficial) o un texto propio (WhatsApp por QR, ADR-98). */
    followUpChannelId: uuid('follow_up_channel_id'),
    followUpTemplateId: uuid('follow_up_template_id'),
    /** Valores de las variables de la plantilla: texto con `{{nombre}}`, `{{primer_nombre}}` o `{{formulario}}`. */
    followUpParams: jsonb('follow_up_params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** Primer mensaje por WhatsApp QR (ADR-98): texto con `{{nombre}}`, `{{primer_nombre}}` o `{{formulario}}`. */
    followUpText: text('follow_up_text'),
    /** Tras el primer mensaje, arranca la secuencia de seguimiento del agente de IA de esa conexión (ADR-98, ADR-87). */
    followUpAi: boolean('follow_up_ai').notNull().default(false),
    /** Diseño del botón de enviar (ADR-98). */
    buttonColor: text('button_color').notNull().default('#6a44f2'),
    buttonShape: text('button_shape').notNull().default('rounded'),
    buttonText: text('button_text').notNull().default('Enviar'),
    /** Agenda del formulario (ADR-104): el tipo de cita que reserva el visitante. Nulo = el formulario no agenda. */
    bookingTypeId: uuid('booking_type_id'),
    /** La agenda compartida donde caen las citas; nulo = la del tipo y, sin ella, la agenda personal del asesor fijo. */
    bookingAgendaId: uuid('booking_agenda_id'),
    /** Días y horas en que se puede agendar desde este formulario (la misma forma que `agendas.days`); nulo = las horas de atención de la agenda. */
    bookingDays: jsonb('booking_days').$type<number[][][]>(),
    /** Qué ve primero el visitante: las preguntas (`form_first`) o el calendario (`calendar_first`). */
    bookingOrder: text('booking_order').notNull().default('form_first'),
    /** La conexión de WhatsApp por la que sale la confirmación con el enlace; nulo = solo se muestra en pantalla. */
    bookingChannelId: uuid('booking_channel_id'),
    /** WhatsApp oficial: la plantilla aprobada de la confirmación (por QR sale el texto del tipo de cita). */
    bookingTemplateId: uuid('booking_template_id'),
    bookingParams: jsonb('booking_params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** Lo que lee quien no pasa el filtro (respuestas que descalifican): queda como lead, pero no puede agendar. */
    disqualifiedMessage: text('disqualified_message').notNull().default('¡Gracias! Recibimos tus respuestas. Las revisaremos y te escribiremos si podemos ayudarte.'),
    /** Dato de ejemplo (M10.6, ADR-56 B5): lo crea el sistema al abrir la empresa; se puede editar y borrar como cualquier otro. */
    isSample: boolean('is_sample').notNull().default(false),
    /** Clave estable del ejemplo (única por empresa): hace idempotente su creación. */
    sampleKey: text('sample_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    foreignKey({ name: 'forms_queue_fk', columns: [t['organizationId']!, t['queueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    foreignKey({ name: 'forms_pipeline_fk', columns: [t['organizationId']!, t['pipelineId']!], foreignColumns: [pipelines.organizationId, pipelines.id] }),
    foreignKey({ name: 'forms_stage_fk', columns: [t['organizationId']!, t['pipelineId']!, t['stageId']!], foreignColumns: [pipelineStages.organizationId, pipelineStages.pipelineId, pipelineStages.id] }),
    foreignKey({ name: 'forms_follow_up_channel_fk', columns: [t['organizationId']!, t['followUpChannelId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'forms_follow_up_template_fk', columns: [t['organizationId']!, t['followUpTemplateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    check('forms_follow_up_pair', sql`num_nonnulls(${t['followUpTemplateId']!}, ${t['followUpText']!}) = (CASE WHEN ${t['followUpChannelId']!} IS NULL THEN 0 ELSE 1 END)`),
    check('forms_follow_up_text_len', sql`${t['followUpText']!} IS NULL OR length(btrim(${t['followUpText']!})) BETWEEN 1 AND 1000`),
    check('forms_follow_up_ai_needs_channel', sql`NOT ${t['followUpAi']!} OR ${t['followUpChannelId']!} IS NOT NULL`),
    check('forms_button_color_shape', sql`${t['buttonColor']!} ~ '^#[0-9a-f]{6}$'`),
    check('forms_button_shape_valid', sql`${t['buttonShape']!} IN ('square', 'rounded', 'pill')`),
    check('forms_button_text_len', sql`length(btrim(${t['buttonText']!})) BETWEEN 1 AND 40`),
    check('forms_follow_up_params_shape', sql`jsonb_typeof(${t['followUpParams']!}) = 'object' AND length(${t['followUpParams']!}::text) <= 4000`),
    foreignKey({ name: 'forms_extra_tag_fk', columns: [t['organizationId']!, t['extraTagId']!], foreignColumns: [tags.organizationId, tags.id] }),
    foreignKey({ name: 'forms_booking_type_fk', columns: [t['organizationId']!, t['bookingTypeId']!], foreignColumns: [appointmentTypes.organizationId, appointmentTypes.id] }),
    foreignKey({ name: 'forms_booking_agenda_fk', columns: [t['organizationId']!, t['bookingAgendaId']!], foreignColumns: [agendas.organizationId, agendas.id] }),
    foreignKey({ name: 'forms_booking_channel_fk', columns: [t['organizationId']!, t['bookingChannelId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'forms_booking_template_fk', columns: [t['organizationId']!, t['bookingTemplateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    check('forms_booking_order_valid', sql`${t['bookingOrder']!} IN ('form_first', 'calendar_first')`),
    check('forms_booking_consistent', sql`(${t['bookingTypeId']!} IS NOT NULL OR num_nonnulls(${t['bookingAgendaId']!}, ${t['bookingChannelId']!}) = 0) AND (${t['bookingChannelId']!} IS NOT NULL OR ${t['bookingTemplateId']!} IS NULL)`),
    check('forms_booking_params_shape', sql`jsonb_typeof(${t['bookingParams']!}) = 'object' AND length(${t['bookingParams']!}::text) <= 4000`),
    check('forms_booking_days_shape', sql`${t['bookingDays']!} IS NULL OR (${t['bookingTypeId']!} IS NOT NULL AND jsonb_typeof(${t['bookingDays']!}) = 'array' AND jsonb_array_length(${t['bookingDays']!}) = 7)`),
    check('forms_heading_len', sql`${t['heading']!} IS NULL OR length(btrim(${t['heading']!})) BETWEEN 1 AND 120`),
    check('forms_intro_len', sql`${t['intro']!} IS NULL OR length(btrim(${t['intro']!})) BETWEEN 1 AND 2000`),
    check('forms_disqualified_len', sql`length(btrim(${t['disqualifiedMessage']!})) BETWEEN 1 AND 300`),
    check('forms_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 80`),
    check('forms_description_len', sql`${t['description']!} IS NULL OR length(${t['description']!}) <= 300`),
    check('forms_status_valid', sql`${t['status']!} IN ('draft', 'published', 'paused')`),
    check('forms_stage_needs_pipeline', sql`${t['stageId']!} IS NULL OR ${t['pipelineId']!} IS NOT NULL`),
    check('forms_consent_len', sql`length(btrim(${t['consentText']!})) BETWEEN 10 AND 500`),
    check('forms_thanks_len', sql`length(btrim(${t['thanksMessage']!})) BETWEEN 1 AND 300`),
    check('forms_redirect_https', sql`${t['redirectUrl']!} IS NULL OR (${t['redirectUrl']!} ~ '^https://[^\\s]+$' AND length(${t['redirectUrl']!}) <= 500)`),
    check('forms_domains_valid', sql`cardinality(${t['allowedDomains']!}) <= 20`),
    check('forms_prefix_shape', sql`${t['phonePrefix']!} ~ '^\\+[1-9][0-9]{0,3}$'`),
    uniqueIndex('forms_sample_key_uq').on(t['organizationId']!, t['sampleKey']!).where(sql`${t['sampleKey']!} IS NOT NULL`),
    uniqueIndex('forms_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
    index('forms_list_idx').on(t['organizationId']!, t['createdAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/**
 * Campos de un formulario, en orden. `key` es el nombre estable con el que viaja el valor (único en el formulario); `maps_to` dice dónde se guarda: `name`, `phone`, `email`, `custom:<variable>` (campo
 * personalizado del contacto) o `note` (solo queda en el envío). El servidor exige exactamente un `name` y un `phone` obligatorios (un lead sin WhatsApp no sirve) y a lo sumo uno de `email`.
 */
export const formFields = tenantTable(
  'form_fields',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    formId: uuid('form_id').notNull(),
    position: integer('position').notNull(),
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    label: text('label').notNull(),
    mapsTo: text('maps_to').notNull(),
    required: boolean('required').notNull().default(false),
    options: text('options').array(),
    /** Las opciones que NO pasan el filtro para agendar (ADR-104): un subconjunto de `options`. */
    disqualify: text('disqualify').array(),
    placeholder: text('placeholder'),
  },
  (t) => [
    foreignKey({ name: 'form_fields_form_fk', columns: [t['organizationId']!, t['formId']!], foreignColumns: [forms.organizationId, forms.id] }),
    check('form_fields_key_shape', sql`${t['key']!} ~ '^[a-z][a-z0-9_]{0,39}$'`),
    check('form_fields_kind_valid', sql`${t['kind']!} IN ('text', 'long_text', 'email', 'phone', 'number', 'select', 'radio', 'checkbox', 'date')`),
    check('form_fields_label_len', sql`length(btrim(${t['label']!})) BETWEEN 1 AND 100`),
    check('form_fields_maps_to_valid', sql`${t['mapsTo']!} ~ '^(name|phone|email|note|custom:[a-z][a-z0-9_]{0,39})$'`),
    check('form_fields_placeholder_len', sql`${t['placeholder']!} IS NULL OR length(${t['placeholder']!}) <= 100`),
    check('form_fields_options_by_kind', sql`(${t['kind']!} IN ('select', 'radio')) = (${t['options']!} IS NOT NULL AND cardinality(${t['options']!}) BETWEEN 1 AND 30)`),
    check('form_fields_disqualify_subset', sql`${t['disqualify']!} IS NULL OR (${t['options']!} IS NOT NULL AND cardinality(${t['disqualify']!}) >= 1 AND ${t['disqualify']!} <@ ${t['options']!})`),
    check('form_fields_position_valid', sql`${t['position']!} BETWEEN 0 AND 29`),
    uniqueIndex('form_fields_key_uq').on(t['organizationId']!, t['formId']!, t['key']!),
    uniqueIndex('form_fields_position_uq').on(t['organizationId']!, t['formId']!, t['position']!),
  ],
);

/**
 * Cada envío recibido (M9.1). **Solo inserción**: es la evidencia de qué mandó quién y desde dónde. `idempotency_key` (único por formulario) hace que un reintento devuelva el mismo resultado sin
 * duplicar nada. `payload` lleva solo los valores que el servidor validó (por clave de campo); `utm` los parámetros de campaña y `fbclid`; `ip_hash` es la huella de la IP (nunca la IP).
 * `event_id` es el identificador del evento Lead enviado a Meta (el mismo que usa el Pixel de la página para deduplicar).
 */
export const formSubmissions = tenantTable(
  'form_submissions',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    formId: uuid('form_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    utm: jsonb('utm').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    sourceUrl: text('source_url'),
    ipHash: text('ip_hash'),
    eventId: text('event_id').notNull(),
    contactCreated: boolean('contact_created').notNull().default(false),
    /** Qué seguimiento se hizo con este envío: `template` (plantilla en cola), `text` (texto por WhatsApp QR en cola), `task` (tarea para el responsable), ambos o ninguno. */
    followUp: text('follow_up').notNull().default('none'),
    /** Alguna respuesta no pasó el filtro (ADR-104): este envío no puede agendar. */
    disqualified: boolean('disqualified').notNull().default(false),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'form_submissions_form_fk', columns: [t['organizationId']!, t['formId']!], foreignColumns: [forms.organizationId, forms.id] }),
    foreignKey({ name: 'form_submissions_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    check('form_submissions_follow_up_valid', sql`${t['followUp']!} IN ('none', 'task', 'template', 'template_task', 'text', 'text_task')`),
    check('form_submissions_key_len', sql`length(${t['idempotencyKey']!}) BETWEEN 8 AND 100`),
    check('form_submissions_source_len', sql`${t['sourceUrl']!} IS NULL OR length(${t['sourceUrl']!}) <= 500`),
    uniqueIndex('form_submissions_idem_uq').on(t['organizationId']!, t['formId']!, t['idempotencyKey']!),
    index('form_submissions_form_idx').on(t['organizationId']!, t['formId']!, t['createdAt']!),
    index('form_submissions_contact_idx').on(t['organizationId']!, t['contactId']!),
  ],
);
