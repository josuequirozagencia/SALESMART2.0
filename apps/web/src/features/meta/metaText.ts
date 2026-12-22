import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import type { MetaBranch, MetaConnection } from './useMeta';

/** El motivo que dio Meta (viaja como detalle de la validación) o, si no hay, el aviso genérico. */
export const metaReason = (e: unknown, fallback: string): string => (e instanceof ApiError && e.details[0]?.message ? e.details[0].message : friendlyError(e, fallback));

export const PROVIDER_LABEL: Record<string, string> = { meta_cloud: 'WhatsApp oficial', evolution: 'WhatsApp por QR', waha: 'WhatsApp por QR', zernio: 'WhatsApp vía Zernio' };

/** «hoy 9:21» si fue hoy; si no, la fecha corta de siempre. */
export function checkedAt(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString() ? `hoy ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}` : shortDateTime(iso);
}

/** La mensajería de una sucursal en una línea: la de la empresa (en la por omisión) y las de los números que mandan con su token. */
export function messagingSummary(branch: MetaBranch, connections: MetaConnection[], companyDataset: string | null): string {
  const own = connections.filter((c) => c.branch_id === branch.id && c.messaging_dataset_id).map((c) => c.messaging_dataset_id!);
  const all = [...new Set([...(branch.is_default && companyDataset ? [companyDataset] : []), ...own])];
  if (all.length === 0) return 'mensajería sin configurar';
  return all.length === 1 ? `dataset de mensajes ${all[0]}` : `${all.length} datasets de mensajes`;
}

/** ¿Hay algo que arreglar en esta sucursal? El rechazo de su token, el de alguno de sus números o eventos que no salieron. */
export function branchProblem(branch: MetaBranch, connections: MetaConnection[]): string | null {
  return branch.last_error ?? connections.find((c) => c.branch_id === branch.id && c.error)?.error ?? null;
}
