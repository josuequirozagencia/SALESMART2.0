import { Module } from '@nestjs/common';
import { AttributionModule } from '../attribution';
import { ContactsModule } from '../contacts';
import { CustomFieldsModule } from '../custom-fields';
import { OpportunitiesModule } from '../opportunities';
import { OrganizationsModule } from '../organizations';
import { RealtimeModule } from '../realtime';
import { SlaModule } from '../sla';
import { TemplatesModule } from '../templates';
import { AppointmentConfirmationsJob, AppointmentRemindersJob } from './appointments.job';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';
import { BookingService } from './booking.service';

/** Citas y recordatorios (M6.3, ADR-13/51). Al agendar: etiqueta Cita agendada y evento Schedule a Meta (atribución), oportunidad a la etapa de cita y recordatorios programados. */
@Module({
  imports: [AttributionModule.register(), ContactsModule, CustomFieldsModule, OpportunitiesModule, OrganizationsModule, RealtimeModule, SlaModule, TemplatesModule],
  controllers: [AppointmentsController],
  providers: [AppointmentsService, BookingService, AppointmentRemindersJob, AppointmentConfirmationsJob],
  exports: [AppointmentsService, AppointmentRemindersJob, AppointmentConfirmationsJob],
})
export class AppointmentsModule {}
