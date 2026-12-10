import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { NewTemplateInput, Template, TemplateChannel } from '../../lib/types';

/** Las conexiones de WhatsApp de la empresa que pueden tener plantillas (solo quien administra conexiones; para el resto el servidor responde 403). */
export function useTemplateChannels() {
  return useQuery({ queryKey: ['template-channels'], retry: false, queryFn: () => api<{ items: TemplateChannel[] }>('/whatsapp-templates/channels') });
}

/** Elige (o quita) el archivo de la biblioteca que se propone al enviar una plantilla con imagen, video o documento en el encabezado (ADR-86). */
export function useDefaultTemplateMedia(channelId: string) {
  const qc = useQueryClient();
  const done = () => Promise.all([qc.invalidateQueries({ queryKey: ['channel-templates', channelId] }), qc.invalidateQueries({ queryKey: ['conversation-templates'] })]);
  return {
    set: useMutation({ mutationFn: ({ templateId, assetId }: { templateId: string; assetId: string }) => api<Template>(`/channels/${channelId}/templates/${templateId}/media`, { method: 'PUT', body: { asset_id: assetId } }), onSuccess: done }),
    clear: useMutation({ mutationFn: (templateId: string) => api<Template>(`/channels/${channelId}/templates/${templateId}/media`, { method: 'DELETE' }), onSuccess: done }),
  };
}

/** Crea una plantilla en esa conexión: queda «En revisión» hasta que Meta responda. */
export function useCreateTemplate(channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NewTemplateInput) => api<Template>(`/channels/${channelId}/templates`, { method: 'POST', body: input }),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: ['channel-templates', channelId] }), qc.invalidateQueries({ queryKey: ['conversation-templates'] })]),
  });
}
