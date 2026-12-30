import { Module } from '@nestjs/common';
import { MailModule } from '../../mail';
import { AttributionModule } from '../attribution';
import { ContactsModule } from '../contacts';
import { CustomFieldsModule } from '../custom-fields';
import { EventsModule } from '../events';
import { NotificationsModule } from '../notifications';
import { OpportunitiesModule } from '../opportunities';
import { OrganizationsModule } from '../organizations';
import { PushModule } from '../push';
import { QueuesModule } from '../queues';
import { RealtimeModule } from '../realtime';
import { SlaModule } from '../sla';
import { TemplatesModule } from '../templates';
import { AppointmentAssignmentService } from './appointment-assignment.service';
import { AppointmentMailService } from './appointment-mail.service';
import { AppointmentNoticesService } from './appointment-notices.service';
import { AiBookingService } from './ai-booking.service';
import { FormBookingService } from './form-booking.service';
import { AppointmentConfirmationsJob, AppointmentEmailsJob, AppointmentRemindersJob } from './appointments.job';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';
import { BookingService } from './booking.service';

/** Citas y recordatorios (M6.3, ADR-13/51). Al agendar: etiqueta Cita agendada y evento Schedule a Meta (atribución), oportunidad a la etapa de cita y recordatorios programados. */
@Module({
  imports: [AttributionModule.register(), ContactsModule, CustomFieldsModule, EventsModule, MailModule, NotificationsModule, OpportunitiesModule, OrganizationsModule, PushModule, QueuesModule, RealtimeModule, SlaModule, TemplatesModule],
  controllers: [AppointmentsController],
  providers: [AppointmentsService, BookingService, AiBookingService, FormBookingService, AppointmentAssignmentService, AppointmentNoticesService, AppointmentMailService, AppointmentRemindersJob, AppointmentConfirmationsJob, AppointmentEmailsJob],
  exports: [AppointmentsService, AiBookingService, FormBookingService, AppointmentAssignmentService, AppointmentRemindersJob, AppointmentConfirmationsJob, AppointmentEmailsJob],
})
export class AppointmentsModule {}
