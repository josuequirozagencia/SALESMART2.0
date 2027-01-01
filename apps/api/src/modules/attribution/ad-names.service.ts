import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { writeAudit } from '../audit';
import { adCreatives, contacts, Database } from '../../db';
import { allowedAdThumbnailUrl } from '../ad-referrals';
import { CAPI_PROVIDER, CapiSendError, type CapiProvider } from './capi.ports';
import { MetaSettingsService } from './meta-settings.service';

export const AD_NAMES_BATCH = 50;
/** Anuncios sin miniatura por los que se le pregunta a Meta en cada pasada. */
export const AD_IMAGES_BATCH = 50;
const HOUR = 60 * 60_000;
/** Ids nuevos que se anotan por pasada desde el historial de clics. */
export const AD_CANDIDATES_BATCH = 200;
/** Un id de Meta escrito en un parámetro de la dirección (nunca un nombre ni un número corto). */
const META_ID = '^[0-9]{14,25}$';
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

  /**
   * Anuncios que llegaron sin `utm_ad_id` (ADR-107, enmienda 1): muchas plantillas mandan el id del anuncio en `utm_content` o `utm_term`, y no hay forma de saber cuál es el anuncio y cuál el conjunto sin
   * preguntarle a Meta. Se anotan los dos; `run` deja `ok` solo al que es un anuncio. Sale del historial, así que vale también para los clics guardados antes.
   */
  async candidates(): Promise<number> {
    if (this.provider.kind === 'none') return 0;
    return this.db.withTenant(async (tx) => {
      const found = await tx.execute<{ id: string }>(sql`
        SELECT DISTINCT v.id FROM contact_touch_events t CROSS JOIN LATERAL (VALUES (t.ad), (t.adset)) AS v(id)
        WHERE t.ad_id IS NULL AND v.id ~ ${META_ID} AND NOT EXISTS (SELECT 1 FROM ad_creatives c WHERE c.source_id = v.id)
        LIMIT ${AD_CANDIDATES_BATCH}`);
      if (found.rows.length === 0) return 0;
      await tx.insert(adCreatives).values(found.rows.map((r) => ({ sourceId: r.id }))).onConflictDoNothing();
      return found.rows.length;
    });
  }

  /** Con el anuncio ya confirmado por Meta, lo escribe en el primer y último toque de los contactos que solo tenían los ids sueltos: de ahí lo leen «Origen del lead» y los reportes. Nunca cambia un anuncio ya conocido. */
  async assign(): Promise<number> {
    return this.db.withTenant(async (tx) => {
      let n = 0;
      for (const [adId, ad, adset, field] of [
        [contacts.firstTouchAdId, contacts.firstTouchAd, contacts.firstTouchAdset, 'firstTouchAdId'],
        [contacts.lastTouchAdId, contacts.lastTouchAd, contacts.lastTouchAdset, 'lastTouchAdId'],
      ] as const) {
        const rows = await tx
          .select({ id: contacts.id, source: adCreatives.sourceId })
          .from(contacts)
          .innerJoin(adCreatives, and(eq(adCreatives.organizationId, contacts.organizationId), eq(adCreatives.namesStatus, 'ok'), or(eq(adCreatives.sourceId, ad), eq(adCreatives.sourceId, adset))))
          .where(and(isNull(adId), isNull(contacts.deletedAt)))
          .limit(AD_CANDIDATES_BATCH);
        for (const r of rows) {
          const done = await tx.update(contacts).set({ [field]: r.source }).where(and(eq(contacts.id, r.id), isNull(adId))).returning({ id: contacts.id });
          if (done.length === 0) continue;
          n += 1;
          await writeAudit(tx, { entityType: 'contact', entityId: r.id, field: 'attribution', oldValue: null, newValue: { ad_id: r.source, first: field === 'firstTouchAdId' }, source: 'meta' });
        }
      }
      return n;
    });
  }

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
