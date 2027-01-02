import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export type LedgerKind = 'welcome' | 'grant' | 'purchase' | 'use' | 'test' | 'suggest' | 'follow_up' | 'variants' | 'summary';
export const KIND_LABEL: Record<LedgerKind, string> = { welcome: 'Bienvenida', grant: 'Regalo', purchase: 'Compra', use: 'Uso', test: 'Prueba', suggest: 'Sugerencia', follow_up: 'Seguimiento', variants: 'Variaciones', summary: 'Resumen' };

/** Lo que ve el CLIENTE de un movimiento: créditos y a qué corresponde. Nunca el costo ni el margen. */
export interface LedgerItem {
  id: string;
  kind: LedgerKind;
  credits: number;
  balance_after: number;
  ref: string | null;
  created_at: string;
}
export interface CreditsPage<I = LedgerItem> {
  balance: number;
  held: number;
  available: number;
  items: I[];
  next_cursor: string | null;
}

/** Saldo y movimientos de la empresa (el saldo y el apartado vienen en cada página; se muestran los de la primera). */
export function useAiCredits() {
  return useInfiniteQuery({
    queryKey: ['ai-credits'],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<CreditsPage>(`/ai/credits?limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

/** El consumo reciente, para «Plan y créditos IA»: créditos y conteos, sin costo ni margen. */
export interface CreditsUsage {
  balance: number;
  held: number;
  available: number;
  used_30d: number;
  days_left: number | null;
  reference: number;
  low: boolean;
  replied_conversations_30d: number;
}

export function useCreditsSummary() {
  return useQuery({ queryKey: ['ai-credits', 'summary'], retry: false, queryFn: () => api<CreditsUsage>('/ai/credits/summary') });
}

// ---------------------------------------------------------------- plataforma (Súper Admin)

export interface AiPricing { usd_per_credit: string; global_margin_pct: string; updated_at: string }
export interface AiOrg {
  id: string;
  name: string;
  state: string;
  balance: number;
  held: number;
  granted: number;
  used: number;
  margin_pct: string;
  margin_override: boolean;
}
export interface AiOrgList { items: AiOrg[]; next_cursor: string | null; pricing: AiPricing }
/** Un movimiento visto por el Súper Admin: agrega costo y margen. */
export interface PlatformLedgerItem extends LedgerItem { cost_usd: string | null; margin_pct: string | null; created_by: string | null }

export function useAiOrgs(q: string) {
  return useQuery({ queryKey: ['platform', 'ai', 'orgs', q], retry: false, queryFn: () => api<AiOrgList>(`/platform/ai/organizations?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`) });
}

export function useAiLedger(orgId: string) {
  return useInfiniteQuery({
    queryKey: ['platform', 'ai', 'ledger', orgId],
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<CreditsPage<PlatformLedgerItem>>(`/platform/ai/organizations/${orgId}/ledger?limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useAiPlatformMutations() {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ['platform', 'ai'] });
  return {
    setPricing: useMutation({ mutationFn: (b: { usd_per_credit: string; global_margin_pct: string }) => api<AiPricing>('/platform/ai/pricing', { method: 'PUT', body: b }), onSettled: done }),
    setMargin: useMutation({ mutationFn: ({ id, margin_pct }: { id: string; margin_pct: string | null }) => api<{ id: string; margin_pct: string; margin_override: boolean }>(`/platform/ai/organizations/${id}/margin`, { method: 'PUT', body: { margin_pct } }), onSettled: done }),
    grant: useMutation({
      mutationFn: ({ id, credits, note, key }: { id: string; credits: number; note: string; key: string }) =>
        api<{ item: LedgerItem; balance: number; replayed: boolean }>(`/platform/ai/organizations/${id}/grants`, { method: 'POST', body: { credits, note }, headers: { 'Idempotency-Key': key } }),
      onSettled: done,
    }),
  };
}

/** Topes diarios de la IA por empresa (cada uno cuenta las últimas 24 horas). SOLO plataforma. */
export interface AiLimits { tests_per_day: number; suggestions_per_day: number; follow_ups_per_day: number; transcriptions_per_day: number; images_per_day: number; audio_max_seconds: number; shares_per_day: number; agenda_actions_per_conversation: number; updated_at: string }

export function useAiLimits() {
  return useQuery({ queryKey: ['platform', 'ai', 'limits'], retry: false, queryFn: () => api<AiLimits>('/platform/ai/limits') });
}

export function useSetAiLimits() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Pick<AiLimits, 'tests_per_day' | 'suggestions_per_day' | 'follow_ups_per_day'> & Partial<Pick<AiLimits, 'transcriptions_per_day' | 'images_per_day' | 'audio_max_seconds' | 'shares_per_day' | 'agenda_actions_per_conversation'>>) => api<AiLimits>('/platform/ai/limits', { method: 'PUT', body: b }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'ai', 'limits'] }),
  });
}

/** Precio de un modelo de IA (dólares por millón de tokens). SOLO plataforma. */
export interface AiModelPrice { model: string; kind: 'embedding' | 'chat' | 'transcription'; usd_per_1m_input: string; usd_per_1m_output: string; /** ¿Entiende imágenes? (solo modelos de chat; ADR-70). */ vision: boolean; /** El modelo de transcripción elegido y el que está en uso (V23-D). */ preferred?: boolean; in_use?: boolean; usd_per_minute: string | null; updated_at: string }

export function useAiModels() {
  return useQuery({ queryKey: ['platform', 'ai', 'models'], retry: false, queryFn: () => api<AiModelPrice[]>('/platform/ai/models') });
}

/** Da de alta un modelo de chat nuevo (v11 S4): su nombre exacto en OpenAI y su precio. Los agentes podrán elegirlo. */
export function useAddModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { model: string; kind?: 'chat' | 'transcription'; usd_per_1m_input?: string; usd_per_1m_output?: string; vision?: boolean; usd_per_minute?: string }) => api<AiModelPrice>('/platform/ai/models', { method: 'POST', body: b }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'ai', 'models'] }),
  });
}

/** Elige el modelo de transcripción que se usa para los audios (V23-D). */
export function useAudioModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (model: string) => api<{ model: string; preferred: true }>(`/platform/ai/models/${encodeURIComponent(model)}/use-for-audio`, { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'ai', 'models'] }),
  });
}

export function useSetModelPrice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ model, usd_per_1m_input, usd_per_1m_output, vision, usd_per_minute }: { model: string; usd_per_1m_input?: string; usd_per_1m_output?: string; vision?: boolean; usd_per_minute?: string }) => api<AiModelPrice>(`/platform/ai/models/${encodeURIComponent(model)}`, { method: 'PUT', body: { ...(usd_per_1m_input !== undefined ? { usd_per_1m_input } : {}), ...(usd_per_1m_output !== undefined ? { usd_per_1m_output } : {}), ...(usd_per_minute !== undefined ? { usd_per_minute } : {}), ...(vision !== undefined ? { vision } : {}) } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'ai', 'models'] }),
  });
}
