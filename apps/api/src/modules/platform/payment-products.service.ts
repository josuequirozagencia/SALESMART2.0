import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { Database, paymentProducts } from '../../db';
import { PlatformContext, TenantContext } from '../../tenant';

/** Lecturas y altas de plataforma que no vienen de una persona (la compra de una empresa): actúan como «el sistema». */
const SYSTEM_ACTOR = '00000000-0000-4000-8000-000000000000';

export interface StoredPaymentProduct {
  productId: string;
  planId: string | null;
}

/**
 * Los productos de suscripción de la pasarela por plan y precio (ADR-102). La compra de una empresa corre en su contexto; esta tabla es de la plataforma, así que se cruza como «el sistema».
 * Solo guarda identificadores de la pasarela: nada de la empresa que compra.
 */
@Injectable()
export class PaymentProductsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async find(provider: 'kunfupay' | 'fake', planId: string, priceKey: string): Promise<StoredPaymentProduct | null> {
    const [row] = await this.run((tx) =>
      tx
        .select({ productId: paymentProducts.providerProductId, planId: paymentProducts.providerPlanId })
        .from(paymentProducts)
        .where(and(eq(paymentProducts.provider, provider), eq(paymentProducts.planId, planId), eq(paymentProducts.priceKey, priceKey)))
        .limit(1),
    );
    return row ?? null;
  }

  /** Guarda el producto creado; si otra compra lo guardó a la vez, se queda el primero y se devuelve ese. */
  async save(provider: 'kunfupay' | 'fake', planId: string, priceKey: string, product: StoredPaymentProduct): Promise<StoredPaymentProduct> {
    await this.run((tx) =>
      tx
        .insert(paymentProducts)
        .values({ provider, planId, priceKey, providerProductId: product.productId, providerPlanId: product.planId })
        .onConflictDoNothing({ target: [paymentProducts.provider, paymentProducts.planId, paymentProducts.priceKey] }),
    );
    return (await this.find(provider, planId, priceKey)) ?? product;
  }

  private run<T>(fn: (tx: Parameters<Parameters<Database['withPlatform']>[0]>[0]) => Promise<T>): Promise<T> {
    const go = () => this.db.withPlatform(fn);
    return PlatformContext.currentOrNull() ? go() : TenantContext.detach(() => PlatformContext.run({ actorUserId: SYSTEM_ACTOR }, go));
  }
}
