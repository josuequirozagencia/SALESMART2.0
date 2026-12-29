import { z } from 'zod';
import { COVERS } from './agent-prompt';

const modelKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const text = (max: number) => z.string().max(max);

export const createAgentSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  role: z.string().trim().max(120).nullable().optional(),
  cover: z.enum(COVERS).optional(),
  model: modelKey.optional(),
});
export type CreateAgentDto = z.infer<typeof createAgentSchema>;

export const updateAgentSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(60),
    role: z.string().trim().max(120).nullable(),
    cover: z.enum(COVERS),
    active: z.boolean(),
    model: modelKey,
    temperature: z.number().min(0).max(1.5),
    max_tokens: z.number().int().min(100).max(2000),
    max_chars: z.number().int().min(100).max(4000),
    personality: text(4000),
    objective: text(4000),
    extra_info: text(8000),
    show_source: z.boolean(),
    split_enabled: z.boolean(),
    split_blocks: z.number().int().min(1).max(5),
    transfer_enabled: z.boolean(),
    transfer_queue_id: z.uuid().nullable(),
    /** Al pasar la conversación a una persona, dejar una nota interna con el resumen (gasta créditos). */
    handoff_summary_enabled: z.boolean(),
    always_on: z.boolean(),
    /** Segundos de espera desde el último mensaje del cliente antes de contestar (hasta 10 minutos). */
    reply_delay_seconds: z.number().int().min(0).max(600),
    /** Variables de campos personalizados del contacto que el agente puede rellenar (M8.5b); [] = ninguno. */
    capture_fields: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)).max(10),
    tasks_enabled: z.boolean(),
    /** El agente puede poner el nombre que el cliente dice (Tres mejoras · Parte 1): nunca pisa lo que escribió una persona. */
    update_name_enabled: z.boolean(),
    qualify_enabled: z.boolean(),
    qualify_notes: z.string().trim().max(300),
    /** El agente conoce la etapa del cliente y puede avanzarlo a las etapas de `pipeline_stages` (ADR-96). */
    pipeline_enabled: z.boolean(),
    pipeline_stages: z.array(z.strictObject({ stage_id: z.uuid(), when: z.string().trim().max(200) })).max(20),
    /** Si el cliente no tiene ninguna oportunidad, crearla en la etapa a la que avanza. */
    pipeline_create: z.boolean(),
    /** Las personas del equipo pueden pedir un borrador de respuesta en el Inbox (v11 S4). */
    suggestions_enabled: z.boolean(),
    /** El agente lee las imágenes del cliente (v13 S5, ADR-70): se envían al proveedor de IA. Solo con un modelo con visión. */
    read_images: z.boolean(),
    /** El agente transcribe las notas de voz del cliente (v13 S5b, ADR-70): el audio se envía al proveedor de IA. */
    transcribe_audio: z.boolean(),
    audio_fallback_text: z.string().trim().min(1).max(300).nullable(),
    /** El agente envía las fotos de los productos del departamento de la conversación (V26, ADR-78): archivos de la empresa que salen al cliente. */
    share_products_enabled: z.boolean(),
    /** El pie de la foto lleva el precio referencial del catálogo. */
    share_prices: z.boolean(),
    /** El agente puede agendar citas por la agenda de la empresa (V28 PR 6, ADR-79). Sin tipos de cita permitidos no hace nada. */
    agenda_enabled: z.boolean(),
    /** `owner` = la agenda personal de quien atiende la conversación; `shared` = una agenda compartida (con `agenda_id`). */
    agenda_mode: z.enum(['owner', 'shared']),
    agenda_id: z.uuid().nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'No hay nada que cambiar');
export type UpdateAgentDto = z.infer<typeof updateAgentSchema>;

export const setDocumentsSchema = z.strictObject({ document_ids: z.array(z.uuid()).max(200) });
export type SetDocumentsDto = z.infer<typeof setDocumentsSchema>;

/** Los tipos de cita que el agente puede agendar (V28 PR 6). Cada uno debe permitir además que la IA agende (en Configuración › Citas). */
export const setAppointmentTypesSchema = z.strictObject({ type_ids: z.array(z.uuid()).max(50) });
export type SetAppointmentTypesDto = z.infer<typeof setAppointmentTypesSchema>;

export const setChannelsSchema = z.strictObject({ channel_ids: z.array(z.uuid()).max(20) });
export type SetChannelsDto = z.infer<typeof setChannelsSchema>;

export const previewSchema = z.strictObject({
  agent_id: z.uuid().optional(),
  name: z.string().trim().min(1).max(60).optional(),
  role: z.string().trim().max(120).nullable().optional(),
  personality: text(4000).optional(),
  objective: text(4000).optional(),
  extra_info: text(8000).optional(),
  show_source: z.boolean().optional(),
  max_chars: z.number().int().min(100).max(4000).optional(),
  /** Un contacto real para llenar las variables; sin él se usa un ejemplo. */
  contact_id: z.uuid().nullable().optional(),
});
export type PreviewDto = z.infer<typeof previewSchema>;

export const testTurnSchema = z.strictObject({
  message: z.string().trim().min(1).max(1000),
  /** Los turnos anteriores de la conversación de prueba (los lleva la pantalla; el servidor solo usa los más recientes). */
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(2000) })).max(30).optional(),
  /** «Probar como» este contacto: solo se lee para llenar las variables (y su consentimiento). */
  contact_id: z.uuid().nullable().optional(),
  /** «Probar como cliente del departamento…» (V26): de ahí sale el catálogo con fotos; sin esto no se ofrecen. */
  queue_id: z.uuid().nullable().optional(),
});
export type TestTurnDto = z.infer<typeof testTurnSchema>;
