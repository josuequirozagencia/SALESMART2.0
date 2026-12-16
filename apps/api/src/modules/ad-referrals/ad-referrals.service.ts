import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { adCreatives, Database } from '../../db';
import type { NormalizedReferral } from '../conversations';
import { allowedAdThumbnailUrl } from './ad-thumbnail-download';

/** Lo que se recuerda de un anuncio (v20, ADR-55). Solo lo que el mensaje trae: el id del anuncio, su titular, su texto, su dirección y la red. */
export interface AdInfo {
  readonly sourceId: string;
  readonly headline: string | null;
  readonly body: string | null;
  readonly sourceUrl: string | null;
  readonly platform: 'facebook' | 'instagram' | null;
}

/** La miniatura de un anuncio: ya descargada (WhatsApp por QR, que la trae inline) o solo una dirección por bajar (Zernio y Meta oficial, «Escalamiento»; ver `AdThumbnailsJob`). */
export type AdThumbnail = { readonly bytes: Buffer; readonly mime: string } | { readonly url: string };

const cut = (v: string | null, n: number): string | null => {
  const s = (v ?? '').replace(/\p{Cc}/gu, ' ').trim();
  return s === '' ? null : s.slice(0, n);
};
/** Solo direcciones https sin usuario ni contraseña (la interfaz las abre en una pestaña nueva). */
const httpsUrl = (v: string | null): string | null => {
  const s = (v ?? '').trim();
  if (s === '' || s.length > 1000) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password ? s : null;
  } catch {
    return null;
  }
};

/** El anuncio de un clic, o null si el clic no trae id de anuncio. */
export function adInfoOf(r: NormalizedReferral | null | undefined): AdInfo | null {
  const sourceId = cut(r?.sourceId ?? null, 100);
  if (!r || !sourceId) return null;
  return { sourceId, headline: cut(r.headline, 300), body: cut(r.body, 500), sourceUrl: httpsUrl(r.sourceUrl), platform: r.platform ?? null };
}

/**
 * El anuncio (titular, texto, dirección, red) y la dirección pendiente de su miniatura (v20, ADR-55; «Escalamiento», enmienda). SOLO `Database`: a propósito nunca importa
 * `AttachmentsModule` ni nada de él, para que `ConversationsService` pueda usarlo sin cerrar el ciclo `attachments → channels → conversations → ads`. Subir bytes de verdad
 * (WhatsApp por QR) lo hace `AdCreativesService` (módulo `ads`, que sí depende de `attachments`), con el mismo `upload` como parámetro.
 */
@Injectable()
export class AdReferralsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /**
   * Registra el anuncio y, según lo que traiga: bytes ya listos (sube con `upload`, si se da, y solo si aún no había miniatura), una dirección (queda pendiente para
   * `AdThumbnailsJob`, solo si es de un dominio de confianza y aún no había miniatura) o nada. Devuelve la clave de un archivo que subió DE MÁS (otro aviso a la vez ganó
   * primero) para que quien tenga `AttachmentsService` la borre; null si no sobró ninguna.
   */
  async remember(ad: AdInfo, thumbnail: AdThumbnail | null, organizationId: string, upload?: (bytes: Buffer, mime: string) => Promise<string | null>): Promise<{ supersededKey: string | null }> {
    const [existing] = await this.db.withTenant((tx) => tx.select({ key: adCreatives.thumbnailKey }).from(adCreatives).where(eq(adCreatives.sourceId, ad.sourceId)).limit(1));
    const hasBytes = thumbnail && 'bytes' in thumbnail;
    const pendingUrl = thumbnail && 'url' in thumbnail && !existing?.key ? allowedAdThumbnailUrl(thumbnail.url)?.toString() ?? null : null;
    const key = hasBytes && !existing?.key && upload ? await upload(thumbnail.bytes, thumbnail.mime) : null;
    const now = new Date();
    await this.db.withTenant((tx) =>
      tx
        .insert(adCreatives)
        .values({
          sourceId: ad.sourceId,
          headline: ad.headline,
          body: ad.body,
          sourceUrl: ad.sourceUrl,
          platform: ad.platform,
          thumbnailKey: key,
          thumbnailMime: key && hasBytes ? thumbnail.mime : null,
          thumbnailPendingUrl: pendingUrl,
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [adCreatives.organizationId, adCreatives.sourceId],
          // Lo ya guardado no se pisa con vacíos; la miniatura (o su dirección pendiente) solo se pone si aún no había
          set: {
            lastSeenAt: now,
            headline: ad.headline ? ad.headline : undefined,
            body: ad.body ? ad.body : undefined,
            sourceUrl: ad.sourceUrl ? ad.sourceUrl : undefined,
            platform: ad.platform ? ad.platform : undefined,
            // La dirección más reciente es la que más chance tiene de no haber vencido: se renueva en cada aviso mientras no haya miniatura
            ...(pendingUrl ? { thumbnailPendingUrl: pendingUrl, thumbnailAttempts: 0, nextThumbnailAttemptAt: null } : {}),
          },
        }),
    );
    if (!key) return { supersededKey: null };
    // Dos avisos a la vez pudieron subir cada uno su copia: si la fila quedó con otra clave, la nuestra sobra
    const [row] = await this.db.withTenant((tx) => tx.select({ key: adCreatives.thumbnailKey }).from(adCreatives).where(and(eq(adCreatives.sourceId, ad.sourceId))).limit(1));
    if (row && row.key !== key) {
      if (row.key === null) {
        await this.db.withTenant((tx) => tx.update(adCreatives).set({ thumbnailKey: key, thumbnailMime: hasBytes ? thumbnail.mime : null }).where(eq(adCreatives.sourceId, ad.sourceId)));
        return { supersededKey: null };
      }
      return { supersededKey: key };
    }
    return { supersededKey: null };
  }
}
