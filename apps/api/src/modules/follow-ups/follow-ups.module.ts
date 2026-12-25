import { Module } from '@nestjs/common';
import { AiModule } from '../ai';
import { AttachmentsModule } from '../attachments';
import { AutomationsModule } from '../automations';
import { CustomFieldsModule } from '../custom-fields';
import { EventsModule } from '../events';
import { MessageVariablesModule } from '../message-variables';
import { NotificationsModule } from '../notifications';
import { OrganizationsModule } from '../organizations';
import { PlatformModule } from '../platform';
import { PushModule } from '../push';
import { RealtimeModule } from '../realtime';
import { SendAlertsModule } from '../send-alerts';
import { SendLimitsModule } from '../send-limits';
import { SlaModule } from '../sla';
import { TemplatesModule } from '../templates';
import { FollowUpAnalyticsController } from './follow-up-analytics.controller';
import { FollowUpAnalyticsService } from './follow-up-analytics.service';
import { FollowUpRunnerService } from './follow-up-runner.service';
import { FollowUpStateController } from './follow-up-state.controller';
import { FollowUpStateService } from './follow-up-state.service';
import { FollowUpsController } from './follow-ups.controller';
import { FollowUpsJob } from './follow-ups.job';
import { FollowUpsService } from './follow-ups.service';

/**
 * Seguimientos automáticos del agente de IA (v11 S5, ADR-68). Módulo aparte porque depende de las automatizaciones, que ya dependen del módulo de IA (un solo sentido). El agente en vivo solo
 * anuncia que respondió (`AgentReplyBus`); este módulo se registra al arrancar y arma los pasos.
 */
@Module({
  imports: [AiModule, AttachmentsModule, AutomationsModule, CustomFieldsModule, EventsModule, MessageVariablesModule, NotificationsModule, OrganizationsModule, PlatformModule, PushModule, RealtimeModule, SendAlertsModule, SendLimitsModule, SlaModule, TemplatesModule],
  controllers: [FollowUpsController, FollowUpStateController, FollowUpAnalyticsController],
  providers: [FollowUpsService, FollowUpAnalyticsService, FollowUpRunnerService, FollowUpStateService, FollowUpsJob],
  exports: [FollowUpsJob, FollowUpStateService],
})
export class FollowUpsModule {}
