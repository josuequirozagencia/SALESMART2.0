import { Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { AdsModule } from '../ads';
import { AttachmentsModule } from '../attachments';
import { ChannelsModule } from '../channels';
import { ConversationsModule } from '../conversations';
import { ConnectionQueueModule } from '../connection-queue';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { RealtimeModule } from '../realtime';
import { AdBackfillJob } from './ad-backfill.job';
import { AdBackfillService } from './ad-backfill.service';
import { ContactPhotosJob } from './contact-photos.job';
import { EvolutionProvider } from './evolution.provider';
import { HttpPhotoDownloader, PHOTO_DOWNLOADER } from './photo-downloader';
import { QrCatchUpJob } from './qr-catch-up.job';
import { QrCatchUpService } from './qr-catch-up.service';
import { QrConnectionsService } from './qr-connections.service';
import { QrHeartbeatJob } from './qr-heartbeat.job';
import { QrOutboundService } from './qr-outbound.service';
import { FakeQrSession } from './qr-session.fake';
import { QrTypingService } from './qr-typing.service';
import { QR_SESSION, QR_SESSION_ADAPTERS, type QrSessionAdapters, type QrSessionProvider } from './qr-session.port';
import { WahaProvider } from './waha.provider';
import { QrWebhookController } from './qr-webhook.controller';
import { QrWebhookService } from './qr-webhook.service';
import { QrController } from './qr.controller';

/**
 * WhatsApp por QR (M9.6, ADR-54/ADR-31; canal NO OFICIAL): conexiones por QR sobre Evolution API, entrada de avisos por webhook, envío con calentamiento y cola cuando la sesión cae, y latido de la sesión.
 * El adaptador es `evolution` (con la URL y la clave que el Súper Admin guarda en Proveedores) o `fake` (desarrollo y pruebas). Módulo aparte para no cruzar canales con adjuntos.
 */
@Module({
  imports: [OrganizationsModule, PlatformModule, ChannelsModule, ConversationsModule, AttachmentsModule, ConnectionQueueModule, AdsModule, RealtimeModule],
  controllers: [QrController, QrWebhookController],
  providers: [
    QrConnectionsService,
    QrWebhookService,
    QrOutboundService,
    QrHeartbeatJob,
    QrCatchUpService,
    QrCatchUpJob,
    AdBackfillService,
    AdBackfillJob,
    ContactPhotosJob,
    QrTypingService,
    { provide: PHOTO_DOWNLOADER, useClass: HttpPhotoDownloader },
    { provide: QR_SESSION, useFactory: (cfg: AppConfig): QrSessionProvider => (cfg.channels.qrProvider === 'fake' ? new FakeQrSession() : new EvolutionProvider()), inject: [APP_CONFIG] },
    { provide: QR_SESSION_ADAPTERS, useFactory: (cfg: AppConfig, defaultProvider: QrSessionProvider): QrSessionAdapters => cfg.channels.qrProvider === 'fake' ? { evolution: defaultProvider, waha: defaultProvider } : { evolution: new EvolutionProvider(), waha: new WahaProvider() }, inject: [APP_CONFIG, QR_SESSION] },
  ],
  exports: [QR_SESSION, QR_SESSION_ADAPTERS, QrConnectionsService, QrOutboundService, QrHeartbeatJob, QrCatchUpJob, AdBackfillJob, ContactPhotosJob],
})
export class QrModule {}
