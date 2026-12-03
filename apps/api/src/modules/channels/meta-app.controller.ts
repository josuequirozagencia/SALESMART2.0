import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Post, Put } from '@nestjs/common';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { metaAppSchema, type MetaAppDto } from './meta-app.dto';
import { MetaAppService } from './meta-app.service';

/**
 * La app de Meta propia de la empresa (ADR-80). Todo exige `channels.manage`. `no-store`: la respuesta lleva el token de verificación. El App Secret se recibe al guardar y NO vuelve a salir.
 */
@Controller('channels/meta/app')
export class MetaAppController {
  constructor(@Inject(MetaAppService) private readonly apps: MetaAppService) {}

  @RequirePermission('channels.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  get() {
    return this.apps.get();
  }

  @RequirePermission('channels.manage')
  @Put()
  @Header('Cache-Control', 'no-store')
  save(@Body(new ZodValidationPipe(metaAppSchema)) b: MetaAppDto) {
    return this.apps.save(b);
  }

  @RequirePermission('channels.manage')
  @Post('verify-token')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  regenerate() {
    return this.apps.regenerateVerifyToken();
  }

  @RequirePermission('channels.manage')
  @Delete()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  remove() {
    return this.apps.remove();
  }
}
