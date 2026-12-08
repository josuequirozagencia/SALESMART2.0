import { sql, type SQL } from 'drizzle-orm';
import type { TenantTx } from './types';

/**
 * ¿Hay una persona a punto de escribirle al cliente? (ADR-83): un mensaje en su cuenta atrás o en edición. Mientras lo haya, nadie automático se adelanta: el agente de IA no contesta, los
 * seguimientos esperan, la conversación no se reasigna ni se finaliza sola. Lo que quedó «sin enviar» no cuenta.
 */
export function noHeldPending(organizationId: SQL, conversationId: SQL): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM held_messages hm WHERE hm.organization_id = ${organizationId} AND hm.conversation_id = ${conversationId} AND hm.status IN ('waiting', 'editing'))`;
}

export async function hasHeldPending(tx: TenantTx, conversationId: string): Promise<boolean> {
  const res = await tx.execute(sql`SELECT 1 FROM held_messages WHERE conversation_id = ${conversationId} AND status IN ('waiting', 'editing') LIMIT 1`);
  return res.rows.length > 0;
}
