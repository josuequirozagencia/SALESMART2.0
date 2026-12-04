import { and, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { channelAccounts, socialAccounts, type TenantTx } from '../../db';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import type { SocialPlatform } from './social.ports';

/** El proveedor de los canales de la Bandeja que vienen de Zernio (ADR-82): sin credenciales propias, porque la clave es de la plataforma. */
export const SOCIAL_CHANNEL_PROVIDER = 'zernio';

const LABEL: Record<SocialPlatform, string> = { facebook: 'Messenger', instagram: 'Instagram', whatsapp: 'WhatsApp' };
const MAX_NAME = 60;

type AccountRow = typeof socialAccounts.$inferSelect;

/** Serializa dentro de la empresa todo lo que crea o mueve cuentas sociales y sus canales. */
export async function lockSocial(tx: TenantTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`social:${TenantContext.current().organizationId}`}, 0))`);
}

/**
 * El canal de la Bandeja de una cuenta social: UNO por cuenta. Se llama con `lockSocial` tomado, dentro de la transacción del que llama. Si la misma página, cuenta de Instagram o número se
 * volvió a conectar desde cero (otro identificador en Zernio), el canal anterior —y con él sus conversaciones— pasa a la cuenta nueva. Una cuenta desconectada deja su canal apagado, nunca borrado.
 */
export async function ensureSocialChannel(tx: TenantTx, row: AccountRow): Promise<string> {
  const status = row.status === 'disconnected' ? 'disabled' : 'active';
  const own = row.channelAccountId ?? (await adoptable(tx, row));
  if (own) {
    await tx.update(channelAccounts).set({ status, updatedAt: new Date() }).where(and(eq(channelAccounts.id, own), ne(channelAccounts.status, status)));
    if (row.channelAccountId !== own) await tx.update(socialAccounts).set({ channelAccountId: own, updatedAt: new Date() }).where(eq(socialAccounts.id, row.id));
    return own;
  }
  const platform = row.platform as SocialPlatform;
  const name = await freeName(tx, LABEL[platform], row.displayName ?? row.username);
  const [channel] = await tx.insert(channelAccounts).values({ provider: SOCIAL_CHANNEL_PROVIDER, isOfficial: true, name, status, settings: { platform }, createdBy: row.connectedBy }).returning({ id: channelAccounts.id });
  await tx.update(socialAccounts).set({ channelAccountId: channel!.id, updatedAt: new Date() }).where(eq(socialAccounts.id, row.id));
  await writeAudit(tx, { entityType: 'channel', entityId: channel!.id, newValue: { provider: SOCIAL_CHANNEL_PROVIDER, platform, social_account_id: row.id }, source: 'automation' });
  return channel!.id;
}

/** Apaga el canal de una cuenta que se desconecta (si lo tiene). */
export async function disableSocialChannel(tx: TenantTx, channelAccountId: string | null): Promise<void> {
  if (channelAccountId) await tx.update(channelAccounts).set({ status: 'disabled', updatedAt: new Date() }).where(eq(channelAccounts.id, channelAccountId));
}

/** El canal de una conexión anterior (ya desconectada) de la MISMA página, cuenta o número: se le quita a la fila vieja para dárselo a la nueva. */
async function adoptable(tx: TenantTx, row: AccountRow): Promise<string | null> {
  // En WhatsApp no está confirmado que el identificador de la red sea del número: se compara el número visible
  const same = row.platform === 'whatsapp' ? (row.username ? eq(socialAccounts.username, row.username) : null) : row.platformUserId ? eq(socialAccounts.platformUserId, row.platformUserId) : null;
  if (!same) return null;
  const [old] = await tx
    .select({ id: socialAccounts.id, channelAccountId: socialAccounts.channelAccountId })
    .from(socialAccounts)
    .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, socialAccounts.organizationId), eq(channelAccounts.id, socialAccounts.channelAccountId), isNull(channelAccounts.deletedAt)))
    .where(and(eq(socialAccounts.platform, row.platform), eq(socialAccounts.status, 'disconnected'), ne(socialAccounts.id, row.id), isNotNull(socialAccounts.channelAccountId), same))
    .orderBy(sql`${socialAccounts.disconnectedAt} DESC`)
    .limit(1);
  if (!old?.channelAccountId) return null;
  await tx.update(socialAccounts).set({ channelAccountId: null, updatedAt: new Date() }).where(eq(socialAccounts.id, old.id));
  return old.channelAccountId;
}

/** Nombre del canal: «Messenger · Mi página». Entre los canales vigentes no se repite. */
async function freeName(tx: TenantTx, label: string, who: string | null): Promise<string> {
  const clean = (who ?? '').replace(/\p{Cc}/gu, ' ').trim();
  const base = (clean ? `${label} · ${clean}` : label).slice(0, MAX_NAME).trim();
  const taken = new Set((await tx.select({ name: channelAccounts.name }).from(channelAccounts).where(isNull(channelAccounts.deletedAt))).map((c) => c.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, MAX_NAME - suffix.length).trim()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
