import { z } from 'zod';
import { weekSchema } from '../sla';
import { BUTTON_SHAPES, FIELD_KINDS, MAX_DOMAINS, MAX_FIELDS, MAX_OPTIONS } from './form-model';

const name = z.string().trim().min(1).max(80);
const description = z.string().trim().max(300).nullable();

export const createFormSchema = z.strictObject({ name, description: description.optional() });
export type CreateFormDto = z.infer<typeof createFormSchema>;

export const BOOKING_ORDERS = ['form_first', 'calendar_first'] as const;
const templateParams = z.record(z.string().regex(/^(?:(?:header|body):[A-Za-z0-9_]{1,30}|button:\d{1,2}:[A-Za-z0-9_]{1,30})$/), z.string().max(200)).refine((r) => Object.keys(r).length <= 10, 'Demasiadas variables');

export const updateFormSchema = z
  .strictObject({
    name,
    description,
    /** Lo que ve el visitante antes de contestar; vacío = sin encabezado o sin texto. */
    /** Marcar «Lead» al enviar. */
    mark_lead: z.boolean(),
    /** Marcar «Registro completado» al enviar. */
    mark_registration: z.boolean(),
    heading: z.string().trim().max(120).nullable(),
    intro: z.string().trim().max(2000).nullable(),
    queue_id: z.uuid().nullable(),
    /** Asesor fijo (ADR-98): recibe los leads que aún no tienen responsable. */
    owner_id: z.uuid().nullable(),
    pipeline_id: z.uuid().nullable(),
    stage_id: z.uuid().nullable(),
    extra_tag_id: z.uuid().nullable(),
    consent_text: z.string().trim().min(10).max(500),
    thanks_message: z.string().trim().min(1).max(300),
    redirect_url: z.string().trim().max(500).nullable(),
    allowed_domains: z.array(z.string().trim().max(255)).max(MAX_DOMAINS),
    phone_prefix: z.string().regex(/^\+[1-9][0-9]{0,3}$/),
    /** Seguimiento (M9.2): tarea para el responsable y, opcionalmente, un primer mensaje de WhatsApp: una conexión con su plantilla (oficial) o su texto (QR). */
    follow_up_task: z.boolean(),
    follow_up_channel_id: z.uuid().nullable(),
    follow_up_template_id: z.uuid().nullable(),
    /** Primer mensaje por WhatsApp QR, en lugar de la plantilla (ADR-98). Admite `{{nombre}}`, `{{primer_nombre}}` y `{{formulario}}`. */
    follow_up_text: z.string().trim().min(1).max(1000).nullable(),
    /** Arrancar la secuencia de seguimiento del agente de IA de la conexión después del primer mensaje. */
    follow_up_ai: z.boolean(),
    /** Agenda del formulario (ADR-104): el tipo de cita que reserva el visitante (null = el formulario no agenda) y dónde. */
    booking_type_id: z.uuid().nullable(),
    booking_agenda_id: z.uuid().nullable(),
    /** Días y horas para agendar propios del formulario; null = los de la agenda. */
    booking_days: weekSchema.nullable(),
    booking_order: z.enum(BOOKING_ORDERS),
    /** La conexión de WhatsApp que envía la confirmación con el enlace; la oficial necesita una plantilla. */
    booking_channel_id: z.uuid().nullable(),
    booking_template_id: z.uuid().nullable(),
    booking_params: templateParams,
    disqualified_message: z.string().trim().min(1).max(300),
    button_color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Escribe el color como #RRGGBB')
      .transform((v) => v.toLowerCase()),
    button_shape: z.enum(BUTTON_SHAPES),
    button_text: z.string().trim().min(1).max(40),
    /** Valores de las variables de la plantilla, por su clave (`body:1`, `body:nombre`, `header:1`, `button:0:1`). */
    follow_up_params: templateParams,
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'No hay nada que cambiar');
export type UpdateFormDto = z.infer<typeof updateFormSchema>;

const fieldSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).optional(),
  kind: z.enum(FIELD_KINDS),
  label: z.string().trim().min(1).max(100),
  maps_to: z.string().regex(/^(name|phone|email|note|custom:[a-z][a-z0-9_]{0,39})$/),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(100)).max(MAX_OPTIONS).nullable().optional(),
  placeholder: z.string().trim().max(100).nullable().optional(),
  /** Respuestas que no califican para agendar (ADR-104). */
  disqualify: z.array(z.string().trim().min(1).max(100)).max(MAX_OPTIONS).nullable().optional(),
});
export const setFieldsSchema = z.strictObject({ fields: z.array(fieldSchema).min(1).max(MAX_FIELDS) });
export type SetFieldsDto = z.infer<typeof setFieldsSchema>;

export const submissionsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().max(200).optional() });
export type SubmissionsQuery = z.infer<typeof submissionsQuerySchema>;

/** Lo que manda la página con el formulario (público): los valores por clave de campo, el consentimiento, el captcha y los datos de seguimiento. Estricto: lo que no se conoce se rechaza. */
export const publicSubmitSchema = z.strictObject({
  values: z.record(z.string().max(40), z.union([z.string().max(2500), z.number(), z.boolean()])),
  consent: z.boolean(),
  captcha_token: z.string().max(4096).optional(),
  /** Campo trampa: las personas no lo ven ni lo llenan. */
  hp: z.string().max(200).optional(),
  /** El mismo identificador que el Pixel de la página usa en su evento Lead (para deduplicar). */
  event_id: z.string().regex(/^[A-Za-z0-9_.:-]{8,64}$/).optional(),
  // Datos de medición: los pone la página, no la persona. Uno largo (el `fbclid` de un anuncio puede pasar de 200 caracteres) NUNCA debe impedir el envío: aquí solo hay un tope de abuso y el servicio los recorta o descarta
  source_url: z.string().max(4000).optional(),
  utm: z.record(z.string().max(100), z.string().max(4000)).optional(),
  fbc: z.string().max(4000).optional(),
  fbp: z.string().max(4000).optional(),
  /** Llegadas a la página que recuerda el navegador (primer y último clic, ADR-107). Se leen con tolerancia en `visitsOf`: una mal formada se descarta, no rechaza el envío. */
  visits: z.unknown().optional(),
});
export type PublicSubmitDto = z.infer<typeof publicSubmitSchema>;

/** La hora que eligió el visitante (ADR-104). El envío se reconoce por su `Idempotency-Key`. */
export const publicBookSchema = z.strictObject({ starts_at: z.iso.datetime({ offset: true }) });
export type PublicBookDto = z.infer<typeof publicBookSchema>;
export const publicSlotsQuerySchema = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export type PublicSlotsQuery = z.infer<typeof publicSlotsQuerySchema>;
