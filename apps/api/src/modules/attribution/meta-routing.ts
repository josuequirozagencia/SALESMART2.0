/**
 * A qué pixel y a qué cuenta de WhatsApp Business va cada evento (ADR-90, fase 2). Funciones puras: no leen la base ni llaman a Meta.
 *
 * - El PIXEL lo elige el departamento (`queues.meta_branch_id`).
 * - La MENSAJERÍA la elige la conexión por la que entró el clic (`channel_accounts`), nunca el departamento: Meta exige que la cuenta de WhatsApp Business sea la vinculada a la página del anuncio.
 * - Sin nada asignado manda lo de la empresa, como antes de las sucursales.
 */

export interface BranchRef {
  id: string;
  isDefault: boolean;
  status: string;
}

export interface MessagingRef {
  /** Sucursal con cuyo token se manda; null = la por omisión. */
  branchId: string | null;
  /** La cuenta de WhatsApp Business de la conexión: la oficial, la de `whatsapp_accounts`; las demás, la escrita a mano. */
  wabaId: string | null;
  /** Dataset de mensajería ligado a esa cuenta. Sin él, la conexión no tiene mensajería propia. */
  messagingDatasetId: string | null;
}

/** La sucursal que de verdad vale: la asignada si sigue activa; si no, la por omisión. `null` = la empresa no tiene sucursales. */
export function effectiveBranch<B extends BranchRef>(assignedId: string | null | undefined, branches: readonly B[]): B | null {
  const assigned = assignedId ? branches.find((b) => b.id === assignedId && b.status === 'active') : undefined;
  return assigned ?? branches.find((b) => b.isDefault) ?? null;
}

export type MessagingTarget =
  /** La conexión no tiene cuenta propia: vale la mensajería de la empresa. */
  | { via: 'company' }
  | { via: 'connection'; branchId: string | null; wabaId: string; messagingDatasetId: string };

export function resolveMessaging(connection: MessagingRef | null, branches: readonly BranchRef[]): MessagingTarget {
  if (!connection?.wabaId || !connection.messagingDatasetId) return { via: 'company' };
  const branch = effectiveBranch(connection.branchId, branches);
  return { via: 'connection', branchId: branch?.id ?? null, wabaId: connection.wabaId, messagingDatasetId: connection.messagingDatasetId };
}

export interface ConnectionCandidate {
  channelId: string | null | undefined;
  /** La conexión se borró o ya no existe: no sirve. */
  usable: boolean;
}

/** La primera conexión que sirve, en orden de preferencia: la del clic del evento, la del último clic del contacto y la de su última conversación. */
export function firstUsableChannel(candidates: readonly ConnectionCandidate[]): string | null {
  return candidates.find((c) => !!c.channelId && c.usable)?.channelId ?? null;
}
