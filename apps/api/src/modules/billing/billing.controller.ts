import { Body, Controller, Get, Header, Headers, HttpCode, Inject, Param, Patch, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { TooManyAttemptsError, ValidationError } from '../../errors';
import { AllowWhenPaused, PlatformOnly, Public, WindowLimiter, ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { CreditPacksService, creditPackSchema, creditPackUpdateSchema, type CreditPackDto, type CreditPackUpdateDto } from '../platform';
import { BillingService, type CheckoutItem } from './billing.service';
import { PaymentWebhookService } from './payment-webhook.service';

const idParam = new ZodValidationPipe(z.uuid());
const keySchema = z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/, 'solo letras, números y _ . : -');
const checkoutSchema = z.discriminatedUnion('item', [z.strictObject({ item: z.literal('plan'), plan_id: z.uuid() }), z.strictObject({ item: z.literal('credits'), credit_pack_id: z.uuid() })]);

const nextPlanSchema = z.strictObject({ plan_id: z.uuid() });

/** La llave de idempotencia es obligatoria al pagar: un doble clic o un reintento de red no debe abrir dos cobros. */
function keyOf(raw: string | undefined): string {
  const r = keySchema.safeParse(raw);
  if (!r.success) throw new ValidationError([{ path: 'Idempotency-Key', code: raw ? 'invalid' : 'required', message: 'Envía una cabecera Idempotency-Key única por operación (8 a 100 caracteres: letras, números y _ . : -)' }]);
  return r.data;
}

/**
 * «Plan y pagos» de la empresa (ADR-103): ver su plan, los planes y paquetes a la venta y sus compras, y abrir la página de pago. Solo quien administra la empresa (`billing.manage`).
 * También con la cuenta en pausa (prueba vencida): pagar es justo lo que la saca de la pausa. `no-store`.
 */
@AllowWhenPaused()
@RequirePermission('billing.manage')
@Controller('billing')
export class BillingController {
  constructor(@Inject(BillingService) private readonly billing: BillingService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  overview() {
    return this.billing.overview();
  }

  @Post('checkout')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  checkout(@Headers('idempotency-key') key: string | undefined, @Body(new ZodValidationPipe(checkoutSchema)) b: CheckoutItem) {
    return this.billing.checkout(b, keyOf(key));
  }
}

/** Bajar de plan: elegir el que sigue cuando termine lo pagado. */
@AllowWhenPaused()
@RequirePermission('billing.manage')
@Controller('billing/next-plan')
export class BillingNextPlanController {
  constructor(@Inject(BillingService) private readonly billing: BillingService) {}

  @Put()
  @Header('Cache-Control', 'no-store')
  choose(@Body(new ZodValidationPipe(nextPlanSchema)) b: { plan_id: string }) {
    return this.billing.chooseNextPlan(b.plan_id);
  }
}

/** Catálogo de paquetes de créditos que se venden en línea (ADR-103). Solo el Súper Admin, con el permiso de los planes. */
@PlatformOnly()
@RequirePermission('platform.plans.manage')
@Controller('platform/billing/credit-packs')
export class CreditPacksController {
  constructor(@Inject(CreditPacksService) private readonly packs: CreditPacksService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.packs.list();
  }

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  create(@Body(new ZodValidationPipe(creditPackSchema)) b: CreditPackDto) {
    return this.packs.create(b);
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(@Param('id', idParam) id: string, @Body(new ZodValidationPipe(creditPackUpdateSchema)) b: CreditPackUpdateDto) {
    return this.packs.update(id, b);
  }
}

const SIGNATURE_FAILURE_LIMIT = 30;
const WINDOW_MS = 60_000;

/**
 * La entrada de los avisos de la pasarela (ADR-103). PÚBLICA: no hay sesión; la credencial es la firma sobre el cuerpo exacto (la ruta lo lee crudo en `configureApp`). Tras 30 firmas inválidas en un
 * minuto desde una IP, responde 429. Responde 200 aunque el aviso no corresponda a ninguna orden (sin decir nada); 500 si algo falló, para que la pasarela lo repita.
 */
@Public()
@Controller('integrations/payments')
export class PaymentWebhookController {
  private readonly failures = new WindowLimiter(SIGNATURE_FAILURE_LIMIT, WINDOW_MS);

  constructor(@Inject(PaymentWebhookService) private readonly webhook: PaymentWebhookService) {}

  @Post('webhook')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async receive(@Req() req: Request & { requestId?: string }): Promise<{ ok: true }> {
    const ip = req.ip ?? '?';
    const blocked = this.failures.blocked(ip);
    if (blocked) throw new TooManyAttemptsError(blocked.retryAfterSeconds);
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body)) throw new ValidationError([{ path: 'body', code: 'invalid', message: 'El cuerpo no se pudo leer' }]);
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    try {
      await this.webhook.receive(body, headers, req.requestId);
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e as { code?: unknown }).code === 'WEBHOOK_REJECTED') this.failures.take(ip);
      throw e;
    }
    return { ok: true };
  }
}
