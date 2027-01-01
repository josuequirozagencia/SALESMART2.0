import { and, eq, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { whatsappAccounts, type TenantTx } from '../../db';

/**
 * Meta rechazó el token de una conexión oficial (vencido, revocado o mal copiado): se anota DESDE CUÁNDO y la tarea de salud avisa a los administradores. Se conserva la primera vez.
 * `askedAt` es el momento en que se hizo la pregunta a Meta: si después se pegó y comprobó un token nuevo (`last_check_at` más reciente), el rechazo era del token viejo y no cuenta.
 */
export async function noteTokenRejected(tx: TenantTx, channelId: string, askedAt: Date): Promise<void> {
  await tx
    .update(whatsappAccounts)
    .set({ tokenRejectedAt: new Date() })
    .where(and(eq(whatsappAccounts.channelAccountId, channelId), isNull(whatsappAccounts.tokenRejectedAt), or(isNull(whatsappAccounts.lastCheckAt), lte(whatsappAccounts.lastCheckAt, askedAt))));
}

/** Meta aceptó el token (sincronizó, envió o se comprobó): deja de estar rechazado. Sin nada anotado no escribe. */
export async function noteTokenAccepted(tx: TenantTx, channelId: string): Promise<void> {
  await tx.update(whatsappAccounts).set({ tokenRejectedAt: null }).where(and(eq(whatsappAccounts.channelAccountId, channelId), isNotNull(whatsappAccounts.tokenRejectedAt)));
}
