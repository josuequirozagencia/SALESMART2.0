import { Module } from '@nestjs/common';
import { TaskNoticesModule } from '../task-notices';
import { SendAlertsService } from './send-alerts.service';

/** Avisos de envíos automáticos que no salieron. Módulo hoja. */
@Module({
  imports: [TaskNoticesModule],
  providers: [SendAlertsService],
  exports: [SendAlertsService],
})
export class SendAlertsModule {}
