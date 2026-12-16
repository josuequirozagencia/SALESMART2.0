export { AdsModule } from './ads.module';
export { AdsService, AD_THUMBNAIL_URL_TTL_SECONDS, type AdCreativeView } from './ads.service';
export { AdCreativesService } from './ad-creatives.service';
export { AdThumbnailsJob, AD_THUMBNAILS_BATCH, AD_THUMBNAIL_MAX_BYTES, AD_THUMBNAIL_MAX_ATTEMPTS } from './ad-thumbnails.job';
// AdReferralsModule, AdReferralsService, adInfoOf, allowedAdThumbnailUrl y downloadAdThumbnail viven en el módulo aparte `ad-referrals` (sin AttachmentsModule, a propósito).
