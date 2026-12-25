import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface SendLimits {
  per_day: number | null;
  per_week: number | null;
}

export function useSendLimits() {
  return useQuery({ queryKey: ['send-limits'], staleTime: 30_000, retry: false, queryFn: () => api<SendLimits>('/send-limits') });
}

export function useSaveSendLimits() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: SendLimits) => api<SendLimits>('/send-limits', { method: 'PUT', body }), onSuccess: (data) => qc.setQueryData(['send-limits'], data) });
}
