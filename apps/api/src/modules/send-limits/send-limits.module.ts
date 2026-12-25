import { Module } from '@nestjs/common';
import { SendLimitsController } from './send-limits.controller';
import { SendLimitsService } from './send-limits.service';

/** Tope de mensajes automáticos por contacto (ADR-100). Módulo hoja. */
@Module({ controllers: [SendLimitsController], providers: [SendLimitsService], exports: [SendLimitsService] })
export class SendLimitsModule {}
