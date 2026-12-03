import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { SocialConnectionService } from './social-connection.service';
import { SocialCallbackController, SocialController } from './social.controller';
import { FakeSocialProvider } from './social.fake';
import { NoSocialProvider, SOCIAL_PROVIDER, type SocialMessagingProvider } from './social.ports';
import { ZernioProvider } from './zernio.provider';

/**
 * Facebook, Instagram y WhatsApp a través de Zernio (ADR-82), puente hasta la conexión directa con Meta. El adaptador es `zernio` (con la clave que el Súper Admin guarda en «Proveedores»),
 * `none` o `fake` (desarrollo y pruebas). En 82.1 solo se conectan y desconectan cuentas.
 */
@Module({
  imports: [OrganizationsModule, PlatformModule],
  controllers: [SocialController, SocialCallbackController],
  providers: [
    SocialConnectionService,
    { provide: SOCIAL_PROVIDER, useFactory: (cfg: AppConfig): SocialMessagingProvider => (cfg.channels.socialProvider === 'zernio' ? new ZernioProvider() : cfg.channels.socialProvider === 'fake' ? new FakeSocialProvider() : new NoSocialProvider()), inject: [APP_CONFIG] },
  ],
  exports: [SOCIAL_PROVIDER, SocialConnectionService],
})
export class SocialModule {}
