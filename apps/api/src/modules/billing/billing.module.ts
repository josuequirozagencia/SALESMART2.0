import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { AiModule } from '../ai';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { BillingController, CreditPacksController, PaymentWebhookController } from './billing.controller';
import { BillingService } from './billing.service';
import { PaymentWebhookService } from './payment-webhook.service';
import { KunfuPayProvider } from './kunfupay.provider';
import { FakePaymentProvider } from './payment.fake';
import { NoPaymentProvider, PAYMENT_PROVIDER, type PaymentProvider } from './payment.ports';

/**
 * Cobro en línea (ADR-102): planes y paquetes de créditos pagados en la página de la pasarela, activados por su aviso firmado. El adaptador es `kunfupay` (Kunfu Pay), `none` (sin cobro en línea) o
 * `fake` (desarrollo y pruebas).
 */
@Module({
  imports: [AiModule, OrganizationsModule, PlatformModule],
  controllers: [BillingController, CreditPacksController, PaymentWebhookController],
  providers: [
    BillingService,
    PaymentWebhookService,
    { provide: PAYMENT_PROVIDER, useFactory: (cfg: AppConfig): PaymentProvider =>
        cfg.channels.paymentProvider === 'kunfupay' ? new KunfuPayProvider() : cfg.channels.paymentProvider === 'fake' ? new FakePaymentProvider() : new NoPaymentProvider(), inject: [APP_CONFIG] },
  ],
  exports: [BillingService, PAYMENT_PROVIDER],
})
export class BillingModule {}
