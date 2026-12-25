import { prepareImage } from '../../lib/imagePrep';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, tokens, type ErrorDetail } from '../../lib/api';
import { useRealtimeStatus } from '../../lib/realtime';
import type { AgentStatus, FollowUpPanel, ChatMessage, MentionOption, ChatMessagePage, Conversation, ConversationList, HeldMessage, InboxFilters, InboxOptions, ResolvedQuickReply, RevokeResult, ScheduledMessage, ScheduledPageData, TemplateList, TransferOptions, TransferResult } from '../../lib/types';

/**
 * Cada cuánto se vuelve a mirar el listado y el hilo abierto cuando NO hay conexión en vivo (respaldo). Con la conexión en vivo los cambios llegan solos y
 * solo queda una consulta lenta por si algún aviso se perdió. Con la pestaña en segundo plano no se consulta.
 */
export const LIST_POLL_MS = 10_000;
export const THREAD_POLL_MS = 5_000;
// Con el tiempo real «en vivo» solo quedan como respaldo, pero un respaldo de 30–60 s hacía que un aviso perdido se notara medio minuto después (v19 B2): ahora 15 s y 10 s
export const LIVE_LIST_POLL_MS = 15_000;
export const LIVE_THREAD_POLL_MS = 10_000;

/** Intervalos de consulta según haya o no conexión en vivo. */
function usePolling(): { list: number; thread: number } {
  const live = useRealtimeStatus() === 'live';
  return live ? { list: LIVE_LIST_POLL_MS, thread: LIVE_THREAD_POLL_MS } : { list: LIST_POLL_MS, thread: THREAD_POLL_MS };
}

/**
 * Conversaciones sin leer, para la insignia del menú lateral. Solo se consulta FUERA del Inbox (ahí el listado ya trae los conteos y la insignia conserva el último valor); la conexión en vivo la
 * refresca y, sin ella, una consulta lenta. Si falla, la insignia simplemente no aparece.
 */
export function useInboxUnread(enabled: boolean): number {
  const poll = usePolling();
  const q = useQuery({ queryKey: ['inbox-unread'], enabled, retry: false, staleTime: 30_000, refetchInterval: poll.list, queryFn: async () => (await api<ConversationList>('/conversations?tab=working&limit=1')).counts?.unread ?? 0 });
  return q.data ?? 0;
}

export const DEFAULT_INBOX_FILTERS: InboxFilters = { tab: 'working', q: '', owner: '', queue: '', channel: '', tag: '', unread: false, recent: false, favorite: false, agent: false, sla: '', followUp: '', followUpStep: '', followUpSilence: '' };

/** Cuántos filtros (además de la pestaña) están puestos. */
export const activeFilterCount = (f: InboxFilters): number => [f.owner, f.queue, f.channel, f.tag, f.sla, f.followUp, f.followUpStep, f.followUpSilence].filter(Boolean).length + (f.unread ? 1 : 0) + (f.recent ? 1 : 0) + (f.favorite ? 1 : 0) + (f.agent ? 1 : 0);

function listQuery(f: InboxFilters, cursor: string | undefined): string {
  const p = new URLSearchParams({ tab: f.tab });
  if (f.q.trim()) p.set('q', f.q.trim());
  for (const k of ['owner', 'queue', 'channel', 'tag'] as const) if (f[k]) p.set(k, f[k]);
  if (f.sla) p.set('sla', f.sla);
  if (f.unread) p.set('unread', '1');
  if (f.favorite) p.set('favorite', '1');
  if (f.agent) p.set('agent', '1');
  if (f.followUp) p.set('follow_up', f.followUp);
  if (f.followUpStep) p.set('follow_up_step', f.followUpStep);
  if (f.followUpSilence) p.set('follow_up_silence', f.followUpSilence);
  if (cursor) p.set('cursor', cursor);
  p.set('limit', '30');
  return `?${p.toString()}`;
}

/** Conversaciones que la persona puede ver, con la pestaña y los filtros puestos. La primera página trae además los conteos de las pestañas. */
export function useConversations(f: InboxFilters) {
  const poll = usePolling();
  return useInfiniteQuery({
    queryKey: ['conversations', f],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<ConversationList>(`/conversations${listQuery(f, pageParam)}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: poll.list,
    placeholderData: keepPreviousData,
  });
}

/** Pone o quita la estrella de la persona en una conversación (personal; el servidor devuelve la conversación ya actualizada). */
export function useFavorite(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => api<Conversation>(`/conversations/${id}/favorite`, { method: on ? 'PUT' : 'DELETE' }),
    onSuccess: (c) => {
      qc.setQueryData(['conversation', id], c);
      void qc.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}

export function useConversation(id: string) {
  const poll = usePolling();
  return useQuery({ queryKey: ['conversation', id], queryFn: () => api<Conversation>(`/conversations/${id}`), refetchInterval: poll.thread });
}

/** El hilo: la primera página es la más reciente; las siguientes, más antiguas. */
export function useMessages(id: string) {
  const poll = usePolling();
  return useInfiniteQuery({
    queryKey: ['messages', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<ChatMessagePage>(`/conversations/${id}/messages?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: poll.thread,
  });
}

/** Opciones de los filtros (colas, conexiones, personas, etiquetas). */
export function useInboxOptions() {
  return useQuery({ queryKey: ['inbox-options'], staleTime: 60_000, queryFn: () => api<InboxOptions>('/conversations/options') });
}

/** Pide el teléfono al cliente con el botón «Compartir contacto» (ADR-81, 81.2). */
export function useRequestPhone(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: () => api<ChatMessage>(`/conversations/${id}/request-phone`, { method: 'POST' }), onSettled: refresh });
}

function useRefresh(id: string) {
  const qc = useQueryClient();
  return () => Promise.all([qc.invalidateQueries({ queryKey: ['transfer-options', id] }), qc.invalidateQueries({ queryKey: ['conversation', id] }), qc.invalidateQueries({ queryKey: ['messages', id] }), qc.invalidateQueries({ queryKey: ['conversations'] })]);
}

/**
 * Escribe al cliente. El mensaje vuelve con su estado (`queued`, `sent` o `failed`) o, con la ventana para editar antes de enviar (ADR-83), como «en espera»: entonces se pone enseguida al
 * final del hilo, sin esperar a la siguiente consulta.
 */
export function useSendReply(id: string) {
  const qc = useQueryClient();
  const refresh = useRefresh(id);
  // `reply_to_message_id` (v13 S3.3): cita un mensaje de la conversación; sin él, el cuerpo es el de siempre
  return useMutation({
    mutationFn: (input: string | { text: string; reply_to_message_id?: string | undefined }) =>
      api<ChatMessage | HeldMessage>(`/conversations/${id}/messages`, { method: 'POST', body: typeof input === 'string' ? { text: input } : { text: input.text, ...(input.reply_to_message_id ? { reply_to_message_id: input.reply_to_message_id } : {}) } }),
    onSuccess: async (r) => {
      if (!('held' in r)) return;
      // Una consulta que iba en camino respondería sin él: se descarta antes de ponerlo
      await qc.cancelQueries({ queryKey: ['held', id] });
      qc.setQueryData<{ items: HeldMessage[] }>(['held', id], (cur) => ({ items: [...(cur?.items ?? []).filter((h) => h.id !== r.id), r] }));
    },
    onSettled: () => Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['held', id] })]),
  });
}

/** Lo que está en espera o no salió en esta conversación (ADR-83). */
export function useHeldMessages(id: string) {
  const poll = usePolling();
  return useQuery({ queryKey: ['held', id], staleTime: 0, retry: false, refetchInterval: poll.thread, queryFn: () => api<{ items: HeldMessage[] }>(`/conversations/${id}/held`) });
}

/** Editar, guardar, deshacer y «Enviar ahora» sobre un mensaje en espera. Después de cada uno se vuelve a mirar lo que quedó y el hilo (también si falló: pudo haber salido ya). */
export function useHeldActions(id: string) {
  const qc = useQueryClient();
  const refresh = useRefresh(id);
  const after = () => Promise.all([qc.invalidateQueries({ queryKey: ['held', id] }), refresh()]);
  const url = (heldId: string) => `/conversations/${id}/held/${heldId}`;
  return {
    edit: useMutation({ mutationFn: (heldId: string) => api<HeldMessage>(`${url(heldId)}/edit`, { method: 'POST' }), onSettled: after }),
    save: useMutation({ mutationFn: ({ heldId, text }: { heldId: string; text: string }) => api<HeldMessage>(url(heldId), { method: 'PATCH', body: { text } }), onSettled: after }),
    discard: useMutation({ mutationFn: (heldId: string) => api<HeldMessage>(url(heldId), { method: 'DELETE' }), onSettled: after }),
    sendNow: useMutation({ mutationFn: (heldId: string) => api<HeldMessage>(`${url(heldId)}/send`, { method: 'POST' }), onSettled: after }),
  };
}

/** A qué conversaciones se puede reenviar: las abiertas que la persona ve (en curso y por atender), por nombre o teléfono. */
export function useForwardTargets(search: string) {
  return useQuery({
    queryKey: ['forward-targets', search],
    placeholderData: keepPreviousData,
    staleTime: 5_000,
    retry: false,
    queryFn: async () => {
      const q = search ? `&q=${encodeURIComponent(search)}` : '';
      const [working, pending] = await Promise.all([api<ConversationList>(`/conversations?tab=working&limit=50${q}`), api<ConversationList>(`/conversations?tab=pending&limit=50${q}`)]);
      return [...working.items, ...pending.items].sort((a, b) => (b.last_message_at ?? '').localeCompare(a.last_message_at ?? ''));
    },
  });
}

/** Reenvía un mensaje de esta conversación a otra. La llave evita mandarlo dos veces al reintentar. */
export function useForwardMessage(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, to, key }: { messageId: string; to: string; key: string }) =>
      api<ChatMessage>(`/conversations/${id}/messages/${messageId}/forward`, { method: 'POST', headers: { 'idempotency-key': key }, body: { to_conversation_id: to } }),
    onSettled: (_d, _e, v) => Promise.all([qc.invalidateQueries({ queryKey: ['conversation', v.to] }), qc.invalidateQueries({ queryKey: ['messages', v.to] }), qc.invalidateQueries({ queryKey: ['conversations'] })]),
  });
}

/** Edita el texto de un mensaje que ya salió (WhatsApp por QR). */
export function useEditMessage(id: string) {
  const refresh = useRefresh(id);
  return useMutation({
    mutationFn: ({ messageId, text }: { messageId: string; text: string }) => api<{ id: string; pending: boolean }>(`/conversations/${id}/messages/${messageId}`, { method: 'PATCH', body: { text } }),
    onSettled: refresh,
  });
}

/** «Eliminar para todos» un mensaje que ya salió (WhatsApp por QR). */
export function useDeleteMessage(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (messageId: string) => api<{ id: string; pending: boolean }>(`/conversations/${id}/messages/${messageId}`, { method: 'DELETE' }), onSettled: refresh });
}

/** Cancela la edición o eliminación que espera, o quita el aviso de una que no se pudo (ADR-84). */
export function useCancelMessageChange(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (messageId: string) => api<{ id: string; cancelled: boolean }>(`/conversations/${id}/messages/${messageId}/change`, { method: 'DELETE' }), onSettled: refresh });
}

/** Envía una respuesta rápida con sus archivos (V25): sale todo o nada. La llave evita duplicar al reintentar. */
export function useSendQuickReply(id: string) {
  const refresh = useRefresh(id);
  return useMutation({
    mutationFn: ({ replyId, key, text, assetIds }: { replyId: string; key: string; text: string; assetIds: string[] }) =>
      api<{ messages: ChatMessage[] }>(`/conversations/${id}/quick-replies/${replyId}/send`, { method: 'POST', headers: { 'idempotency-key': key }, body: { text, asset_ids: assetIds } }),
    onSettled: refresh,
  });
}

/** Las plantillas que se pueden enviar en esta conversación (las de su conexión). Solo se piden al abrir el selector. */
export function useConversationTemplates(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['conversation-templates', id], enabled, staleTime: 0, retry: false, queryFn: () => api<TemplateList>(`/conversations/${id}/templates`) });
}

/** Las respuestas rápidas que puede usar quien escribe, ya resueltas con los datos del contacto de la conversación. */
export function useConversationQuickReplies(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['conversation-quick-replies', id], enabled, staleTime: 30_000, retry: false, queryFn: () => api<{ items: ResolvedQuickReply[] }>(`/conversations/${id}/quick-replies`) });
}

/** Los mensajes programados de la conversación (pendientes y, 24 h, los que no salieron). Se vuelven a pedir con el hilo. */
export function useScheduledMessages(id: string) {
  const poll = usePolling();
  return useQuery({ queryKey: ['scheduled', id], staleTime: 5_000, retry: false, refetchInterval: poll.thread, queryFn: () => api<{ items: ScheduledMessage[]; time_zone?: string }>(`/conversations/${id}/scheduled`) });
}

/** Las pestañas de la lista global de programados: pendientes, los que salieron y los que no (cancelados o fallidos); los dos últimos, de las últimas 24 h. */
export type ScheduledView = 'scheduled' | 'sent' | 'not_sent';
/** Filtros de la lista global (v13 S2.3): solo los míos, un contacto y un rango de fechas de envío (instantes ISO). */
export interface ScheduledFilters { mine: boolean; contactId?: string | undefined; from?: string | undefined; to?: string | undefined }

/** Todo lo programado que la persona ve, de todas sus conversaciones (M5.10; v13 S2.3 añade «enviados», contacto y rango de fechas). */
export function useAllScheduled(status: ScheduledView, filters: ScheduledFilters) {
  const poll = usePolling();
  const { mine, contactId, from, to } = filters;
  return useInfiniteQuery({
    queryKey: ['scheduled', 'all', status, mine, contactId ?? '', from ?? '', to ?? ''],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ status });
      if (mine) p.set('mine', '1');
      if (contactId) p.set('contact_id', contactId);
      if (from) p.set('from', from);
      if (to) p.set('to', to);
      if (pageParam) p.set('cursor', pageParam);
      return api<ScheduledPageData>(`/scheduled?${p.toString()}`);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    refetchInterval: poll.list,
  });
}

/** Cancela un programado desde la vista global (la conversación va en la llamada: la ruta es la de siempre). */
export function useCancelScheduledAny() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { conversationId: string; id: string }) => api<ScheduledMessage>(`/conversations/${input.conversationId}/scheduled/${input.id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['scheduled'] }),
  });
}

/** Programa un texto para que salga solo a la hora indicada (instante ISO con zona). */
export function useScheduleMessage(id: string) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (input: { text: string; send_at: string }) => api<ScheduledMessage>(`/conversations/${id}/scheduled`, { method: 'POST', body: input }), onSettled: () => qc.invalidateQueries({ queryKey: ['scheduled', id] }) });
}

/** «Enviar ahora» (v13 S2.4): saca un programado pendiente antes de su hora. Refresca el hilo, los programados y la lista de conversaciones. */
export function useSendScheduledNow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scheduledId: string) => api<ScheduledMessage>(`/conversations/${id}/scheduled/${scheduledId}/send`, { method: 'POST' }),
    onSettled: () => {
      for (const key of ['scheduled', 'messages', 'conversation', 'conversations']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export function useCancelScheduled(id: string) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (scheduledId: string) => api<ScheduledMessage>(`/conversations/${id}/scheduled/${scheduledId}`, { method: 'DELETE' }), onSettled: () => qc.invalidateQueries({ queryKey: ['scheduled', id] }) });
}

/** Envía una plantilla aprobada con el valor de cada variable (clave = id de la variable). El mensaje vuelve con su estado. */
export function useSendTemplate(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (input: { template_id: string; params: Record<string, string>; header_attachment_id?: string; header_asset_id?: string }) => api<ChatMessage>(`/conversations/${id}/template`, { method: 'POST', body: input }), onSettled: refresh });
}

/** Guarda una nota interna; `mentions` son las personas nombradas con «@» (el servidor valida a cada una y les avisa). */
export function useSendNote(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (input: { text: string; mentions?: string[] }) => api<ChatMessage>(`/conversations/${id}/notes`, { method: 'POST', body: input }), onSettled: refresh });
}

/** A quién se puede mencionar con «@» en las notas de esta conversación (las que aún no la ven vienen desactivadas). */
export function useMentionOptions(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['mention-options', id], enabled, retry: false, staleTime: 30_000, queryFn: () => api<{ items: MentionOption[] }>(`/conversations/${id}/mention-options`) });
}

/** Asigna o cambia el departamento de la conversación (V24; solo con permiso). */
export function useSetQueue(id: string) {
  const qc = useQueryClient();
  const refresh = useRefresh(id);
  return useMutation({
    mutationFn: (queueId: string) => api<Conversation & { warning: 'OWNER_NOT_IN_QUEUE' | null }>(`/conversations/${id}/queue`, { method: 'PUT', body: { queue_id: queueId } }),
    onSuccess: ({ warning: _warning, ...c }) => qc.setQueryData(['conversation', id], c),
    onSettled: () => Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['sale-options', id] })]),
  });
}

export type ConversationAction = 'accept' | 'take' | 'close';

/** Aceptar, tomar o finalizar: el servidor devuelve la conversación ya actualizada. */
export function useConversationAction(id: string) {
  const qc = useQueryClient();
  const refresh = useRefresh(id);
  return useMutation({
    mutationFn: (action: ConversationAction) => api<Conversation>(`/conversations/${id}/${action}`, { method: 'POST' }),
    onSuccess: (c) => qc.setQueryData(['conversation', id], c),
    onSettled: refresh,
  });
}

/** Elimina la conversación (borrado lógico, solo el administrador): desaparece de la bandeja; los mensajes se conservan. */
export function useDeleteConversation(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ id: string; deleted: true }>(`/conversations/${id}`, { method: 'DELETE' }),
    onSettled: async () => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['conversations'] }), qc.invalidateQueries({ queryKey: ['scheduled'] })]);
      qc.removeQueries({ queryKey: ['conversation', id] });
      qc.removeQueries({ queryKey: ['messages', id] });
    },
  });
}

/** Marca como leída (solo cuenta si quien la abre es su dueño). Un fallo aquí no se le muestra a nadie: se reintenta en el siguiente aviso. */
export function useMarkRead(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<Conversation>(`/conversations/${id}/read`, { method: 'POST' }),
    onSuccess: (c) => {
      qc.setQueryData(['conversation', id], c);
      return qc.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}

/** A quién se puede transferir o compartir, con su carga y si está en la cola de la conversación. */
export function useTransferOptions(id: string, enabled: boolean) {
  return useQuery({ queryKey: ['transfer-options', id], enabled, staleTime: 0, queryFn: () => api<TransferOptions>(`/conversations/${id}/transfer-options`) });
}

export interface TransferInput {
  to_user_id: string;
  keep_as?: 'reply' | 'view';
  note?: string;
}

/** Pasa la conversación (y el lead) a otra persona, que debe aceptarla. */
export function useTransfer(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (input: TransferInput) => api<TransferResult>(`/conversations/${id}/transfer`, { method: 'POST', body: input }), onSettled: refresh });
}

export interface ShareInput {
  user_id: string;
  permission: 'reply' | 'view';
  note?: string;
}

/** Da acceso a otra persona sin cambiar el dueño. */
export function useShare(id: string) {
  const qc = useQueryClient();
  const refresh = useRefresh(id);
  return useMutation({
    mutationFn: (input: ShareInput) => api<Conversation>(`/conversations/${id}/share`, { method: 'POST', body: input }),
    onSuccess: (c) => qc.setQueryData(['conversation', id], c),
    onSettled: refresh,
  });
}

/** Quita el acceso de un colaborador (o la propia persona deja de participar). */
export function useRevoke(id: string) {
  const refresh = useRefresh(id);
  return useMutation({ mutationFn: (userId: string) => api<RevokeResult>(`/conversations/${id}/participants/${userId}`, { method: 'DELETE' }), onSettled: refresh });
}

/** Qué hace el agente de IA en la conversación (404 si la persona no puede verla; sin agente, `agent: null`). */
export function useAgentStatus(id: string) {
  const poll = usePolling();
  return useQuery({ queryKey: ['conversation-ai', id], retry: false, staleTime: 5_000, refetchInterval: poll.thread, queryFn: () => api<AgentStatus>(`/conversations/${id}/ai`) });
}

/** Tomar el control (pausar al agente) o reanudarlo. Devuelve el estado nuevo. */
export function useAgentControl(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'pause' | 'resume') => api<AgentStatus>(`/conversations/${id}/ai/${action}`, { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(['conversation-ai', id], s),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ['conversation-ai', id] }), qc.invalidateQueries({ queryKey: ['messages', id] })]),
  });
}

/** El seguimiento con IA de la conversación (ADR-87): su cadena, qué se puede hacer y, si no, por qué. */
export function useFollowUp(id: string) {
  const poll = usePolling();
  return useQuery({ queryKey: ['conversation-follow-up', id], retry: false, staleTime: 5_000, refetchInterval: poll.thread, queryFn: () => api<FollowUpPanel>(`/conversations/${id}/follow-up`) });
}

export type FollowUpAction = 'activate' | 'pause' | 'resume' | 'cancel';

/** Activar, pausar, reanudar o cancelar el seguimiento; devuelve el panel nuevo. */
export function useFollowUpAction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: FollowUpAction) => api<FollowUpPanel>(action === 'activate' ? `/conversations/${id}/follow-up` : `/conversations/${id}/follow-up/${action}`, { method: 'POST' }),
    onSuccess: (p) => qc.setQueryData(['conversation-follow-up', id], p),
    // sin devolver las recargas: la acción termina cuando el servidor responde, no cuando se vuelven a pedir los datos (los botones no se quedan «ocupados»)
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['conversation-follow-up', id] });
      void qc.invalidateQueries({ queryKey: ['messages', id] });
    },
  });
}

export function useRetryMessage(conversationId: string) {
  const refresh = useRefresh(conversationId);
  return useMutation({ mutationFn: (messageId: string) => api<ChatMessage>(`/messages/${messageId}/retry`, { method: 'POST' }), onSettled: refresh });
}

export interface UploadedAttachment {
  id: string;
  kind: string;
  mime_type: string;
  filename: string | null;
  size_bytes: number;
  scan_status: string;
}

/** Reacciona a un mensaje del cliente con un emoji (o la quita con `null`). Falla si el proveedor la rechaza: no hay cola, la persona reintenta. */
export function useReact(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, emoji }: { messageId: string; emoji: string | null }) => api<{ id: string; my_reaction: string | null }>(`/conversations/${conversationId}/messages/${messageId}/reaction`, { method: 'PUT', body: { emoji } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['messages', conversationId] }),
  });
}

export function useUploadAttachment(conversationId: string) {
  return useMutation({
    mutationFn: async (input: File | { asFile: File }): Promise<UploadedAttachment> => {
      // El archivo original (opción de documentos por QR) se sube tal cual; las fotos pesadas se reducen antes de subir (V23-C)
      const asFile = 'asFile' in input;
      const file = 'asFile' in input ? input.asFile : await prepareImage(input);
      const res = await fetch(`/v1/conversations/${conversationId}/attachments${asFile ? '?as=file' : ''}`, {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name), 'x-requested-by': 'sales-smart-web', ...(tokens.get() ? { authorization: `Bearer ${tokens.get()}` } : {}) },
        body: await file.arrayBuffer(),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
        throw new ApiError(res.status, body?.error?.code ?? 'UNKNOWN', body?.error?.message ?? `Error ${res.status}`, undefined, undefined, (body?.error?.details as ErrorDetail[]) ?? []);
      }
      return (await res.json()) as UploadedAttachment;
    },
  });
}

export function useSendMedia(conversationId: string) {
  const refresh = useRefresh(conversationId);
  return useMutation({ mutationFn: (input: { attachment_id: string; caption?: string }) => api<ChatMessage>(`/conversations/${conversationId}/media`, { method: 'POST', body: input }), onSettled: refresh });
}
