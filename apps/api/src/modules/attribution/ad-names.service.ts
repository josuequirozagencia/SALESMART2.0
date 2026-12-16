import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import { adCreatives, Database } from '../../db';
import { allowedAdThumbnailUrl } from '../ad-referrals';
import { CAPI_PROVIDER, CapiSendError, type CapiProvider } from './capi.ports';
import { MetaSettingsService } from './meta-settings.service';

export const AD_NAMES_BATCH = 50;
/** Anuncios sin miniatura por los que se le pregunta a Meta en cada pasada. */
export const AD_IMAGES_BATCH = 50;
const HOUR = 60 * 60_000;
/** Cuánto esperar antes de volver a pedir la imagen de un anuncio: Meta no la dio (24 h), el token no puede leer anuncios (6 h) o Meta no respondió (1 h). */
const IMAGE_RECHECK_MS = { none: 24 * HOUR, no_access: 6 * HOUR, error: HOUR } as const;
/** Cuánto esperar antes de volver a preguntar por un anuncio, según el resultado de la última vez. */
const RECHECK_MS = { ok: 7 * 24 * HOUR, not_found: 24 * HOUR, no_access: 6 * HOUR, error: HOUR } as const;

/**
 * Nombres reales de los anuncios (anuncio, conjunto y campaña; v20, ADR-55 enmienda): el aviso de WhatsApp solo trae el id del anuncio, así que se le pregunta a la Marketing API de Meta
 * (solo lectura) con el MISMO token que la empresa ya conectó para la API de Conversiones. Sin conexión no hace nada. Corre bajo el contexto de una empresa. Si Meta dice que el token no puede
 * leer anuncios, los anuncios quedan marcados `no_access` (la pantalla avisa que hace falta el permiso) y se reintenta pasadas unas horas. Nunca bloquea ni toca los eventos de conversión.
 */
@Injectable()
export class AdNamesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CAPI_PROVIDER) private readonly provider: CapiProvider,
    @Inject(MetaSettingsService) private readonly settings: MetaSettingsService,
  ) {}

  async run(now = new Date()): Promise<number> {
    if (this.provider.kind === 'none') return 0;
    const prep = await this.db.withTenant(async (tx) => {
      const creds = await this.settings.credentials(tx);
      if (!creds && this.provider.requiresCredentials) return null;
      const before = (ms: number): Date => new Date(now.getTime() - ms);
      const due = await tx
        .select({ id: adCreatives.id, sourceId: adCreatives.sourceId })
        .from(adCreatives)
        .where(
          or(
            isNull(adCreatives.namesCheckedAt),
            and(eq(adCreatives.namesStatus, 'ok'), lt(adCreatives.namesCheckedAt, before(RECHECK_MS.ok))),
            and(eq(adCreatives.namesStatus, 'not_found'), lt(adCreatives.namesCheckedAt, before(RECHECK_MS.not_found))),
            and(eq(adCreatives.namesStatus, 'no_access'), lt(adCreatives.namesCheckedAt, before(RECHECK_MS.no_access))),
            and(eq(adCreatives.namesStatus, 'error'), lt(adCreatives.namesCheckedAt, before(RECHECK_MS.error))),
          ),
        )
        .orderBy(asc(adCreatives.namesCheckedAt), asc(adCreatives.id))
        .limit(AD_NAMES_BATCH);
      return { creds: creds ?? { datasetId: 'fake', accessToken: 'fake' }, due };
    });
    if (!prep || prep.due.length === 0) return 0;

    // La llamada a Meta va FUERA de la transacción: no se retiene una conexión de la base mientras se espera a la red
    let found: Awaited<ReturnType<CapiProvider['lookupAds']>> | null = null;
    let failure: 'no_access' | 'error' | null = null;
    try {
      found = await this.provider.lookupAds(
        prep.due.map((d) => d.sourceId),
        prep.creds,
      );
    } catch (e) {
      failure = e instanceof CapiSendError && e.credentials ? 'no_access' : 'error';
    }
    await this.db.withTenant(async (tx) => {
      if (failure || !found) {
        await tx
          .update(adCreatives)
          .set({ namesStatus: failure ?? 'error', namesCheckedAt: now })
          .where(inArray(adCreatives.id, prep.due.map((d) => d.id)));
        return;
      }
      for (const d of prep.due) {
        const n = found[d.sourceId] ?? null;
        await tx
          .update(adCreatives)
          .set(
            n
              ? { adName: n.adName, adsetId: n.adsetId, adsetName: n.adsetName, campaignId: n.campaignId, campaignName: n.campaignName, namesStatus: 'ok', namesCheckedAt: now }
              : { namesStatus: 'not_found', namesCheckedAt: now },
          )
          .where(eq(adCreatives.id, d.id));
      }
    });
    return prep.due.length;
  }

  /**
   * Miniaturas que faltan («Escalamiento», enmienda a ADR-55): el aviso de WhatsApp no siempre trae la imagen del anuncio, y los anuncios que llegaron antes de guardarse la dirección
   * nunca la tuvieron. Con el MISMO token de la API de Conversiones se le pide a Meta la imagen del creativo (o la portada o un fotograma si es video) de hasta 50 anuncios sin miniatura
   * ni dirección pendiente, los más recientes primero. Lo que Meta da queda como dirección pendiente para que `AdThumbnailsJob` la descargue (solo dominios de Meta); lo que no da se
   * vuelve a pedir pasado un día. Usa `next_thumbnail_attempt_at`, que sin dirección pendiente nadie más lee. Sin conexión no hace nada.
   */
  async images(now = new Date()): Promise<number> {
    if (this.provider.kind === 'none') return 0;
    const prep = await this.db.withTenant(async (tx) => {
      const creds = await this.settings.credentials(tx);
      if (!creds && this.provider.requiresCredentials) return null;
      const due = await tx
        .select({ id: adCreatives.id, sourceId: adCreatives.sourceId })
        .from(adCreatives)
        .where(and(isNull(adCreatives.thumbnailKey), isNull(adCreatives.thumbnailPendingUrl), or(isNull(adCreatives.nextThumbnailAttemptAt), lte(adCreatives.nextThumbnailAttemptAt, now))))
        .orderBy(desc(adCreatives.lastSeenAt), asc(adCreatives.id))
        .limit(AD_IMAGES_BATCH);
      return { creds: creds ?? { datasetId: 'fake', accessToken: 'fake' }, due };
    });
    if (!prep || prep.due.length === 0) return 0;

    // La llamada a Meta va FUERA de la transacción, como la de los nombres
    let found: Record<string, string | null> | null = null;
    let failure: 'no_access' | 'error' | null = null;
    try {
      found = await this.provider.lookupAdImages(
        prep.due.map((d) => d.sourceId),
        prep.creds,
      );
    } catch (e) {
      failure = e instanceof CapiSendError && e.credentials ? 'no_access' : 'error';
    }
    const later = (ms: number): Date => new Date(now.getTime() + ms);
    await this.db.withTenant(async (tx) => {
      if (failure || !found) {
        await tx
          .update(adCreatives)
          .set({ nextThumbnailAttemptAt: later(IMAGE_RECHECK_MS[failure ?? 'error']) })
          .where(inArray(adCreatives.id, prep.due.map((d) => d.id)));
        return;
      }
      for (const d of prep.due) {
        const raw = found[d.sourceId] ?? null;
        const url = raw ? (allowedAdThumbnailUrl(raw)?.toString() ?? null) : null;
        await tx
          .update(adCreatives)
          .set(url ? { thumbnailPendingUrl: url, thumbnailAttempts: 0, nextThumbnailAttemptAt: null } : { nextThumbnailAttemptAt: later(IMAGE_RECHECK_MS.none) })
          // Si mientras tanto llegó una miniatura o una dirección por el aviso, esa gana
          .where(and(eq(adCreatives.id, d.id), isNull(adCreatives.thumbnailKey), isNull(adCreatives.thumbnailPendingUrl)));
      }
    });
    return prep.due.length;
  }
}
