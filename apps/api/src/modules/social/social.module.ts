import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { ChannelsModule } from '../channels';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { SocialConnectionService } from './social-connection.service';
import { SocialInboundService } from './social-inbound.service';
import { SocialOutboundService } from './social-outbound.service';
import { SocialCallbackController, SocialController, SocialWebhookController } from './social.controller';
import { FakeSocialProvider } from './social.fake';
import { NoSocialProvider, SOCIAL_PROVIDER, type SocialMessagingProvider } from './social.ports';
import { ZernioProvider } from './zernio.provider';

/**
 * Facebook, Instagram y WhatsApp a través de Zernio (ADR-82), puente hasta la conexión directa con Meta. El adaptador es `zernio` (con la clave que el Súper Admin guarda en «Proveedores»),
 * `none` o `fake` (desarrollo y pruebas). Desde 82.2 entran los mensajes y desde 82.3 salen texto y archivos (las plantillas, en 82.4).
 */
@Module({
  imports: [ChannelsModule, OrganizationsModule, PlatformModule],
  controllers: [SocialController, SocialCallbackController, SocialWebhookController],
  providers: [
    SocialConnectionService,
    SocialInboundService,
    SocialOutboundService,
    { provide: SOCIAL_PROVIDER, useFactory: (cfg: AppConfig): SocialMessagingProvider => (cfg.channels.socialProvider === 'zernio' ? new ZernioProvider() : cfg.channels.socialProvider === 'fake' ? new FakeSocialProvider() : new NoSocialProvider()), inject: [APP_CONFIG] },
  ],
  exports: [SOCIAL_PROVIDER, SocialConnectionService, SocialOutboundService],
})
export class SocialModule {}
