import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, tokens, type ErrorDetail } from '../../lib/api';

export type FollowUpMode = 'ai' | 'fixed_text' | 'none';

/** Un archivo de un paso (v15): nunca la clave del almacenamiento. */
export interface FollowUpFile {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'document';
  mime_type: string;
  filename: string;
  size_bytes: number;
  /** `clean`: el antivirus lo revisó · `skipped`: este servidor no tiene antivirus y el archivo NO se revisó. */
  scan_status: 'clean' | 'skipped';
  step_position: number | null;
  sort_order: number;
}

export interface FollowUpStep {
  position: number;
  delay_minutes: number;
  mode: FollowUpMode;
  fixed_text: string | null;
  start_automation_id: string | null;
  files: FollowUpFile[];
  templates?: Array<Omit<StepTemplate, 'backup'> & { name: string; language: string; category: string; available: boolean; backup?: (TemplateChoice & { name: string; language: string; available: boolean }) | null }>;
}

/** Una plantilla con los valores de sus variables. */
export interface TemplateChoice {
  template_id: string;
  params: Record<string, string>;
}

/** La plantilla aprobada de un paso para una conexión (ADR-94) y, si se quiere, la alternativa por si no se puede enviar (ADR-100). */
export interface StepTemplate extends TemplateChoice {
  channel_id: string;
  backup?: TemplateChoice | null;
}

/** Una conexión del agente donde una plantilla salva las 24 h, con las plantillas que se pueden usar. */
export interface TemplateChannel {
  id: string;
  name: string;
  via: 'official' | 'zernio';
  templates: Array<{ id: string; name: string; language: string; category: string; body_text: string; variables: Array<{ id: string; part: string; key: string; example: string | null }> }>;
}

export interface FollowUps {
  scenario: 'stopped_replying' | 'stage';
  /** ADR-99: la etapa de esta secuencia (nulo en «dejó de responder»). */
  stage?: { id: string; name: string } | null;
  /** ADR-99 (solo etapas): también sale en chats que ya atiende una persona. */
  include_attended?: boolean;
  enabled: boolean;
  /** `false`: «solo a mano», el agente no empieza seguimientos solo (ADR-87). */
  auto_start?: boolean;
  steps: FollowUpStep[];
  /** Archivos subidos que aún no están en ningún paso. */
  loose_files: FollowUpFile[];
  /** Lo que ocupan los archivos de los seguimientos de este agente y lo que admite cada tipo; `available`: hay dónde guardar archivos. */
  files_storage: { files: number; bytes: number; available: boolean; limits: { max_per_step: number; max_mb: Record<FollowUpFile['kind'], number> } };
  /** Qué tipos de conexión atiende el agente: oficial (ventana de 24 h), QR (sin ventana) y GoHighLevel (solo texto). */
  channels: { official: boolean; qr: boolean; ghl: boolean };
  template_channels?: TemplateChannel[];
  /** Variables que puede llevar un texto fijo (y los datos de una plantilla). */
  variables: string[];
  /** Automatizaciones activas que un paso puede iniciar. */
  automations: Array<{ id: string; name: string }>;
  /** Lo que pasó en los últimos 7 días. */
  summary: { sent: number; skipped: number; cancelled: number; pending: number; reasons: Record<string, number> };
  updated_at: string | null;
}

export interface FollowUpsInput {
  enabled: boolean;
  auto_start?: boolean;
  include_attended?: boolean;
  steps: Array<{ delay_minutes: number; mode: FollowUpMode; fixed_text?: string | null; start_automation_id?: string | null; file_ids?: string[]; templates?: StepTemplate[] }>;
}

/** Sube un archivo para un paso (cuerpo crudo con su tipo y nombre). El servidor lo revisa por su contenido real, tamaño y antivirus; los errores llegan en español. */
export function useUploadFollowUpFile(agentId: string, stageId: string | null = null) {
  return useMutation({
    mutationFn: async (file: File): Promise<FollowUpFile> => {
      const res = await fetch(`/v1/agents/${agentId}/follow-ups/files${stageId ? `?stage_id=${stageId}` : ''}`, {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name), 'x-requested-by': 'sales-smart-web', ...(tokens.get() ? { authorization: `Bearer ${tokens.get()}` } : {}) },
        body: await file.arrayBuffer(),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
        throw new ApiError(res.status, body?.error?.code ?? 'UNKNOWN', body?.error?.message ?? `Error ${res.status}`, undefined, undefined, (body?.error?.details as ErrorDetail[]) ?? []);
      }
      return (await res.json()) as FollowUpFile;
    },
  });
}

/** Quita un archivo (vence y se borra del almacenamiento). */
export function useRemoveFollowUpFile(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (fileId: string) => api<FollowUps>(`/agents/${agentId}/follow-ups/files/${fileId}`, { method: 'DELETE' }),
    onSuccess: (data) => qc.setQueryData(['agent-follow-ups', agentId, data.stage?.id ?? null], data),
  });
}

/** Una URL firmada de pocos minutos para la miniatura del archivo (solo imágenes). */
export function useFollowUpFilePreview(agentId: string, file: FollowUpFile) {
  return useQuery({
    queryKey: ['agent-follow-up-file-url', agentId, file.id],
    enabled: file.kind === 'image',
    retry: false,
    staleTime: 4 * 60_000,
    queryFn: () => api<{ url: string }>(`/agents/${agentId}/follow-ups/files/${file.id}/url`),
  });
}

const followUpsPath = (agentId: string, stageId: string | null): string => `/agents/${agentId}/follow-ups${stageId ? `/stages/${stageId}` : ''}`;

/** Los seguimientos automáticos de un agente (v11 S5, ADR-68): la secuencia general o la de una etapa (ADR-99). Solo el administrador (`agents.manage`). */
export function useFollowUps(agentId: string, stageId: string | null = null) {
  return useQuery({ queryKey: ['agent-follow-ups', agentId, stageId], retry: false, queryFn: () => api<FollowUps>(followUpsPath(agentId, stageId)) });
}

/** Una etapa del pipeline y la secuencia que este agente tiene para ella (ADR-99). */
export interface FollowUpStageRow {
  pipeline_id: string;
  pipeline_name: string;
  stage_id: string;
  stage_name: string;
  rule: { enabled: boolean; steps: number } | null;
}

export function useFollowUpStages(agentId: string) {
  return useQuery({ queryKey: ['agent-follow-up-stages', agentId], retry: false, queryFn: () => api<FollowUpStageRow[]>(`/agents/${agentId}/follow-ups/stages`) });
}

export function useSaveFollowUps(agentId: string, stageId: string | null = null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: FollowUpsInput) => api<FollowUps>(followUpsPath(agentId, stageId), { method: 'PUT', body }),
    onSuccess: (data) => {
      qc.setQueryData(['agent-follow-ups', agentId, stageId], data);
      if (stageId) void qc.invalidateQueries({ queryKey: ['agent-follow-up-stages', agentId] });
    },
  });
}

/** Cómo se cuenta cada motivo en el resumen de los últimos 7 días. */
export const REASON_LABEL: Record<string, string> = {
  client_replied: 'el cliente respondió',
  client_replied_early: 'el cliente respondió antes del primer paso',
  human_intervened: 'una persona intervino',
  agent_stopped: 'el agente estaba detenido',
  conversation_closed: 'la conversación terminó',
  owner_changed: 'cambió quien atiende',
  consent_revoked: 'el contacto retiró su consentimiento',
  agent_unavailable: 'el agente ya no atendía esa conexión',
  disabled: 'se apagaron los seguimientos',
  step_removed: 'se quitó el paso',
  stage_changed: 'la oportunidad salió de la etapa',
  superseded: 'el cliente volvió a escribir',
  window_closed: 'pasaron las 24 horas de WhatsApp',
  no_credits: 'no había créditos de IA',
  missing_variable: 'faltaba un dato del contacto',
  automation_unavailable: 'la automatización no estaba activa',
  daily_limit: 'se llegó al tope diario',
  channel_unavailable: 'la conexión no estaba disponible',
  ai_unavailable: 'la IA no respondió',
  empty_reply: 'la IA devolvió un mensaje vacío',
  attachment_unavailable: 'faltaba un archivo del paso',
  attachment_infected: 'el antivirus bloqueó un archivo del paso',
  template_unavailable: 'la plantilla ya no estaba disponible',
};
