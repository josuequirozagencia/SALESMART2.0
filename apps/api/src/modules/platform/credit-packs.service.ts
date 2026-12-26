import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { creditPacks, Database } from '../../db';
import { NotFoundError } from '../../errors';
import { PlatformContext, TenantContext } from '../../tenant';
import { PlatformAuditService } from './platform-audit.service';

/** Lecturas de plataforma que no vienen de una persona (la ruta del cliente): leen como «el sistema». Solo lectura: nunca firma una auditoría. */
const SYSTEM_ACTOR = '00000000-0000-4000-8000-000000000000';
const money = z
  .string()
  .trim()
  .regex(/^\d{1,7}(\.\d{1,2})?$/, 'Un importe como 10 o 10.50')
  .refine((v) => Number(v) > 0 && Number(v) <= 1_000_000, 'Mayor que 0 y hasta 1 000 000');

const fields = {
  name: z.string().trim().min(1).max(80),
  credits: z.number().int().min(1).max(10_000_000),
  price_amount: money,
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Tres letras, como USD'),
  active: z.boolean(),
  sort: z.number().int().min(0).max(1000),
};
export const creditPackSchema = z.strictObject({ ...fields, currency: fields.currency.default('USD'), active: fields.active.default(true), sort: fields.sort.default(0) });
export type CreditPackDto = z.infer<typeof creditPackSchema>;
/** Cambiar un paquete: solo lo que llega (sin valores por omisión, que reescribirían lo que no se tocó). */
export const creditPackUpdateSchema = z.strictObject(fields).partial().refine((v) => Object.keys(v).length > 0, 'no hay nada que cambiar');
export type CreditPackUpdateDto = z.infer<typeof creditPackUpdateSchema>;

export interface CreditPackView {
  id: string;
  name: string;
  credits: number;
  price_amount: string;
  currency: string;
  active: boolean;
  sort: number;
}
/** Lo que ve una empresa de un paquete: solo el precio de lista. */
export type PublicCreditPackView = Pick<CreditPackView, 'id' | 'name' | 'credits' | 'price_amount' | 'currency'>;

type Row = typeof creditPacks.$inferSelect;
const view = (r: Row): CreditPackView => ({ id: r.id, name: r.name, credits: r.credits, price_amount: r.priceAmount, currency: r.currency, active: r.active, sort: r.sort });
const publicView = (p: CreditPackView): PublicCreditPackView => ({ id: p.id, name: p.name, credits: p.credits, price_amount: p.price_amount, currency: p.currency });

/**
 * Paquetes de créditos IA que se venden en línea (ADR-102). Tabla de PLATAFORMA: el Súper Admin los administra (`platform.plans.manage`); la empresa solo recibe el precio de lista de los ACTIVOS.
 * Sin DELETE: un paquete se desactiva, y lo ya vendido no cambia (cada orden guarda su propia copia).
 */
@Injectable()
export class CreditPacksService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
  ) {}

  async list(): Promise<{ items: CreditPackView[] }> {
    const rows = await this.db.withPlatform((tx) => tx.select().from(creditPacks).orderBy(asc(creditPacks.sort), asc(creditPacks.credits), asc(creditPacks.name)));
    return { items: rows.map(view) };
  }

  async create(b: CreditPackDto): Promise<CreditPackView> {
    const [row] = await this.db.withPlatform((tx) => tx.insert(creditPacks).values({ name: b.name, credits: b.credits, priceAmount: b.price_amount, currency: b.currency, active: b.active, sort: b.sort }).returning());
    await this.audit.record({ action: 'billing.credit_pack.create', entityType: 'credit_pack', entityId: row!.id, details: { name: row!.name, credits: row!.credits, price_amount: row!.priceAmount, currency: row!.currency } });
    return view(row!);
  }

  async update(id: string, b: CreditPackUpdateDto): Promise<CreditPackView> {
    const set: Partial<typeof creditPacks.$inferInsert> = { updatedAt: new Date() };
    if (b.name !== undefined) set.name = b.name;
    if (b.credits !== undefined) set.credits = b.credits;
    if (b.price_amount !== undefined) set.priceAmount = b.price_amount;
    if (b.currency !== undefined) set.currency = b.currency;
    if (b.active !== undefined) set.active = b.active;
    if (b.sort !== undefined) set.sort = b.sort;
    const [row] = await this.db.withPlatform((tx) => tx.update(creditPacks).set(set).where(eq(creditPacks.id, id)).returning());
    if (!row) throw new NotFoundError();
    await this.audit.record({ action: 'billing.credit_pack.update', entityType: 'credit_pack', entityId: id, details: { fields: Object.keys(b) } });
    return view(row);
  }

  /** Los paquetes activos con su precio de lista. Debe llamarse ANTES de abrir una transacción de empresa. */
  async activeForClients(): Promise<PublicCreditPackView[]> {
    const rows = await this.read((tx) => tx.select().from(creditPacks).where(eq(creditPacks.active, true)).orderBy(asc(creditPacks.sort), asc(creditPacks.credits), asc(creditPacks.name)));
    return rows.map((r) => publicView(view(r)));
  }

  /** Un paquete ACTIVO por id, para cobrarlo; si no, null. Debe llamarse ANTES de abrir una transacción de empresa. */
  async activeById(id: string): Promise<PublicCreditPackView | null> {
    const [row] = await this.read((tx) => tx.select().from(creditPacks).where(and(eq(creditPacks.id, id), eq(creditPacks.active, true))).limit(1));
    return row ? publicView(view(row)) : null;
  }

  private read<T>(fn: (tx: Parameters<Parameters<Database['withPlatform']>[0]>[0]) => Promise<T>): Promise<T> {
    const run = () => this.db.withPlatform(fn);
    return PlatformContext.currentOrNull() ? run() : TenantContext.detach(() => PlatformContext.run({ actorUserId: SYSTEM_ACTOR }, run));
  }
}
