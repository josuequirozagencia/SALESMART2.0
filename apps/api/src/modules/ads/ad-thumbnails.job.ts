import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { adCreatives, Database } from '../../db';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { downloadAdThumbnail } from '../ad-referrals';
import { AttachmentsService, sniff } from '../attachments';
import { AttributionEndpointsService } from '../organizations';
import { TenantContext } from '../../tenant';

/** Anuncios atendidos por pasada y empresa: la miniatura es un adorno, no debe acaparar la vuelta. */
export const AD_THUMBNAILS_BATCH = 5;
/** 5 MB: igual de generoso que una foto de perfil o un adjunto de imagen. */
export const AD_THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024;
/** Tras este número de intentos se deja de insistir: la dirección probablemente venció o nunca sirvió. */
export const AD_THUMBNAIL_MAX_ATTEMPTS = 5;
/** Tras rendirse con una dirección, cuánto esperar antes de pedirle a Meta una nueva (`AdNamesService.images`). */
export const AD_THUMBNAIL_GIVE_UP_MS = 24 * 60 * 60_000;

const MIME_OF_SIGNATURE: Readonly<Record<string, string>> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** Minutos antes del siguiente intento, según cuántos ya fallaron: 2, 4, 8, 16 (el quinto fallo agota los intentos y no hay un sexto). */
function backoffMinutes(attempts: number): number {
  return 2 ** Math.min(attempts, 4);
}

/**
 * Descarga la miniatura de un anuncio cuando el canal (Zernio o WhatsApp oficial; «Escalamiento», enmienda a ADR-55) solo trajo una dirección y no los bytes. Cada minuto, por empresa,
 * toma hasta 5 anuncios con una dirección pendiente cuya hora de reintento ya llegó, la descarga (solo dominios de Meta, sin autenticación: es un activo publicitario público) y la guarda
 * en el almacenamiento UNA sola vez. Una dirección que no es de confianza, que ya no existe o que agota sus intentos deja de reintentarse: el anuncio queda sin miniatura, nunca con una
 * inventada. Corre bajo el contexto de cada empresa; nunca registra la dirección ni el contenido de la imagen.
 */
@Injectable()
export class AdThumbnailsJob implements ScheduledJob {
  readonly name = 'ad-thumbnails';
  readonly intervalMs = 60_000;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(AttributionEndpointsService) private readonly orgs: AttributionEndpointsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async run(now: Date): Promise<number> {
    let total = 0;
    for (const organizationId of await this.orgs.activeClientOrgIds()) {
      total += await TenantContext.run({ organizationId }, () => this.org(organizationId, now));
    }
    return total;
  }

  private async org(organizationId: string, now: Date): Promise<number> {
    const rows = await this.db.withTenant((tx) =>
      tx
        .select({ id: adCreatives.id, url: adCreatives.thumbnailPendingUrl, attempts: adCreatives.thumbnailAttempts })
        .from(adCreatives)
        .where(and(isNull(adCreatives.thumbnailKey), sql`${adCreatives.thumbnailPendingUrl} IS NOT NULL`, or(isNull(adCreatives.nextThumbnailAttemptAt), lte(adCreatives.nextThumbnailAttemptAt, now))))
        .limit(AD_THUMBNAILS_BATCH),
    );
    let n = 0;
    for (const row of rows) {
      await this.attempt(organizationId, row.id, row.url!, row.attempts, now);
      n += 1;
    }
    return n;
  }

  private async attempt(organizationId: string, id: string, url: string, attemptsSoFar: number, now: Date): Promise<void> {
    const result = await downloadAdThumbnail(url, AD_THUMBNAIL_MAX_BYTES);
    const signature = result.ok ? sniff(result.value.bytes) : null;
    if (result.ok && signature && MIME_OF_SIGNATURE[signature]) {
      const mime = MIME_OF_SIGNATURE[signature];
      const key = await this.files.putAsset(organizationId, 'ads', result.value.bytes, mime);
      if (!key) return; // almacenamiento caído: se reintenta en la siguiente vuelta, sin contar como intento fallido
      const updated = await this.db.withTenant((tx) => tx.update(adCreatives).set({ thumbnailKey: key, thumbnailMime: mime, thumbnailPendingUrl: null, thumbnailAttempts: 0, nextThumbnailAttemptAt: null }).where(and(eq(adCreatives.id, id), isNull(adCreatives.thumbnailKey))).returning({ id: adCreatives.id }));
      if (updated.length === 0) await this.files.remove(key).catch(() => undefined); // otra pasada ya lo resolvió primero
      return;
    }
    // Sin imagen reconocible, dirección no confiable, o Meta ya no la tiene: no se inventa una miniatura
    const attempts = attemptsSoFar + 1;
    // No vale la pena reintentar: la dirección no es de confianza, el archivo no existe, lo descargado no es una imagen reconocible, o ya se agotaron los intentos
    const permanent = result.ok || result.reason === 'untrusted' || result.reason === 'not_found';
    if (permanent || attempts >= AD_THUMBNAIL_MAX_ATTEMPTS) {
      // La hora del siguiente intento queda un día adelante: así la búsqueda en Meta (`AdNamesService.images`) no pide otra dirección enseguida
      await this.db.withTenant((tx) => tx.update(adCreatives).set({ thumbnailPendingUrl: null, thumbnailAttempts: attempts, nextThumbnailAttemptAt: new Date(now.getTime() + AD_THUMBNAIL_GIVE_UP_MS) }).where(eq(adCreatives.id, id)));
      this.log.info({ organization_id: organizationId, ad_creative_id: id, attempts }, 'miniatura de anuncio: se dejó de intentar');
      return;
    }
    const next = new Date(now.getTime() + backoffMinutes(attempts) * 60_000);
    await this.db.withTenant((tx) => tx.update(adCreatives).set({ thumbnailAttempts: attempts, nextThumbnailAttemptAt: next }).where(eq(adCreatives.id, id)));
  }
}
