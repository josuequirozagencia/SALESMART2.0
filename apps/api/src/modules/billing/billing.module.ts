import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { AiModule } from '../ai';
import { MailModule } from '../../mail';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { BillingController, BillingNextPlanController, CreditPacksController, PaymentWebhookController } from './billing.controller';
import { BillingService } from './billing.service';
import { PaymentDunningJob } from './payment-dunning.job';
import { PaymentDunningService } from './payment-dunning.service';
import { PaymentWebhookService } from './payment-webhook.service';
import { SubscriptionCancelService } from './subscription-cancel.service';
import { KunfuPayProvider } from './kunfupay.provider';
import { FakePaymentProvider } from './payment.fake';
import { NoPaymentProvider, PAYMENT_PROVIDER, type PaymentProvider } from './payment.ports';

/**
 * Cobro en línea (ADR-103): planes y paquetes de créditos pagados en la página de la pasarela, activados por su aviso firmado. El adaptador es `kunfupay` (Kunfu Pay), `none` (sin cobro en línea) o
 * `fake` (desarrollo y pruebas).
 */
@Module({
  imports: [AiModule, MailModule, OrganizationsModule, PlatformModule],
  controllers: [BillingController, BillingNextPlanController, CreditPacksController, PaymentWebhookController],
  providers: [
    BillingService,
    SubscriptionCancelService,
    PaymentWebhookService,
    PaymentDunningService,
    PaymentDunningJob,
    { provide: PAYMENT_PROVIDER, useFactory: (cfg: AppConfig): PaymentProvider =>
        cfg.channels.paymentProvider === 'kunfupay' ? new KunfuPayProvider() : cfg.channels.paymentProvider === 'fake' ? new FakePaymentProvider() : new NoPaymentProvider(), inject: [APP_CONFIG] },
  ],
  exports: [BillingService, PaymentDunningService, PaymentDunningJob, PAYMENT_PROVIDER],
})
export class BillingModule {}
