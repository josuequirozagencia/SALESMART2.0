import { DynamicModule, Module } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { ContactsModule } from '../contacts';
import { OrganizationsModule } from '../organizations';
import { RealtimeModule } from '../realtime';
import { TagsModule } from '../tags';
import { AdNamesJob } from './ad-names.job';
import { AdNamesService } from './ad-names.service';
import { AdPerformanceService } from './ad-performance.service';
import { AdPerformanceController, AttributionEndpointController, AttributionWebhookController } from './attribution.controller';
import { AttributionService } from './attribution.service';
import { CapiSenderJob } from './capi-sender.job';
import { CapiSenderService } from './capi-sender.service';
import { FakeCapiProvider } from './capi.fake';
import { LeadMarkController } from './lead-mark.controller';
import { LeadMarkService } from './lead-mark.service';
import { JourneyController } from './journey.controller';
import { JourneyService } from './journey.service';
import { MetaAlertJob } from './meta-alert.job';
import { MetaAlertService } from './meta-alert.service';
import { CAPI_PROVIDER, NoCapiProvider, type CapiProvider } from './capi.ports';
import { MetaBranchesService } from './meta-branches.service';
import { MetaCapiProvider } from './meta-capi.provider';
import { MetaSettingsController } from './meta-settings.controller';
import { MetaSettingsService } from './meta-settings.service';
import { RegistrationMarkController } from './registration-mark.controller';
import { RegistrationMarkService } from './registration-mark.service';

/**
 * Atribución de Meta Ads y salida de eventos CAPI (M3.3, ADR-45). El proveedor de Conversions API se inyecta: hoy `none` (el adaptador real llega en M6);
 * las pruebas registran el fake con `AttributionModule.register({ capi })`.
 */
@Module({})
export class AttributionModule {
  private static standard: DynamicModule | undefined;

  /** Sin opciones devuelve SIEMPRE el mismo módulo (la app y las tareas lo importan: una sola instancia, sin rutas duplicadas). */
  static register(opts: { capi?: CapiProvider } = {}): DynamicModule {
    if (!opts.capi && AttributionModule.standard) return AttributionModule.standard;
    const mod: DynamicModule = {
      module: AttributionModule,
      imports: [ContactsModule, OrganizationsModule, RealtimeModule, TagsModule],
      controllers: [AttributionWebhookController, AttributionEndpointController, AdPerformanceController, MetaSettingsController, LeadMarkController, RegistrationMarkController, JourneyController],
      providers: [
        AttributionService,
        LeadMarkService,
        RegistrationMarkService,
        JourneyService,
        AdPerformanceService,
        CapiSenderService,
        CapiSenderJob,
        AdNamesService,
        AdNamesJob,
        MetaSettingsService,
        MetaBranchesService,
        MetaAlertService,
        MetaAlertJob,
        opts.capi
          ? { provide: CAPI_PROVIDER, useValue: opts.capi }
          : { provide: CAPI_PROVIDER, useFactory: (cfg: AppConfig): CapiProvider => (cfg.channels.capiProvider === 'meta' ? new MetaCapiProvider() : cfg.channels.capiProvider === 'fake' ? new FakeCapiProvider() : new NoCapiProvider()), inject: [APP_CONFIG] },
      ],
      exports: [AttributionService, LeadMarkService, RegistrationMarkService, CapiSenderService, CapiSenderJob, MetaAlertJob, MetaAlertService, AdNamesJob, AdNamesService, MetaSettingsService],
    };
    if (!opts.capi) AttributionModule.standard = mod;
    return mod;
  }
}
