import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import { Database, mediaAssets } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { StorageError, StorageGateway, THUMBNAILER, ThumbnailError, thumbnailKindOf, type Thumbnailer } from '../attachments';

/** Archivos que se toman por pasada y empresa: cada uno lanza una herramienta externa, así que el lote es chico. */
export const THUMB_BATCH = 3;
/** Mientras se genera, el archivo queda «reservado» este tiempo (si el proceso se cae a la mitad, otro lo retoma después). */
export const THUMB_LEASE_MS = 5 * 60_000;
export const THUMB_MAX_ATTEMPTS = 3;
/** Espera antes de reintentar un fallo del archivo (crece con cada intento) y antes de volver a mirar cuando falta la herramienta o el almacenamiento. */
const RETRY_MS = [0, 60_000, 10 * 60_000, 60 * 60_000];
const UNAVAILABLE_RETRY_MS = 10 * 60_000;

/** Clave de la miniatura: junto al original, bajo `org/<empresa>/library/` (el borrado de la empresa y «Descargar todo» ya cuelgan de ese prefijo). */
export const thumbnailKeyOf = (storageKey: string): string => `${storageKey}-thumb.jpg`;

/**
 * Miniaturas de la Biblioteca (ADR-75, enmienda): una tarea toma los videos y PDF con la miniatura «pendiente», genera un JPEG de 512 px y lo guarda como archivo derivado. NUNCA bloquea la subida ni el
 * envío: el archivo ya está guardado y usable; si la miniatura falla se queda el rótulo de siempre. Sin herramienta instalada (`THUMBNAILER=none`) no hace nada y los archivos quedan «pendientes» hasta que
 * la haya. Corre bajo el contexto de cada empresa; el trabajo pesado (leer, generar, guardar) va FUERA de la transacción, con la fila reservada por un plazo. Nunca registra nombres ni contenido.
 */
@Injectable()
export class LibraryThumbnailsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(StorageGateway) private readonly storage: StorageGateway,
    @Inject(THUMBNAILER) private readonly thumbnailer: Thumbnailer,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async runDue(now: Date): Promise<number> {
    if (this.thumbnailer.name === 'none') return 0;
    const claimed = await this.db.withTenant(async (tx) => {
      const rows = await tx
        .select({ id: mediaAssets.id, storageKey: mediaAssets.storageKey, kind: mediaAssets.kind, mimeType: mediaAssets.mimeType, attempts: mediaAssets.thumbnailAttempts })
        .from(mediaAssets)
        .where(and(eq(mediaAssets.thumbnailState, 'pending'), or(isNull(mediaAssets.thumbnailNextAt), lte(mediaAssets.thumbnailNextAt, now))))
        .orderBy(asc(mediaAssets.createdAt), asc(mediaAssets.id))
        .limit(THUMB_BATCH)
        .for('update', { skipLocked: true });
      for (const r of rows) await tx.update(mediaAssets).set({ thumbnailNextAt: new Date(now.getTime() + THUMB_LEASE_MS) }).where(eq(mediaAssets.id, r.id));
      return rows;
    });
    for (const r of claimed) await this.one(r, now);
    return claimed.length;
  }

  private async one(r: { id: string; storageKey: string; kind: string; mimeType: string; attempts: number }, now: Date): Promise<void> {
    const kind = thumbnailKindOf(r.kind, r.mimeType);
    if (!kind) return void (await this.settle(r.id, { state: 'failed' }));
    try {
      const original = await this.storage.get(r.storageKey);
      const jpeg = await this.thumbnailer.make(kind, original);
      const key = thumbnailKeyOf(r.storageKey);
      await this.storage.put(key, jpeg, 'image/jpeg');
      await this.settle(r.id, { state: 'ready', key });
    } catch (e) {
      const unavailable = (e instanceof ThumbnailError && e.code === 'unavailable') || (e instanceof StorageError && e.code !== 'not_found');
      if (unavailable) {
        // Falta la herramienta o el almacenamiento no contesta: no es culpa del archivo, no gasta intentos
        return void (await this.settle(r.id, { state: 'pending', nextAt: new Date(now.getTime() + UNAVAILABLE_RETRY_MS) }));
      }
      const attempts = r.attempts + 1;
      const terminal = attempts >= THUMB_MAX_ATTEMPTS || (e instanceof StorageError && e.code === 'not_found');
      this.log.warn({ asset_id: r.id, attempts, terminal }, 'no se pudo generar la miniatura de un archivo de la biblioteca');
      await this.settle(r.id, terminal ? { state: 'failed', attempts } : { state: 'pending', attempts, nextAt: new Date(now.getTime() + (RETRY_MS[attempts] ?? RETRY_MS[RETRY_MS.length - 1]!)) });
    }
  }

  private async settle(id: string, to: { state: 'ready'; key: string } | { state: 'failed'; attempts?: number } | { state: 'pending'; attempts?: number; nextAt: Date }): Promise<void> {
    await this.db.withTenant((tx) =>
      tx
        .update(mediaAssets)
        .set({
          thumbnailState: to.state,
          thumbnailKey: to.state === 'ready' ? to.key : null,
          thumbnailNextAt: to.state === 'pending' ? to.nextAt : null,
          ...('attempts' in to && to.attempts !== undefined ? { thumbnailAttempts: to.attempts } : {}),
        })
        .where(and(eq(mediaAssets.id, id), eq(mediaAssets.thumbnailState, 'pending'))),
    );
  }
}
