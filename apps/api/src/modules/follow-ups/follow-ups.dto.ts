import { z } from 'zod';
import { MAX_DELAY_MINUTES, MAX_FILES_PER_STEP, MAX_FIXED_TEXT, MAX_STEPS, MIN_DELAY_MINUTES } from './follow-up-rules';

/** La plantilla de respaldo de un paso para UNA conexión (ADR-94). `params`: los valores de sus variables por su id (`body:1`, `body:nombre`, `button:0:1`). */
const templateParams = z.record(z.string().max(80), z.string().trim().min(1).max(500));
export const stepTemplateSchema = z.strictObject({
  channel_id: z.uuid(),
  template_id: z.uuid(),
  params: templateParams,
  /** ADR-100: otra plantilla de la MISMA conexión, por si la primera no se puede enviar. */
  backup: z.strictObject({ template_id: z.uuid(), params: templateParams }).nullable().optional(),
});
export type StepTemplateDto = z.infer<typeof stepTemplateSchema>;
export const MAX_TEMPLATES_PER_STEP = 10;

/**
 * Un paso del seguimiento. Cada paso hace una de estas cosas, o las dos: mandar un mensaje (`ai`: lo escribe la IA; `fixed_text`: un texto con variables, obligatorio) y/o iniciar una automatización
 * de la empresa. Sin ninguna de las dos no tiene sentido y se rechaza.
 */
export const stepSchema = z
  .strictObject({
    delay_minutes: z.number().int().min(MIN_DELAY_MINUTES).max(MAX_DELAY_MINUTES),
    mode: z.enum(['ai', 'fixed_text', 'none']),
    fixed_text: z.string().trim().min(1).max(MAX_FIXED_TEXT).nullable().optional(),
    start_automation_id: z.uuid().nullable().optional(),
    /** Archivos (ya subidos) que lleva el paso, en orden: hasta 3 y solo con texto fijo (v15). */
    file_ids: z.array(z.uuid()).max(MAX_FILES_PER_STEP).optional(),
    /** Plantillas aprobadas que salen si el paso cae fuera de las 24 h: a lo sumo una por conexión (ADR-94). */
    templates: z.array(stepTemplateSchema).max(MAX_TEMPLATES_PER_STEP).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.mode === 'fixed_text' && !s.fixed_text) ctx.addIssue({ code: 'custom', path: ['fixed_text'], message: 'Escribe el texto del mensaje (o deja que lo escriba la IA)' });
    if (s.mode !== 'fixed_text' && s.fixed_text) ctx.addIssue({ code: 'custom', path: ['fixed_text'], message: 'El texto fijo solo aplica cuando la IA no escribe el mensaje' });
    if (s.mode === 'none' && s.templates && s.templates.length > 0) ctx.addIssue({ code: 'custom', path: ['templates'], message: 'Una plantilla solo aplica a un paso que envía un mensaje' });
    if (s.templates && new Set(s.templates.map((t) => t.channel_id)).size !== s.templates.length) ctx.addIssue({ code: 'custom', path: ['templates'], message: 'Hay dos plantillas para la misma conexión' });
    if (s.mode === 'none' && !s.start_automation_id) ctx.addIssue({ code: 'custom', path: ['mode'], message: 'El paso debe enviar un mensaje o iniciar una automatización' });
  });

/** La secuencia COMPLETA del escenario (reemplaza la anterior). Hasta 5 pasos, en orden. */
export const setFollowUpsSchema = z.strictObject({
  enabled: z.boolean(),
  /** ADR-87: si el agente arma solo la secuencia al responder (por omisión sí) o solo se usa cuando una persona la activa en una conversación. Sin enviarlo, no cambia. */
  auto_start: z.boolean().optional(),
  /** ADR-99 (solo secuencias de etapa): también en chats que ya atiende una persona. Sin enviarlo, no cambia. */
  include_attended: z.boolean().optional(),
  steps: z.array(stepSchema).max(MAX_STEPS),
});
export type SetFollowUpsDto = z.infer<typeof setFollowUpsSchema>;
export type StepDto = z.infer<typeof stepSchema>;

/** Un archivo de un paso (v15): nunca la clave del almacenamiento. */
export interface FollowUpFileView {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'document';
  mime_type: string;
  filename: string;
  size_bytes: number;
  /** `clean` (el antivirus lo revisó) o `skipped` (no hay antivirus configurado: el archivo NO se revisó). */
  scan_status: 'clean' | 'skipped';
  step_position: number | null;
  sort_order: number;
}

export interface FollowUpStepView {
  position: number;
  delay_minutes: number;
  mode: 'ai' | 'fixed_text' | 'none';
  fixed_text: string | null;
  start_automation_id: string | null;
  files: FollowUpFileView[];
  templates: FollowUpStepTemplateView[];
}

/** La plantilla elegida en un paso. `available`: hoy se puede enviar (sigue aprobada y sin borrar); si no, el paso se omitiría fuera de las 24 h. */
export interface FollowUpStepTemplateView {
  channel_id: string;
  template_id: string;
  name: string;
  language: string;
  category: string;
  params: Record<string, string>;
  available: boolean;
  /** La alternativa (ADR-100), si el paso la tiene. */
  backup: { template_id: string; name: string; language: string; params: Record<string, string>; available: boolean } | null;
}

/** Una conexión del agente que admite plantillas, con las que se pueden usar (aprobadas y sin archivo en el encabezado). */
export interface FollowUpTemplateChannel {
  id: string;
  name: string;
  via: 'official' | 'zernio';
  templates: Array<{ id: string; name: string; language: string; category: string; body_text: string; variables: Array<{ id: string; part: string; key: string; example: string | null }> }>;
}

/** Una etapa del pipeline y la secuencia que este agente tiene para ella (ADR-99). */
export interface FollowUpStageRow {
  pipeline_id: string;
  pipeline_name: string;
  stage_id: string;
  stage_name: string;
  rule: { enabled: boolean; steps: number } | null;
}

export interface FollowUpsView {
  scenario: 'stopped_replying' | 'stage';
  /** ADR-99: la etapa de esta secuencia (nulo en «dejó de responder»). */
  stage: { id: string; name: string } | null;
  include_attended: boolean;
  enabled: boolean;
  /** ADR-87: si el agente arma solo la secuencia al responder. */
  auto_start: boolean;
  steps: FollowUpStepView[];
  /** Archivos subidos que aún no están en ningún paso (esperan a guardar; vencen a las 24 h). */
  loose_files: FollowUpFileView[];
  /** Lo que ocupan los archivos de los seguimientos de este agente y lo que admite cada tipo. `available`: hay dónde guardar archivos. */
  files_storage: { files: number; bytes: number; available: boolean; limits: { max_per_step: number; max_mb: Record<'image' | 'video' | 'audio' | 'document', number> } };
  /** Qué tipos de conexión atiende el agente: oficial (ventana de 24 h), QR (sin ventana) y GoHighLevel (solo texto). */
  channels: { official: boolean; qr: boolean; ghl: boolean };
  /** Conexiones del agente con plantillas de respaldo posibles (ADR-94). */
  template_channels: FollowUpTemplateChannel[];
  /** Variables que puede llevar un texto fijo (y los valores de una plantilla). */
  variables: string[];
  /** Automatizaciones activas que un paso puede iniciar. */
  automations: Array<{ id: string; name: string }>;
  /** Lo que pasó en los últimos 7 días (para que la persona vea si funciona). */
  summary: { sent: number; skipped: number; cancelled: number; pending: number; reasons: Record<string, number> };
  updated_at: string | null;
}
