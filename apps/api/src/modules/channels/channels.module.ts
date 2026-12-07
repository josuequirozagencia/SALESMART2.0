import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { ConversationsModule } from '../conversations';
import { ConnectionQueueModule } from '../connection-queue';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { BsuidRecoveryJob } from './bsuid-recovery.job';
import { BsuidRecoveryService } from './bsuid-recovery.service';
import { ChannelVault } from './channel-vault.service';
import { ChannelsController } from './channels.controller';
import { ConnectionsService } from './connections.service';
import { MetaAppController } from './meta-app.controller';
import { MetaAppService } from './meta-app.service';
import { PhoneRequestController } from './phone-request.controller';
import { MetaCloudProvider } from './meta-cloud.provider';
import { MetaWebhookController } from './meta-webhook.controller';
import { MetaWebhookService } from './meta-webhook.service';
import { WebhookEventsJob } from './webhook-events.job';
import { WebhookEventsService } from './webhook-events.service';
import { FakeWhatsAppProvider } from './whatsapp.fake';
import { WHATSAPP_PROVIDER } from './whatsapp.port';

/**
 * Canales de mensajería (M5, ADR-50): conexiones de WhatsApp oficial, el adaptador del proveedor ('meta' real o 'fake' en desarrollo y pruebas) y la entrada de
 * avisos por el webhook de Meta (M5.2).
 */
@Module({
  imports: [OrganizationsModule, PlatformModule, ConversationsModule, ConnectionQueueModule],
  controllers: [ChannelsController, MetaWebhookController, MetaAppController, PhoneRequestController],
  providers: [
    ChannelVault,
    ConnectionsService,
    MetaAppService,
    MetaWebhookService,
    WebhookEventsService,
    WebhookEventsJob,
    BsuidRecoveryService,
    BsuidRecoveryJob,
    { provide: WHATSAPP_PROVIDER, useFactory: (cfg: AppConfig) => (cfg.channels.whatsappProvider === 'fake' ? new FakeWhatsAppProvider() : new MetaCloudProvider()), inject: [APP_CONFIG] },
  ],
  exports: [WHATSAPP_PROVIDER, ChannelVault, WebhookEventsService, WebhookEventsJob, BsuidRecoveryService, BsuidRecoveryJob],
})
export class ChannelsModule {}
