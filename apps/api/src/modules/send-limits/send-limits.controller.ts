import { Body, Controller, Get, Inject, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { SendLimitsService } from './send-limits.service';

const schema = z.strictObject({ per_day: z.number().int().min(1).max(20).nullable(), per_week: z.number().int().min(1).max(50).nullable() });

/** El tope de mensajes automáticos por contacto (ADR-100): lo administra quien administra las conexiones. */
@Controller('send-limits')
export class SendLimitsController {
  constructor(@Inject(SendLimitsService) private readonly limits: SendLimitsService) {}

  @RequirePermission('channels.manage')
  @Get()
  get() {
    return this.limits.get();
  }

  @RequirePermission('channels.manage')
  @Put()
  set(@Body(new ZodValidationPipe(schema)) b: z.infer<typeof schema>) {
    return this.limits.set(b);
  }
}
