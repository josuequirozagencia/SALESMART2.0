import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels';
import { LibraryModule } from '../library';
import { OrganizationsModule } from '../organizations';
import { SocialModule } from '../social';
import { TemplateChannelsController, TemplatesController } from './templates.controller';
import { TemplatesSyncJob } from './templates-sync.job';
import { TemplatesService } from './templates.service';

/** Plantillas de WhatsApp (M5.6a, ADR-50; ADR-82 82.4a): sincronizar, listar y crear, por la conexión oficial o por Zernio. El Inbox las usa para listarlas y enviarlas. */
@Module({ imports: [ChannelsModule, OrganizationsModule, SocialModule, LibraryModule], controllers: [TemplatesController, TemplateChannelsController], providers: [TemplatesService, TemplatesSyncJob], exports: [TemplatesService, TemplatesSyncJob] })
export class TemplatesModule {}
