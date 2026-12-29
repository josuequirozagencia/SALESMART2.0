import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { Database, organizations, subscriptions } from '../../db';
import { UnauthorizedError } from '../../errors';
import { SelfService } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { isPaymentPaused, paymentPauseAt } from './payment-grace';

/** Lo que la web necesita para el aviso de cobro pendiente y la pantalla de cuenta en pausa por falta de pago (ADR-103). Sin importes ni datos de la pasarela. */
export interface PaymentStatusView {
  /** Desde cuándo hay un cobro del plan sin pagar; null = al día. */
  due_since: string | null;
  /** Cuándo queda (o quedó) la cuenta en pausa si no se paga. */
  pause_at: string | null;
  paused: boolean;
  /** Por qué: un cobro que no pasó, o un plan cancelado cuyo periodo pagado terminó. null = al día. */
  reason: 'failed' | 'cancelled' | null;
  /** Si quien pregunta puede pagar (administra la facturación). */
  can_pay: boolean;
}

/**
 * Estado del cobro del plan de la empresa activa. Cualquier persona de la empresa lo puede ver (todas ven el aviso), y sigue abierto con la cuenta en pausa. La empresa sale SIEMPRE del principal
 * verificado, nunca de la petición.
 */
@Controller('organization/payment-status')
export class PaymentStatusController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @SelfService()
  @Get()
  @Header('Cache-Control', 'no-store')
  async status(@Req() req: AuthedRequest): Promise<PaymentStatusView> {
    const p = req.principal;
    if (p?.kind !== 'tenant') throw new UnauthorizedError();
    const [o] = await this.db.withIdentity((tx) => tx.select({ kind: organizations.kind, dueAt: organizations.paymentDueAt }).from(organizations).where(eq(organizations.id, p.organizationId)).limit(1));
    const due = o?.kind === 'client' ? o.dueAt : null;
    const canPay = p.permissions?.has('billing.manage') ?? false;
    if (!due) return { due_since: null, pause_at: null, paused: false, reason: null, can_pay: canPay };
    const [sub] = await this.db.withTenant((tx) => tx.select({ status: subscriptions.status }).from(subscriptions).limit(1));
    return { due_since: due.toISOString(), pause_at: paymentPauseAt(due).toISOString(), paused: isPaymentPaused(due, new Date()), reason: sub?.status === 'cancelled' ? 'cancelled' : 'failed', can_pay: canPay };
  }
}
