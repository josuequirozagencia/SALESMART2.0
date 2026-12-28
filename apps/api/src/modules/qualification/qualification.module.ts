import { Module } from '@nestjs/common';
import { ContactsModule } from '../contacts';
import { EventsModule } from '../events';
import { NotificationsModule } from '../notifications';
import { OrganizationsModule } from '../organizations';
import { PushModule } from '../push';
import { RealtimeModule } from '../realtime';
import { QualificationNoticesService } from './qualification-notices.service';
import { QualificationController } from './qualification.controller';
import { QualificationService } from './qualification.service';

/** Calificación de prospectos (ADR-102). El agente de IA la usa a través de `QualificationService`. */
@Module({ imports: [ContactsModule, EventsModule, NotificationsModule, OrganizationsModule, PushModule, RealtimeModule], controllers: [QualificationController], providers: [QualificationService, QualificationNoticesService], exports: [QualificationService] })
export class QualificationModule {}
