import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { agents, aiToolCalls, channelAccounts, contacts, conversations, Database, messageAttachments, messages, productAssets, queueProducts, queues, type TenantTx } from '../../../db';
import type { AppLogger } from '../../../logger';
import { TenantContext } from '../../../tenant';
import { APP_LOGGER } from '../../../tokens';
import { AttachmentsService } from '../../attachments';
import { writeAudit } from '../../audit';
import { LibraryService } from '../../library';
import { OrgDirectoryService } from '../../organizations';
import { AiLimitsService } from '../../platform';
import { RealtimeService } from '../../realtime';
import { NotFoundError } from '../../../errors';
import { buildCatalog, MAX_PHOTOS_PER_CONVERSATION_DAY, MAX_PHOTOS_PER_TURN, oneLine, photoCaption, PHOTO_REPEAT_MS, photoMessageId, type CatalogItem, type CatalogProduct } from './product-catalog';
import type { ToolResult } from './agent-tools.service';
import { TOOL_SHARE_PHOTOS } from './tool-defs';

/** Una foto ya copiada y revisada, que sale al cerrar el turno. */
interface PendingPhoto {
  readonly productId: string;
  readonly productName: string;
  readonly assetId: string;
  readonly attachmentId: string;
  readonly caption: string;
}

/** Fotos de un producto que el modelo pidió y no saldrán, con el motivo (para la nota del equipo). */
interface Problem {
  readonly productName: string;
  readonly count: number;
  readonly reason: string;
}

/** Lo que un turno del agente puede enviar y lo que ya dejó preparado. */
export interface PhotoTurn {
  readonly conversationId: string;
  readonly contactId: string;
  readonly channelAccountId: string;
  readonly queueId: string;
  readonly agentId: string;
  readonly agentName: string;
  /** La hora del último mensaje del cliente que atiende este turno: de ella salen los identificadores de los mensajes. */
  readonly turnAt: Date;
  readonly catalog: readonly CatalogItem[];
  /** La moneda si el agente incluye precios; null si no. */
  readonly currency: string | null;
  readonly pending: PendingPhoto[];
  readonly problems: Problem[];
  /** El tope de la empresa leído al preparar (se vuelve a comprobar al escribir, bajo candado). */
  dayLimit: number;
}

/** Lo que el simulador «Probar» ofrece y habría enviado: nada se copia ni se escribe. */
export interface PhotoPreview {
  readonly catalog: readonly CatalogItem[];
  readonly currency: string | null;
  readonly chosen: Array<{ readonly productId: string; readonly productName: string; readonly assetId: string; readonly caption: string }>;
}

const photos = (n: number): string => `${n} ${n === 1 ? 'foto' : 'fotos'}`;
const done = (productId: string, count: number, detail: string): ToolResult => ({ tool: TOOL_SHARE_PHOTOS, outcome: 'done', detail, args: { product_id: productId, photos: count }, transfer: false, summary: null });
const rejected = (detail: string, args: Record<string, unknown> = {}): ToolResult => ({ tool: TOOL_SHARE_PHOTOS, outcome: 'rejected', detail, args, transfer: false, summary: null });

/**
 * La herramienta «compartir fotos de productos» del agente (V26 · 26.3, ADR-78). El modelo solo dice un código del catálogo y, si quiere, cuáles fotos: el servidor traduce y **revalida todo**
 * (producto activo del departamento DE ESA conversación, foto vigente, autorizada para la IA y conforme con el antivirus, contacto sin consentimiento revocado, topes y no repetir en 24 h).
 *  - `request` (cuando el modelo llama): copia y revisa cada foto como un adjunto propio SIN mensaje (si no sale, vence solo a las 24 h) y le dice al modelo cuántas saldrán.
 *  - `commit` (al cerrar el turno, en la MISMA transacción que el texto): vuelve a comprobar bajo un candado de la empresa y crea un mensaje por foto, que depende del texto (`after_message_ids`).
 *  - `cancel`: el turno termina sin enviarlas (pase a una persona, intervención, sin texto): queda registrado y en la nota interna.
 * Ni la nota, ni la auditoría, ni los registros llevan URLs, claves del almacenamiento o nombres de archivo.
 */
@Injectable()
export class ProductShareService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LibraryService) private readonly library: LibraryService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(AiLimitsService) private readonly limits: AiLimitsService,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** El turno con su catálogo; null si en esta conversación no hay nada que ofrecer (sin departamento, GoHighLevel, consentimiento revocado o sin productos con fotos disponibles). */
  async open(i: { conversationId: string; contactId: string; agentId: string; agentName: string; sharePrices: boolean; clientText: string; turnAt: Date }): Promise<PhotoTurn | null> {
    const currency = i.sharePrices ? await this.directory.currency() : null; // identidad: ANTES de la transacción de negocio
    return this.db.withTenant(async (tx) => {
      const [c] = await tx
        .select({ queueId: conversations.queueId, channelAccountId: conversations.channelAccountId, provider: channelAccounts.provider, consent: contacts.consent })
        .from(conversations)
        .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
        .innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId)))
        .where(eq(conversations.id, i.conversationId))
        .limit(1);
      if (!c || !c.queueId || c.provider === 'ghl' || c.consent === 'revoked') return null;
      const catalog = buildCatalog(await this.products(tx, c.queueId), i.clientText);
      if (catalog.length === 0) return null;
      return { conversationId: i.conversationId, contactId: i.contactId, channelAccountId: c.channelAccountId, queueId: c.queueId, agentId: i.agentId, agentName: i.agentName, turnAt: i.turnAt, catalog, currency, pending: [], problems: [], dayLimit: 0 };
    });
  }

  /** Cuántos productos activos (de departamentos vigentes) tienen al menos una foto que el agente podría enviar: la pantalla explica con esto por qué no sirve activar la opción. */
  async shareableCount(tx: TenantTx): Promise<number> {
    return (await this.products(tx, null)).filter((p) => p.assetIds.length > 0).length;
  }

  /**
   * El simulador «Probar» (V26 · 26.4): el mismo catálogo que vería el agente en vivo para un cliente de ese departamento. 404 si el departamento no existe (o es de otra empresa). Null si el agente no
   * puede enviar fotos, el contacto de la prueba pidió no recibir mensajes o no hay productos con fotos disponibles. Aquí no hay conversación: no aplican los topes por conversación ni por día.
   */
  async preview(i: { queueId: string; contactId: string | null; enabled: boolean; sharePrices: boolean; clientText: string }): Promise<PhotoPreview | null> {
    const currency = i.sharePrices ? await this.directory.currency() : null; // identidad: ANTES de la transacción de negocio
    return this.db.withTenant(async (tx) => {
      const [q] = await tx.select({ id: queues.id }).from(queues).where(and(eq(queues.id, i.queueId), isNull(queues.deletedAt))).limit(1);
      if (!q) throw new NotFoundError();
      if (!i.enabled) return null;
      if (i.contactId) {
        const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
        if (c?.consent === 'revoked') return null;
      }
      const catalog = buildCatalog(await this.products(tx, i.queueId), i.clientText);
      return catalog.length === 0 ? null : { catalog, currency, chosen: [] };
    });
  }

  /** Lo que el agente HABRÍA enviado en la prueba: la misma elección que en vivo, sin copiar ni escribir nada. */
  simulate(preview: PhotoPreview, args: Record<string, unknown>): ToolResult {
    const picked = this.pick(preview.catalog, args, preview.chosen.map((p) => p.assetId));
    if (!picked.item) return picked.refusal;
    const { item, wanted } = picked;
    const room = MAX_PHOTOS_PER_TURN - preview.chosen.length;
    if (room <= 0) return rejected(`en una respuesta salen como máximo ${MAX_PHOTOS_PER_TURN} fotos`, { product_id: item.productId });
    const taken = wanted.slice(0, room);
    for (const assetId of taken) preview.chosen.push({ productId: item.productId, productName: item.name, assetId, caption: photoCaption(item, preview.currency) });
    const cut = wanted.length - taken.length;
    return { ...done(item.productId, taken.length, `se enviarán ${photos(taken.length)} de «${oneLine(item.name, 80)}» después de tu respuesta${cut > 0 ? ` (${photos(cut)} no sale por el límite)` : ''}`), outcome: 'simulated' };
  }

  /** Traduce lo que pidió el modelo (código y números) a archivos del catálogo, quitando los que ya están en la lista. */
  private pick(catalog: readonly CatalogItem[], args: Record<string, unknown>, listed: readonly string[]): { item: CatalogItem; wanted: string[] } | { item: null; refusal: ToolResult } {
    const code = typeof args['product'] === 'string' ? args['product'].trim().toUpperCase() : '';
    const item = catalog.find((p) => p.code === code);
    if (!item) return { item: null, refusal: rejected('ese producto no está en el catálogo') };
    const asked = args['photo_numbers'];
    let numbers: number[] | null = null;
    if (asked !== undefined) {
      const valid = Array.isArray(asked) && asked.length >= 1 && asked.length <= MAX_PHOTOS_PER_TURN && asked.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= item.assetIds.length);
      if (!valid) return { item: null, refusal: rejected(`los números de foto de ese producto van de 1 a ${item.assetIds.length}, y son como máximo ${MAX_PHOTOS_PER_TURN}`, { product_id: item.productId }) };
      numbers = [...new Set(asked as number[])];
    }
    const wanted = (numbers ? numbers.map((n) => item.assetIds[n - 1]!) : [...item.assetIds]).filter((id) => !listed.includes(id));
    if (wanted.length === 0) return { item: null, refusal: rejected('esas fotos ya están en la lista de este turno', { product_id: item.productId }) };
    return { item, wanted };
  }

  /** El modelo pidió fotos de un producto. Lo aceptado queda preparado en el turno; lo que no se puede, vuelve al modelo con el motivo. */
  async request(turn: PhotoTurn, args: Record<string, unknown>, now: Date): Promise<ToolResult> {
    const picked = this.pick(turn.catalog, args, turn.pending.map((p) => p.assetId));
    if (!picked.item) return picked.refusal;
    const { item, wanted } = picked;
    turn.dayLimit = (await this.limits.resolve()).sharesPerDay; // plataforma: ANTES de la transacción

    const plan = await this.db.withTenant(async (tx) => {
      const why = await this.blocked(tx, turn, item.productId);
      if (why) return { why };
      const current = (await this.products(tx, turn.queueId, item.productId))[0]?.assetIds ?? [];
      const recent = await this.recentlySent(tx, turn.conversationId, wanted, now);
      const usable = wanted.filter((id) => current.includes(id) && !recent.has(id));
      if (usable.length === 0) return { why: wanted.every((id) => recent.has(id)) ? 'esas fotos ya se enviaron en esta conversación en las últimas 24 horas' : 'esas fotos ya no están disponibles' };
      const byConversation = MAX_PHOTOS_PER_CONVERSATION_DAY - (await this.sentToday(tx, now, turn.conversationId)) - turn.pending.length;
      const byDay = turn.dayLimit - (await this.sentToday(tx, now)) - turn.pending.length;
      const byTurn = MAX_PHOTOS_PER_TURN - turn.pending.length;
      if (byTurn <= 0) return { why: `en una respuesta salen como máximo ${MAX_PHOTOS_PER_TURN} fotos` };
      if (byConversation <= 0) return { why: `en esta conversación ya se enviaron las ${MAX_PHOTOS_PER_CONVERSATION_DAY} fotos permitidas en 24 horas` };
      if (byDay <= 0) return { why: 'la empresa llegó a su límite diario de fotos enviadas por los agentes' };
      const rows = await this.library.forLinks(tx, usable.slice(0, Math.min(byTurn, byConversation, byDay)));
      return { rows: usable.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : [])), cut: usable.length - Math.min(usable.length, byTurn, byConversation, byDay) };
    });
    if (!plan.rows) return rejected(plan.why, { product_id: item.productId });

    // Fuera de la transacción (es almacenamiento externo): cada foto se copia y se revisa como cualquier adjunto
    let ready = 0;
    let failed = 0;
    const organizationId = TenantContext.current().organizationId;
    for (const row of plan.rows) {
      let key: string | null = null;
      try {
        const file = await this.files.prepareUpload(await this.library.readObject(row), row.mimeType, row.name);
        const id = uuidv7();
        const stored = await this.files.scanAndStore(organizationId, id, file);
        key = stored.key;
        await this.db.withTenant((tx) =>
          tx.insert(messageAttachments).values({ id, conversationId: turn.conversationId, direction: 'out', kind: file.kind, mimeType: file.mime, filename: file.filename, sizeBytes: file.bytes.length, storageKey: stored.key, checksum: file.checksum, state: 'ready', scanStatus: stored.scanStatus, sourceAssetId: row.id }),
        );
        turn.pending.push({ productId: item.productId, productName: item.name, assetId: row.id, attachmentId: id, caption: photoCaption(item, turn.currency) });
        ready += 1;
      } catch (e) {
        failed += 1;
        if (key) await this.files.remove(key);
        this.log.warn({ err: (e as { code?: string }).code ?? 'desconocido', conversation_id: turn.conversationId, asset_id: row.id }, 'agente de IA: no se pudo preparar una foto');
      }
    }
    if (failed > 0) turn.problems.push({ productName: item.name, count: failed, reason: 'no se pudo preparar el archivo' });
    if (ready === 0) return rejected('no se pudo preparar ninguna foto: no digas que la envías', { product_id: item.productId });
    const extra = [failed > 0 ? `${photos(failed)} no se pudo preparar` : '', plan.cut > 0 ? `${photos(plan.cut)} no sale por el límite` : ''].filter(Boolean).join('; ');
    return done(item.productId, ready, `se enviarán ${photos(ready)} de «${oneLine(item.name, 80)}» después de tu respuesta${extra ? ` (${extra})` : ''}`);
  }

  /**
   * Escribe las fotos preparadas como mensajes del agente, DESPUÉS del texto y dependiendo de él. Se llama dentro de la transacción del turno, con la conversación bloqueada. Devuelve la hora del
   * último mensaje creado (null si no salió ninguno).
   */
  async commit(tx: TenantTx, turn: PhotoTurn, i: { textIds: readonly string[]; after: Date; now: Date }): Promise<Date | null> {
    if (turn.pending.length === 0) {
      await this.report(tx, turn, new Map(), [], i.now);
      return null;
    }
    // Un candado por empresa: dos turnos a la vez no pueden pasarse juntos del tope diario
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(('ai_photo_share:' || app_org()::text), 0))`);
    const [agent] = await tx.select({ on: agents.shareProductsEnabled }).from(agents).where(eq(agents.id, turn.agentId)).limit(1);
    const sent = new Map<string, number>();
    const skipped: Array<{ photo: PendingPhoto; reason: string }> = [];
    let orgCount = await this.sentToday(tx, i.now);
    let convCount = await this.sentToday(tx, i.now, turn.conversationId);
    const recent = await this.recentlySent(tx, turn.conversationId, turn.pending.map((p) => p.assetId), i.now);
    let last: Date | null = null;
    for (const photo of turn.pending) {
      const reason = !agent?.on
        ? 'se apagó el envío de fotos del agente'
        : ((await this.blocked(tx, turn, photo.productId)) ??
          (!(await this.products(tx, turn.queueId, photo.productId))[0]?.assetIds.includes(photo.assetId) ? 'la foto ya no está disponible' : null) ??
          (recent.has(photo.assetId) ? 'ya se envió en las últimas 24 horas' : null) ??
          (convCount >= MAX_PHOTOS_PER_CONVERSATION_DAY ? 'se llegó al límite de la conversación' : null) ??
          (orgCount >= turn.dayLimit ? 'la empresa llegó a su límite diario' : null));
      if (reason) {
        skipped.push({ photo, reason });
        continue;
      }
      const at: Date = new Date((last ?? i.after).getTime() + 1);
      const id = photoMessageId(turn.conversationId, turn.turnAt, photo.productId, photo.assetId);
      await tx
        .insert(messages)
        .values({ id, conversationId: turn.conversationId, channelAccountId: turn.channelAccountId, direction: 'out', senderType: 'ai', kind: 'image', body: photo.caption, status: 'queued', sentAt: at, attempts: 0, nextAttemptAt: i.now, meta: { agent_id: turn.agentId, product_id: photo.productId, after_message_ids: [...i.textIds] } });
      const linked = await tx.update(messageAttachments).set({ messageId: id, updatedAt: i.now }).where(and(eq(messageAttachments.id, photo.attachmentId), isNull(messageAttachments.messageId), eq(messageAttachments.state, 'ready'))).returning({ id: messageAttachments.id });
      // Sin su archivo el mensaje no puede salir: se deshace todo el turno y se repite
      if (linked.length !== 1) throw new Error('la foto preparada ya no está disponible');
      this.realtime.touchHere(turn.conversationId, { message: { id, kind: 'created' } });
      sent.set(photo.productId, (sent.get(photo.productId) ?? 0) + 1);
      recent.add(photo.assetId);
      orgCount += 1;
      convCount += 1;
      last = at;
    }
    await this.report(tx, turn, sent, skipped, i.now);
    if (last) await tx.update(conversations).set({ lastMessageAt: sql`GREATEST(COALESCE(${conversations.lastMessageAt}, ${last}::timestamptz), ${last}::timestamptz)`, updatedAt: i.now }).where(eq(conversations.id, turn.conversationId));
    return last;
  }

  /** El turno termina sin enviar las fotos preparadas. */
  async cancel(tx: TenantTx, turn: PhotoTurn, reason: string, now: Date): Promise<void> {
    await this.report(tx, turn, new Map(), turn.pending.map((photo) => ({ photo, reason })), now);
  }

  // ------------------------------------------------------------------ interno

  /** Lo que se envió y lo que no, por producto: registro de la herramienta, auditoría de origen `ai` y una nota interna. */
  private async report(tx: TenantTx, turn: PhotoTurn, sent: ReadonlyMap<string, number>, skipped: ReadonlyArray<{ photo: PendingPhoto; reason: string }>, now: Date): Promise<void> {
    const notes: string[] = [];
    for (const productId of new Set(turn.pending.map((p) => p.productId))) {
      const name = oneLine(turn.pending.find((p) => p.productId === productId)!.productName, 120);
      const ok = sent.get(productId) ?? 0;
      const not = skipped.filter((s) => s.photo.productId === productId);
      const reasons = [...new Set(not.map((s) => s.reason))].join('; ');
      if (ok > 0) notes.push(`El agente ${turn.agentName} envió ${photos(ok)} de «${name}».`);
      if (not.length > 0) notes.push(`El agente ${turn.agentName} no envió ${photos(not.length)} de «${name}»: ${reasons}.`);
      await tx.insert(aiToolCalls).values({ conversationId: turn.conversationId, agentId: turn.agentId, contactId: turn.contactId, tool: TOOL_SHARE_PHOTOS, args: { product_id: productId, photos: ok }, outcome: ok > 0 ? 'done' : 'rejected', detail: [ok > 0 ? `enviadas: ${ok}` : '', reasons ? `no enviadas: ${not.length} (${reasons})` : ''].filter(Boolean).join(' · ').slice(0, 500), createdAt: now });
      if (ok > 0) await writeAudit(tx, { entityType: 'conversation', entityId: turn.conversationId, field: 'ai_product_photos', newValue: { product_id: productId, photos: ok }, source: 'ai' });
    }
    for (const p of turn.problems) notes.push(`El agente ${turn.agentName} no envió ${photos(p.count)} de «${oneLine(p.productName, 120)}»: ${p.reason}.`);
    for (const body of notes) await tx.insert(messages).values({ conversationId: turn.conversationId, channelAccountId: turn.channelAccountId, direction: 'out', senderType: 'system', kind: 'note', body: body.slice(0, 2000), status: 'internal', sentAt: now });
    if (notes.length > 0) this.realtime.touchHere(turn.conversationId, {});
  }

  /** Por qué ahora no se puede enviar fotos de ese producto en esa conversación (null = sí se puede). */
  private async blocked(tx: TenantTx, turn: PhotoTurn, productId: string): Promise<string | null> {
    const [c] = await tx.select({ queueId: conversations.queueId, status: conversations.status, consent: contacts.consent }).from(conversations).innerJoin(contacts, and(eq(contacts.organizationId, conversations.organizationId), eq(contacts.id, conversations.contactId))).where(eq(conversations.id, turn.conversationId)).limit(1);
    if (!c || c.status === 'closed') return 'la conversación está finalizada';
    if (c.consent === 'revoked') return 'el contacto pidió no recibir mensajes';
    if (c.queueId !== turn.queueId) return 'la conversación cambió de departamento';
    const [p] = await tx.select({ id: queueProducts.id }).from(queueProducts).innerJoin(queues, and(eq(queues.organizationId, queueProducts.organizationId), eq(queues.id, queueProducts.queueId))).where(and(eq(queueProducts.id, productId), eq(queueProducts.queueId, turn.queueId), eq(queueProducts.active, true), isNull(queues.deletedAt))).limit(1);
    return p ? null : 'el producto ya no está activo en este departamento';
  }

  /** Productos activos de un departamento vigente (o de todos) con las fotos que el agente puede enviar hoy, en orden. */
  private async products(tx: TenantTx, queueId: string | null, productId?: string): Promise<CatalogProduct[]> {
    const rows = await tx
      .select({ productId: queueProducts.id, name: queueProducts.name, description: queueProducts.description, price: queueProducts.price, assetId: productAssets.assetId })
      .from(queueProducts)
      .innerJoin(queues, and(eq(queues.organizationId, queueProducts.organizationId), eq(queues.id, queueProducts.queueId)))
      .innerJoin(productAssets, and(eq(productAssets.organizationId, queueProducts.organizationId), eq(productAssets.productId, queueProducts.id)))
      .where(and(eq(queueProducts.active, true), isNull(queues.deletedAt), ...(queueId ? [eq(queueProducts.queueId, queueId)] : []), ...(productId ? [eq(queueProducts.id, productId)] : [])))
      .orderBy(asc(productAssets.position));
    const assets = await this.library.forLinks(tx, rows.map((r) => r.assetId));
    const out = new Map<string, { productId: string; name: string; description: string | null; price: string; assetIds: string[] }>();
    for (const r of rows) {
      const file = assets.get(r.assetId);
      if (!file || this.library.problemForAi(file) !== null) continue;
      const p = out.get(r.productId) ?? { productId: r.productId, name: r.name, description: r.description, price: r.price, assetIds: [] };
      p.assetIds.push(r.assetId);
      out.set(r.productId, p);
    }
    return [...out.values()];
  }

  /** Fotos que el agente envió (o tiene en cola) en las últimas 24 horas: de la empresa, o de una conversación. */
  private async sentToday(tx: TenantTx, now: Date, conversationId?: string): Promise<number> {
    const [r] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(eq(messages.senderType, 'ai'), eq(messages.kind, 'image'), ne(messages.status, 'failed'), gt(messages.sentAt, new Date(now.getTime() - 24 * 3_600_000)), ...(conversationId ? [eq(messages.conversationId, conversationId)] : [])));
    return r?.n ?? 0;
  }

  /** Cuáles de esos archivos ya salieron (por el agente o por una persona) en esta conversación dentro del plazo de no repetir. */
  private async recentlySent(tx: TenantTx, conversationId: string, assetIds: readonly string[], now: Date): Promise<Set<string>> {
    if (assetIds.length === 0) return new Set();
    const rows = await tx
      .select({ assetId: messageAttachments.sourceAssetId })
      .from(messageAttachments)
      .innerJoin(messages, and(eq(messages.organizationId, messageAttachments.organizationId), eq(messages.id, messageAttachments.messageId)))
      .where(and(eq(messageAttachments.conversationId, conversationId), inArray(messageAttachments.sourceAssetId, [...assetIds]), ne(messages.status, 'failed'), gt(messages.sentAt, new Date(now.getTime() - PHOTO_REPEAT_MS))));
    return new Set(rows.flatMap((r) => (r.assetId ? [r.assetId] : [])));
  }
}
