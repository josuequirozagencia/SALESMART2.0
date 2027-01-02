import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, gte, lt, ne, or, sql } from 'drizzle-orm';
import { aiHolds, aiLedger, aiWallets, Database, messages, type TenantTx } from '../../db';
import { ConflictError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { OrgDirectoryService } from '../organizations';
import { AiPricingService } from '../platform';
import { creditsFor } from './credits';

/** Una reserva que nadie cerró en este tiempo se da por perdida (el proceso murió a medias) y deja de apartar créditos. */
export const AI_HOLD_TTL_MS = 15 * 60_000;
export const MAX_GRANT_CREDITS = 1_000_000;
/** Ventana del consumo que ve el cliente y umbral de «saldo bajo»: menos de este % de lo que había tras la última recarga. */
export const CREDITS_WINDOW_DAYS = 30;
export const LOW_BALANCE_PCT = 30;

const DAY_MS = 86_400_000;

/** Cómo va el consumo (sin costo ni margen): cuántos días dura lo disponible al ritmo reciente y si conviene recargar. Función pura. */
export function creditsForecast(input: { available: number; used: number; reference: number; firstAt: Date | null; now: Date }): { days_left: number | null; low: boolean } {
  // Una empresa con pocos días de historia se mide sobre esos días, no sobre 30: si no, se le prometerían muchos más días de los que tiene
  const age = input.firstAt ? Math.ceil((input.now.getTime() - input.firstAt.getTime()) / DAY_MS) : 1;
  const window = Math.min(CREDITS_WINDOW_DAYS, Math.max(age, 1));
  return {
    days_left: input.used > 0 ? Math.floor((input.available * window) / input.used) : null,
    low: input.reference > 0 && input.available * 100 < input.reference * LOW_BALANCE_PCT,
  };
}

export type LedgerKind = 'welcome' | 'grant' | 'purchase' | 'use' | 'test' | 'suggest' | 'follow_up' | 'variants' | 'summary';

/** Lo que ve el CLIENTE de un movimiento: créditos y a qué corresponde. Nunca el costo ni el margen. */
export interface LedgerItemView {
  id: string;
  kind: LedgerKind;
  credits: number;
  balance_after: number;
  ref: string | null;
  created_at: string;
}

/** Lo que ve el SÚPER ADMIN de un movimiento (agrega costo y margen). Solo en la ruta de plataforma. */
export interface LedgerItemPlatformView extends LedgerItemView {
  cost_usd: string | null;
  margin_pct: string | null;
  created_by: string | null;
}

export interface CreditsView<I = LedgerItemView> {
  balance: number;
  /** Apartado por llamadas en curso (reservas activas). */
  held: number;
  /** Lo que se puede gastar ahora: saldo menos lo apartado. */
  available: number;
  items: I[];
  next_cursor: string | null;
}

export interface CreditsUsage {
  balance: number;
  held: number;
  available: number;
  /** Créditos gastados en los últimos 30 días. */
  used_30d: number;
  /** Días que dura lo disponible al ritmo reciente; nulo si no hubo consumo. */
  days_left: number | null;
  /** El saldo que había justo después de la última recarga (bienvenida, regalo o compra). */
  reference: number;
  low: boolean;
  /** Conversaciones en las que la IA contestó en los últimos 30 días. */
  replied_conversations_30d: number;
}

export interface WalletSummary {
  balance: number;
  held: number;
  granted: number;
  used: number;
}

type LedgerRow = typeof aiLedger.$inferSelect;

const clientItem = (r: LedgerRow): LedgerItemView => ({ id: r.id, kind: r.kind as LedgerKind, credits: r.credits, balance_after: r.balanceAfter, ref: r.ref, created_at: r.createdAt.toISOString() });
const platformItem = (r: LedgerRow): LedgerItemPlatformView => ({ ...clientItem(r), cost_usd: r.costUsd, margin_pct: r.marginPct, created_by: r.createdBy });

/**
 * Créditos IA de la empresa (M8.1, ADR-19/53). El saldo vive en `ai_wallets.balance_cache` y se deriva del libro `ai_ledger` (solo inserción): cada movimiento cambia ambos en la MISMA transacción, con la
 * fila del monedero bloqueada, así que bajo concurrencia nunca queda un saldo negativo. Cobrar es «reservar y liquidar»: `reserve` aparta el peor caso ANTES de llamar al modelo (falla si no alcanza) y
 * `settle` cobra lo realmente usado (nunca más de lo apartado) y libera el resto. El monedero se crea la primera vez que se usa, con los créditos de bienvenida si la empresa es un cliente. Todo corre
 * en el TenantContext de la empresa (RLS); el costo y el margen jamás salen en `view`.
 */
@Injectable()
export class AiCreditsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(AiPricingService) private readonly pricing: AiPricingService,
  ) {}

  // ------------------------------------------------------------------ lectura

  /** Saldo y movimientos de la empresa del contexto, del más reciente al más antiguo (cursor). Sin costo ni margen. */
  async view(q: { limit?: number | undefined; cursor?: string | undefined } = {}): Promise<CreditsView> {
    const page = await this.page(q, true);
    return { ...page, items: page.items.map(clientItem) };
  }

  /** Lo mismo con costo y margen: SOLO para la ruta de plataforma del Súper Admin (corre bajo el contexto de la empresa consultada). */
  async viewForPlatform(q: { limit?: number | undefined; cursor?: string | undefined } = {}): Promise<CreditsView<LedgerItemPlatformView>> {
    const page = await this.page(q, false);
    return { ...page, items: page.items.map(platformItem) };
  }

  /** Resumen del monedero de la empresa del contexto (listado de plataforma). No crea el monedero ni regala nada: sin monedero, ceros. */
  async summary(): Promise<WalletSummary> {
    return this.db.withTenant(async (tx) => {
      const [w] = await tx.select().from(aiWallets).limit(1);
      if (!w) return { balance: 0, held: 0, granted: 0, used: 0 };
      const held = await this.held(tx, new Date());
      const [t] = await tx
        .select({ granted: sql<number>`COALESCE(SUM(${aiLedger.credits}) FILTER (WHERE ${aiLedger.credits} > 0), 0)::int`, used: sql<number>`COALESCE(-SUM(${aiLedger.credits}) FILTER (WHERE ${aiLedger.credits} < 0), 0)::int` })
        .from(aiLedger);
      return { balance: w.balanceCache, held, granted: t?.granted ?? 0, used: t?.used ?? 0 };
    });
  }

  /** El consumo reciente de la empresa del contexto, para «Plan y créditos IA». Solo créditos y conteos: nunca el costo ni el margen. */
  async usage(now: Date = new Date()): Promise<CreditsUsage> {
    await this.ensureWelcome();
    const since = new Date(now.getTime() - CREDITS_WINDOW_DAYS * DAY_MS);
    return this.db.withTenant(async (tx) => {
      const [w] = await tx.select().from(aiWallets).limit(1);
      const balance = w?.balanceCache ?? 0;
      const held = w ? await this.held(tx, now) : 0;
      const available = Math.max(balance - held, 0);
      const [t] = await tx
        .select({ used: sql<number>`COALESCE(-SUM(${aiLedger.credits}) FILTER (WHERE ${aiLedger.credits} < 0 AND ${aiLedger.createdAt} >= ${since}), 0)::int`, first: sql<string | null>`MIN(${aiLedger.createdAt})` })
        .from(aiLedger);
      const [top] = await tx.select({ after: aiLedger.balanceAfter }).from(aiLedger).where(gt(aiLedger.credits, 0)).orderBy(desc(aiLedger.createdAt), desc(aiLedger.id)).limit(1);
      const [c] = await tx
        .select({ n: sql<number>`COUNT(DISTINCT ${messages.conversationId})::int` })
        .from(messages)
        .where(and(eq(messages.senderType, 'ai'), gte(messages.sentAt, since), ne(messages.kind, 'note'), ne(messages.status, 'failed')));
      const used = t?.used ?? 0;
      const reference = top?.after ?? 0;
      return { balance, held, available, used_30d: used, reference, replied_conversations_30d: c?.n ?? 0, ...creditsForecast({ available, used, reference, firstAt: t?.first ? new Date(t.first) : null, now }) };
    });
  }

  // ------------------------------------------------------------------ regalo

  /**
   * Regala créditos a la empresa del contexto (lo llama el Súper Admin bajo `TenantContext.run` de esa empresa). Idempotente por llave: repetir la misma llave con lo mismo devuelve el movimiento ya
   * hecho; con otros datos, 409. Queda en el libro y en la auditoría de la empresa.
   */
  async grant(input: { credits: number; note: string; idempotencyKey: string }): Promise<{ item: LedgerItemView; balance: number; replayed: boolean }> {
    if (!Number.isInteger(input.credits) || input.credits < 1 || input.credits > MAX_GRANT_CREDITS) throw new ValidationError([{ path: 'credits', code: 'invalid', message: `Un número entero de 1 a ${MAX_GRANT_CREDITS}` }]);
    const welcome = await this.directory.welcomeCredits();
    const userId = TenantContext.current().userId ?? null;
    return this.db.withTenant(async (tx) => {
      // Primero se bloquea el monedero: los reintentos simultáneos de una misma llave se ponen en fila y los que llegan después ven el movimiento ya confirmado (si se mirara la llave antes, dos a la vez chocarían con el índice único)
      const w = await this.lockWallet(tx, welcome);
      const [prior] = await tx.select().from(aiLedger).where(eq(aiLedger.idempotencyKey, input.idempotencyKey)).limit(1);
      if (prior) {
        if (prior.kind !== 'grant' || prior.credits !== input.credits || prior.ref !== input.note || prior.createdBy !== userId) throw new ConflictError('IDEMPOTENCY_MISMATCH', 'Esa llave ya se usó con otros datos');
        return { item: clientItem(prior), balance: w.balanceCache, replayed: true };
      }
      const balance = w.balanceCache + input.credits;
      const [row] = await tx.insert(aiLedger).values({ kind: 'grant', credits: input.credits, balanceAfter: balance, ref: input.note, idempotencyKey: input.idempotencyKey, createdBy: userId, createdAt: new Date() }).returning();
      await tx.update(aiWallets).set({ balanceCache: balance, updatedAt: new Date() }).where(eq(aiWallets.id, w.id));
      await writeAudit(tx, { entityType: 'ai_wallet', entityId: w.id, field: 'credits', oldValue: w.balanceCache, newValue: balance, source: 'manual' });
      return { item: clientItem(row!), balance, replayed: false };
    });
  }

  // ------------------------------------------------------------------ compra (ADR-103)

  /**
   * Suma los créditos de un paquete PAGADO en línea, DENTRO de la transacción del cobro (el pago y los créditos se confirman juntos o ninguno). Idempotente por llave (una por orden): si ya se sumaron,
   * no suma otra vez. `welcome` se lee ANTES de abrir la transacción (`welcomeCredits()`), por si el monedero aún no existe.
   */
  async addPurchaseInTx(tx: TenantTx, input: { credits: number; ref: string; idempotencyKey: string; welcome: number }): Promise<{ balance: number; replayed: boolean }> {
    if (!Number.isInteger(input.credits) || input.credits < 1) throw new ValidationError([{ path: 'credits', code: 'invalid', message: 'Un número entero mayor que cero' }]);
    const w = await this.lockWallet(tx, input.welcome);
    const [prior] = await tx.select({ id: aiLedger.id }).from(aiLedger).where(eq(aiLedger.idempotencyKey, input.idempotencyKey)).limit(1);
    if (prior) return { balance: w.balanceCache, replayed: true };
    const balance = w.balanceCache + input.credits;
    const now = new Date();
    await tx.insert(aiLedger).values({ kind: 'purchase', credits: input.credits, balanceAfter: balance, ref: input.ref.slice(0, 200), idempotencyKey: input.idempotencyKey, createdBy: TenantContext.current().userId ?? null, createdAt: now });
    await tx.update(aiWallets).set({ balanceCache: balance, updatedAt: now }).where(eq(aiWallets.id, w.id));
    await writeAudit(tx, { entityType: 'ai_wallet', entityId: w.id, field: 'credits', oldValue: w.balanceCache, newValue: balance, source: 'api' });
    return { balance, replayed: false };
  }

  /** Los créditos de bienvenida de la empresa, para `addPurchaseInTx` (se leen fuera de la transacción). */
  welcomeCredits(): Promise<number> {
    return this.directory.welcomeCredits();
  }

  // ------------------------------------------------------------------ cobro

  /**
   * Aparta `credits` ANTES de llamar al modelo. Falla con 409 `AI_NO_CREDITS` si el saldo disponible (saldo menos lo apartado por otras llamadas) no alcanza; así, con cualquier cantidad de llamadas a la
   * vez, la suma de lo apartado nunca supera el saldo. Devuelve el id de la reserva para liquidarla o liberarla.
   */
  async reserve(input: { credits: number; kind: 'use' | 'test' | 'suggest' | 'follow_up' | 'variants' | 'summary'; ref?: string }): Promise<{ holdId: string }> {
    if (!Number.isInteger(input.credits) || input.credits < 1) throw new ValidationError([{ path: 'credits', code: 'invalid', message: 'Un número entero mayor que cero' }]);
    const welcome = await this.directory.welcomeCredits();
    return this.db.withTenant(async (tx) => {
      const w = await this.lockWallet(tx, welcome);
      const now = new Date();
      await this.expireStale(tx, now);
      const held = await this.held(tx, now);
      if (w.balanceCache - held < input.credits) throw new ConflictError('AI_NO_CREDITS', 'No hay créditos suficientes para esta operación');
      const [h] = await tx.insert(aiHolds).values({ credits: input.credits, kind: input.kind, ref: input.ref?.slice(0, 200) ?? null, createdAt: now }).returning({ id: aiHolds.id });
      return { holdId: h!.id };
    });
  }

  /**
   * Cobra lo realmente usado (`costUsd`, el costo real del proveedor) contra la reserva: créditos = `⌈costo × (1 + margen) ÷ valor del crédito⌉`, nunca más de lo apartado. Escribe el movimiento (con el
   * costo y el margen, solo para el servidor), baja el saldo y cierra la reserva. Repetir sobre una reserva ya liquidada no cobra de nuevo.
   */
  async settle(holdId: string, usage: { costUsd: number; ref?: string }): Promise<{ credits: number; balance: number }> {
    const organizationId = TenantContext.current().organizationId;
    const userId = TenantContext.current().userId ?? null;
    const price = await this.pricing.resolve(organizationId); // plataforma: se lee ANTES de la transacción de negocio
    const wanted = creditsFor(usage.costUsd, price.marginPct, price.usdPerCredit);
    return this.db.withTenant(async (tx) => {
      const [wallet] = await tx.select().from(aiWallets).for('update').limit(1);
      if (!wallet) throw new ConflictError('AI_HOLD_CLOSED', 'Esa reserva no existe');
      const [hold] = await tx.select().from(aiHolds).where(eq(aiHolds.id, holdId)).for('update').limit(1);
      if (!hold) throw new ConflictError('AI_HOLD_CLOSED', 'Esa reserva no existe');
      if (hold.status === 'settled') return { credits: 0, balance: wallet.balanceCache };
      // Activa: se cobra hasta lo apartado. Vencida o liberada (la llamada terminó tarde): se cobra lo que alcance, sin pasar de cero
      const cap = hold.status === 'active' ? hold.credits : wallet.balanceCache;
      const charge = Math.min(wanted, cap, wallet.balanceCache);
      const now = new Date();
      let balance = wallet.balanceCache;
      if (charge > 0) {
        balance = wallet.balanceCache - charge;
        await tx.insert(aiLedger).values({ kind: hold.kind, credits: -charge, balanceAfter: balance, ref: (usage.ref ?? hold.ref)?.slice(0, 200) ?? null, costUsd: usage.costUsd.toFixed(6), marginPct: price.marginPct.toFixed(2), createdBy: userId, createdAt: now });
        await tx.update(aiWallets).set({ balanceCache: balance, updatedAt: now }).where(eq(aiWallets.id, wallet.id));
      }
      await tx.update(aiHolds).set({ status: 'settled', settledAt: now }).where(eq(aiHolds.id, holdId));
      return { credits: charge, balance };
    });
  }

  /** Libera una reserva que no se usó (la llamada al modelo falló antes de gastar). Si ya estaba cerrada, no hace nada. */
  async release(holdId: string): Promise<void> {
    await this.db.withTenant(async (tx) => {
      await tx.update(aiHolds).set({ status: 'released', settledAt: new Date() }).where(and(eq(aiHolds.id, holdId), eq(aiHolds.status, 'active')));
    });
  }

  // ------------------------------------------------------------------ interno

  private async page(q: { limit?: number | undefined; cursor?: string | undefined }, ensure: boolean): Promise<CreditsView<LedgerRow>> {
    const limit = q.limit ?? 30;
    const cur = this.decodeCursor(q.cursor);
    // Ver el saldo por primera vez crea el monedero con la bienvenida (la persona ve lo que realmente tiene); la consulta de plataforma nunca crea nada
    if (ensure) await this.ensureWelcome();
    return this.db.withTenant(async (tx) => {
      const [w] = await tx.select().from(aiWallets).limit(1);
      const held = w ? await this.held(tx, new Date()) : 0;
      const conds = cur ? [or(lt(aiLedger.createdAt, cur.at), and(eq(aiLedger.createdAt, cur.at), lt(aiLedger.id, cur.id)))!] : [];
      const rows = await tx.select().from(aiLedger).where(conds.length ? and(...conds) : undefined).orderBy(desc(aiLedger.createdAt), desc(aiLedger.id)).limit(limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const balance = w?.balanceCache ?? 0;
      return { balance, held, available: Math.max(balance - held, 0), items, next_cursor: rows.length > limit && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null };
    });
  }

  /** Crea el monedero con la bienvenida si aún no existe (idempotente y seguro con llamadas a la vez). */
  async ensureWelcome(welcomeCredits?: number): Promise<void> {
    const welcome = welcomeCredits ?? (await this.directory.welcomeCredits());
    await this.db.withTenant(async (tx) => {
      await this.lockWallet(tx, welcome);
    });
  }

  /** El monedero bloqueado para escribir. Si no existe, lo crea (con la bienvenida) y lo bloquea; dos llamadas a la vez no duplican la bienvenida (índice único por empresa). */
  private async lockWallet(tx: TenantTx, welcome: number): Promise<typeof aiWallets.$inferSelect> {
    const [existing] = await tx.select().from(aiWallets).for('update').limit(1);
    if (existing) return existing;
    const now = new Date();
    const [created] = await tx.insert(aiWallets).values({ balanceCache: welcome, createdAt: now, updatedAt: now }).onConflictDoNothing().returning();
    if (created) {
      if (welcome > 0) await tx.insert(aiLedger).values({ kind: 'welcome', credits: welcome, balanceAfter: welcome, ref: 'Créditos de bienvenida', createdAt: now });
      return created;
    }
    // Otra transacción lo creó a la vez: se espera su bloqueo y se usa ese
    const [raced] = await tx.select().from(aiWallets).for('update').limit(1);
    if (!raced) throw new Error('no se pudo crear el monedero de créditos');
    return raced;
  }

  private async held(tx: TenantTx, now: Date): Promise<number> {
    const [r] = await tx
      .select({ n: sql<number>`COALESCE(SUM(${aiHolds.credits}), 0)::int` })
      .from(aiHolds)
      .where(and(eq(aiHolds.status, 'active'), sql`${aiHolds.createdAt} >= ${new Date(now.getTime() - AI_HOLD_TTL_MS)}`));
    return r?.n ?? 0;
  }

  private async expireStale(tx: TenantTx, now: Date): Promise<void> {
    await tx
      .update(aiHolds)
      .set({ status: 'expired', settledAt: now })
      .where(and(eq(aiHolds.status, 'active'), lt(aiHolds.createdAt, new Date(now.getTime() - AI_HOLD_TTL_MS))));
  }

  private decodeCursor(raw: string | undefined): { at: Date; id: string } | null {
    if (!raw) return null;
    const [iso, id] = Buffer.from(raw, 'base64url').toString().split('|');
    const at = iso ? new Date(iso) : null;
    if (!at || Number.isNaN(at.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new ValidationError([{ path: 'cursor', code: 'invalid', message: 'Cursor no válido' }]);
    return { at, id };
  }
}
