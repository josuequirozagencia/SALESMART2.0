import { Module } from '@nestjs/common';
import { ContactsModule } from '../contacts';
import { OrganizationsModule } from '../organizations';
import { QualificationController } from './qualification.controller';
import { QualificationService } from './qualification.service';

/** Calificación de prospectos (ADR-102). El agente de IA la usa a través de `QualificationService`. */
@Module({ imports: [ContactsModule, OrganizationsModule], controllers: [QualificationController], providers: [QualificationService], exports: [QualificationService] })
export class QualificationModule {}
