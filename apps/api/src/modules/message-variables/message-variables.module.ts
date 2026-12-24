import { Module } from '@nestjs/common';
import { CustomFieldsModule } from '../custom-fields';
import { MessageVariablesService } from './message-variables.service';

/** Variables de los mensajes automáticos (seguimientos y automatizaciones). Módulo hoja. */
@Module({
  imports: [CustomFieldsModule],
  providers: [MessageVariablesService],
  exports: [MessageVariablesService],
})
export class MessageVariablesModule {}
