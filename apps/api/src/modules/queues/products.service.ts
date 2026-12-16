import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { Database, mediaAssets, productAssets, queueProducts, queues, type TenantTx } from '../../db';
import { ConflictError, NotFoundError } from '../../errors';
import { TenantContext } from '../../tenant';
import { APP_CONFIG } from '../../tokens';
import { writeAudit } from '../audit';
import { OrgDirectoryService } from '../organizations';
import { MAX_PHOTOS_PER_PRODUCT, MAX_PRODUCTS_PER_QUEUE, type CreateProductDto, type SetProductPhotosDto, type UpdateProductDto } from './products.dto';

export interface ProductPhotoView {
  /** El archivo de la biblioteca; su miniatura se pide con `GET /v1/library/assets/:id/url`. */
  asset_id: string;
  position: number;
  name: string;
  /** ¿Se podría enviar? (sin contar `usable_by_ai`). */
  available: boolean;
  /** `archived`: se archivó en la biblioteca. `unscanned`: la empresa exige antivirus y no se revisó. */
  problem: 'archived' | 'unscanned' | null;
  /** El administrador autorizó que el agente de IA la envíe. */
  usable_by_ai: boolean;
}

export interface ProductView {
  id: string;
  queue_id: string;
  name: string;
  kind: 'product' | 'service';
  /** Precio sugerido, texto con 2 decimales en la moneda de la empresa (exacto, no flotante). */
  price: string;
  active: boolean;
  /** El precio se puede negociar al vender (con el permiso `sales.negotiate_price`). */
  negotiable: boolean;
  description: string | null;
  /** Hasta 5, en orden. */
  photos: ProductPhotoView[];
  created_at: string;
  updated_at: string;
}

export interface ProductList {
  items: ProductView[];
  /** Moneda de la empresa (ISO 4217). */
  currency: string;
  limits: { max_products: number; max_photos: number };
}

type Row = typeof queueProducts.$inferSelect;
const AUDIT = 'queue_product';

const view = (r: Row, photos: ProductPhotoView[]): ProductView => ({
  id: r.id,
  queue_id: r.queueId,
  name: r.name,
  kind: r.kind as ProductView['kind'],
  price: r.price,
  active: r.active,
  negotiable: r.negotiable,
  description: r.description,
  photos,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

/**
 * Catálogo de productos y servicios de una cola (M6.1, ADR-08 #4). Lo administra quien administra las colas; vender con él llega en M6.2. Sin borrado: se desactiva.
 * La empresa sale SIEMPRE del TenantContext y la RLS acota cada consulta; una cola de otra empresa responde 404 uniforme.
 */
@Injectable()
export class ProductsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  async list(queueId: string): Promise<ProductList> {
    const currency = await this.directory.currency();
    const items = await this.db.withTenant(async (tx) => {
      await this.mustQueue(tx, queueId);
      const rows = await tx.select().from(queueProducts).where(eq(queueProducts.queueId, queueId)).orderBy(desc(queueProducts.active), asc(sql`lower(${queueProducts.name})`));
      const photos = await this.photosOf(tx, rows.map((r) => r.id));
      return rows.map((r) => view(r, photos.get(r.id) ?? []));
    });
    return { items, currency, limits: { max_products: MAX_PRODUCTS_PER_QUEUE, max_photos: MAX_PHOTOS_PER_PRODUCT } };
  }

  async create(queueId: string, input: CreateProductDto): Promise<ProductView> {
    return this.db
      .withTenant(async (tx) => {
        await this.mustQueue(tx, queueId, true);
        const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(queueProducts).where(eq(queueProducts.queueId, queueId));
        if ((n?.n ?? 0) >= MAX_PRODUCTS_PER_QUEUE) throw new ConflictError('PRODUCT_LIMIT', `Se alcanzó el máximo de ${MAX_PRODUCTS_PER_QUEUE} productos en este departamento. Desactiva alguno antes de crear otro`);
        const [p] = await tx
          .insert(queueProducts)
          .values({ queueId, name: input.name, kind: input.kind ?? 'product', price: input.price, active: input.active ?? true, negotiable: input.negotiable ?? false, description: input.description ?? null, createdBy: TenantContext.current().userId ?? null })
          .returning();
        await writeAudit(tx, { entityType: AUDIT, entityId: p!.id, newValue: { queue_id: queueId, name: p!.name, kind: p!.kind, price: p!.price, active: p!.active, negotiable: p!.negotiable, description: p!.description }, source: 'manual' });
        return view(p!, []);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  async update(queueId: string, productId: string, input: UpdateProductDto): Promise<ProductView> {
    return this.db
      .withTenant(async (tx) => {
        const cur = await this.mustProduct(tx, queueId, productId);
        const set: Partial<typeof queueProducts.$inferInsert> = {};
        const audits: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
        const change = (field: 'name' | 'kind' | 'price' | 'active' | 'negotiable' | 'description', before: unknown, next: unknown) => {
          if (next === undefined || next === before) return;
          (set as Record<string, unknown>)[field] = next;
          audits.push({ field, oldValue: before, newValue: next });
        };
        change('name', cur.name, input.name);
        change('kind', cur.kind, input.kind);
        change('price', cur.price, input.price);
        change('active', cur.active, input.active);
        change('negotiable', cur.negotiable, input.negotiable);
        change('description', cur.description, input.description);
        const photos = (await this.photosOf(tx, [productId])).get(productId) ?? [];
        if (audits.length === 0) return view(cur, photos);
        const [p] = await tx
          .update(queueProducts)
          .set({ ...set, updatedAt: new Date() })
          .where(eq(queueProducts.id, productId))
          .returning();
        for (const a of audits) await writeAudit(tx, { entityType: AUDIT, entityId: productId, field: a.field, oldValue: a.oldValue, newValue: a.newValue, source: 'manual' });
        return view(p!, photos);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  /**
   * Pone las fotos de un producto (V26, ADR-78): el conjunto completo y ordenado. Una foto NUEVA tiene que ser una imagen vigente de la biblioteca de esta empresa (404 si no existe, igual que si es de
   * otra); una que ya estaba puede quedarse aunque se haya archivado (para reordenar o quitar las demás). Vincular una foto NO la autoriza para la IA: eso se hace en la biblioteca.
   */
  async setPhotos(queueId: string, productId: string, input: SetProductPhotosDto): Promise<ProductView> {
    const ids = input.asset_ids;
    if (ids.length > MAX_PHOTOS_PER_PRODUCT) throw new ConflictError('PRODUCT_PHOTO_LIMIT', `Un producto admite hasta ${MAX_PHOTOS_PER_PRODUCT} fotos`);
    const userId = TenantContext.current().userId ?? null;
    return this.db.withTenant(async (tx) => {
      await this.mustQueue(tx, queueId);
      const cur = await this.mustProduct(tx, queueId, productId);
      const before = (await tx.select({ assetId: productAssets.assetId }).from(productAssets).where(eq(productAssets.productId, productId)).orderBy(asc(productAssets.position))).map((r) => r.assetId);
      const added = ids.filter((id) => !before.includes(id));
      if (added.length > 0) {
        const found = await tx.select({ kind: mediaAssets.kind, state: mediaAssets.state }).from(mediaAssets).where(inArray(mediaAssets.id, added));
        if (found.length !== added.length) throw new NotFoundError();
        if (found.some((a) => a.kind !== 'image')) throw new ConflictError('PRODUCT_PHOTO_NOT_IMAGE', 'Las fotos de un producto tienen que ser imágenes');
        if (found.some((a) => a.state !== 'ready')) throw new ConflictError('PRODUCT_PHOTO_UNAVAILABLE', 'Ese archivo está archivado en la biblioteca');
      }
      let row = cur;
      if (before.join() !== ids.join()) {
        await tx.delete(productAssets).where(eq(productAssets.productId, productId));
        if (ids.length > 0) await tx.insert(productAssets).values(ids.map((assetId, i) => ({ productId, assetId, position: i + 1, createdBy: userId })));
        [row] = (await tx.update(queueProducts).set({ updatedAt: new Date() }).where(eq(queueProducts.id, productId)).returning()) as [Row];
        await writeAudit(tx, { entityType: AUDIT, entityId: productId, field: 'photos', oldValue: before, newValue: ids, source: 'manual' });
      }
      return view(row, (await this.photosOf(tx, [productId])).get(productId) ?? []);
    });
  }

  /** Las fotos de varios productos, en orden, con su estado en la biblioteca. */
  private async photosOf(tx: TenantTx, productIds: readonly string[]): Promise<Map<string, ProductPhotoView[]>> {
    const out = new Map<string, ProductPhotoView[]>();
    if (productIds.length === 0) return out;
    const rows = await tx
      .select({ productId: productAssets.productId, assetId: productAssets.assetId, position: productAssets.position, name: mediaAssets.name, state: mediaAssets.state, scan: mediaAssets.scanStatus, ai: mediaAssets.usableByAi })
      .from(productAssets)
      .innerJoin(mediaAssets, and(eq(mediaAssets.organizationId, productAssets.organizationId), eq(mediaAssets.id, productAssets.assetId)))
      .where(inArray(productAssets.productId, [...productIds]))
      .orderBy(asc(productAssets.position));
    for (const r of rows) {
      const problem = r.state !== 'ready' ? ('archived' as const) : this.cfg.attachments.requireVirusScan && r.scan === 'skipped' ? ('unscanned' as const) : null;
      const list = out.get(r.productId) ?? [];
      list.push({ asset_id: r.assetId, position: r.position, name: r.name, available: problem === null, problem, usable_by_ai: r.ai });
      out.set(r.productId, list);
    }
    return out;
  }

  /** El producto de ESTA cola, bloqueado hasta el final de la transacción; 404 si no es de ella (o de otra empresa). */
  private async mustProduct(tx: TenantTx, queueId: string, productId: string): Promise<Row> {
    const [row] = await tx
      .select()
      .from(queueProducts)
      .where(and(eq(queueProducts.id, productId), eq(queueProducts.queueId, queueId)))
      .for('update')
      .limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  /** La cola debe existir y estar vigente en esta empresa (la RLS ya excluye las de otra); `lock` evita que dos altas simultáneas se pasen del tope. */
  private async mustQueue(tx: TenantTx, queueId: string, lock = false): Promise<void> {
    const q = tx.select({ id: queues.id }).from(queues).where(and(eq(queues.id, queueId), isNull(queues.deletedAt))).limit(1);
    const [row] = await (lock ? q.for('update') : q);
    if (!row) throw new NotFoundError();
  }

  private nameTaken(e: unknown): ConflictError | undefined {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    return cause?.code === '23505' && cause.constraint === 'queue_products_queue_name_uq' ? new ConflictError('PRODUCT_EXISTS', 'Ya hay un producto con ese nombre en este departamento') : undefined;
  }
}
