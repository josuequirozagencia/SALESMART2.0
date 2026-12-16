import { Module } from '@nestjs/common';
import { AdReferralsModule } from '../ad-referrals';
import { AttachmentsModule } from '../attachments';
import { OrganizationsModule } from '../organizations';
import { AdCreativesService } from './ad-creatives.service';
import { AdThumbnailsJob } from './ad-thumbnails.job';
import { AdsController } from './ads.controller';
import { AdsService } from './ads.service';

/**
 * Anuncios de Meta de la empresa: titular, texto, red y miniatura por id de anuncio (v20, ADR-55). `AdCreativesService` la escriben WhatsApp por QR (bytes inline) y, desde «Escalamiento»
 * (enmienda a ADR-55), Zernio y WhatsApp oficial (solo una dirección, que `AdThumbnailsJob` descarga aparte). `ConversationsModule` no importa este módulo (depende de
 * `AttachmentsModule`, que a su vez depende de `channels`, que depende de `conversations`): usa el módulo aparte `ad-referrals` directamente, sin tocar este archivo ni su barrera.
 */
@Module({ imports: [AttachmentsModule, OrganizationsModule, AdReferralsModule], controllers: [AdsController], providers: [AdsService, AdCreativesService, AdThumbnailsJob], exports: [AdsService, AdCreativesService, AdThumbnailsJob] })
export class AdsModule {}
