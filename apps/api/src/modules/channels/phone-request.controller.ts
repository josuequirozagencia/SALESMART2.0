import { Body, Controller, Get, Header, Inject, Put } from '@nestjs/common';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { PhoneRequestService } from '../conversations';
import { phoneRequestSettingsSchema, type PhoneRequestSettingsDto } from './phone-request.dto';

/** Ajustes de «pedir el teléfono» a quien escribe con un nombre de usuario de WhatsApp (ADR-81, 81.2). Solo `channels.manage`. */
@Controller('channels/meta/phone-request')
export class PhoneRequestController {
  constructor(@Inject(PhoneRequestService) private readonly requests: PhoneRequestService) {}

  @RequirePermission('channels.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  get() {
    return this.requests.getSettings();
  }

  @RequirePermission('channels.manage')
  @Put()
  @Header('Cache-Control', 'no-store')
  save(@Body(new ZodValidationPipe(phoneRequestSettingsSchema)) b: PhoneRequestSettingsDto) {
    return this.requests.saveSettings(b);
  }
}
