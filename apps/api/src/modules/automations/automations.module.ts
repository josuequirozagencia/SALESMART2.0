import { Module } from '@nestjs/common';
import { AiModule } from '../ai';
import { AppointmentsModule } from '../appointments';
import { AttributionModule } from '../attribution';
import { ContactsModule } from '../contacts';
import { CustomFieldsModule } from '../custom-fields';
import { EventsModule } from '../events';
import { LibraryModule } from '../library';
import { MessageVariablesModule } from '../message-variables';
import { OpportunitiesModule } from '../opportunities';
import { OrganizationsModule } from '../organizations';
import { TaskNoticesModule } from '../task-notices';
import { OutreachModule } from '../outreach';
import { QueuesModule } from '../queues';
import { SendAlertsModule } from '../send-alerts';
import { SendLimitsModule } from '../send-limits';
import { TagsModule } from '../tags';
import { TemplatesModule } from '../templates';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { AutomationDryRunService } from './automation-dry-run.service';
import { AutomationSettingsService } from './automation-settings.service';
import { FakeOutboundHttp, OUTBOUND_HTTP, SafeHttpClient, type OutboundHttp } from './outbound-http';
import { AutomationActionsService } from './automation-actions.service';
import { AutomationEnqueueService } from './automation-enqueue.service';
import { AutomationRunnerService } from './automation-runner.service';
import { AutomationsController } from './automations.controller';
import { AutomationsJob } from './automations.job';
import { AutomationsService } from './automations.service';

/** Automatizaciones (M9.3, ADR-54; F20): reglas «cuando ocurre esto, si se cumple aquello, haz esto otro». El encolador escucha los hechos del negocio y el motor los ejecuta con una tarea periódica. */
@Module({
  imports: [AiModule, AppointmentsModule, AttributionModule.register(), ContactsModule, CustomFieldsModule, EventsModule, LibraryModule, MessageVariablesModule, OpportunitiesModule, OrganizationsModule, OutreachModule, QueuesModule, SendAlertsModule, SendLimitsModule, TagsModule, TaskNoticesModule, TemplatesModule],
  controllers: [AutomationsController],
  providers: [AutomationsService, AutomationEnqueueService, AutomationActionsService, AutomationRunnerService, AutomationDryRunService, AutomationSettingsService, { provide: OUTBOUND_HTTP, useFactory: (cfg: AppConfig): OutboundHttp => (cfg.automations.httpProvider === 'fake' ? new FakeOutboundHttp() : new SafeHttpClient()), inject: [APP_CONFIG] }, AutomationsJob],
  exports: [AutomationsJob, AutomationsService, AutomationEnqueueService],
})
export class AutomationsModule {}
