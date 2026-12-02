import { Module } from '@nestjs/common';
import { AgendasController, AppointmentTypesController } from './agendas.controller';
import { AgendasService } from './agendas.service';

/** Agendas compartidas y tipos de cita (V28, ADR-79). Módulo hoja: la disponibilidad y la IA que agenda lo usarán desde sus propios módulos. */
@Module({ controllers: [AgendasController, AppointmentTypesController], providers: [AgendasService], exports: [AgendasService] })
export class AgendasModule {}
