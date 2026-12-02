import { eq } from 'drizzle-orm';
import { agentChannels, type TenantTx } from '../../db';
import { writeAudit } from '../audit';

/**
 * Suelta el vínculo de una conexión con su agente cuando la conexión se elimina (V29). SIEMPRE dentro de la misma transacción del borrado lógico: si no, el agente queda
 * «vinculado» a una conexión que nadie puede ver ni desmarcar y su guardado de conexiones falla. Deja rastro en la auditoría DEL AGENTE (`channels`, origen `automation`: lo
 * hace el sistema como consecuencia del borrado). Devuelve cuántos vínculos soltó (0 o 1: una conexión usa como máximo un agente).
 */
export async function releaseAgentLinks(tx: TenantTx, channelId: string): Promise<number> {
  const released = await tx.delete(agentChannels).where(eq(agentChannels.channelId, channelId)).returning({ agentId: agentChannels.agentId });
  for (const r of released) await writeAudit(tx, { entityType: 'agent', entityId: r.agentId, field: 'channels', oldValue: { channel_id: channelId }, newValue: { released: true, reason: 'connection_deleted' }, source: 'automation' });
  return released.length;
}
