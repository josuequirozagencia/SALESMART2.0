import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { createTemplateSchema, setTemplateMediaSchema, type CreateTemplateDto, type SetTemplateMediaDto } from './templates.dto';
import { TemplatesService } from './templates.service';

const idParam = new ZodValidationPipe(z.uuid());

/**
 * Plantillas de WhatsApp de una conexión (M5.6a, ADR-50): lo que ve y sincroniza el administrador en Configuración › Conexiones. El selector de una conversación usa
 * `GET /conversations/:id/templates` (con el permiso de responder). `no-store`: describe la mensajería de la empresa.
 */
@Controller('channels/:id/templates')
export class TemplatesController {
  constructor(@Inject(TemplatesService) private readonly templates: TemplatesService) {}

  @RequirePermission('channels.manage')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Param('id', idParam) id: string) {
    return this.templates.list(id);
  }

  /** Crea una plantilla en esa conexión y la manda a revisión de Meta (ADR-82, 82.4a). */
  @RequirePermission('channels.manage')
  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Param('id', idParam) id: string, @Body(new ZodValidationPipe(createTemplateSchema)) dto: CreateTemplateDto) {
    return this.templates.create(id, dto);
  }

  /** Elige el archivo de la biblioteca que se propone al enviar una plantilla con imagen, video o documento en el encabezado (ADR-86). */
  @RequirePermission('channels.manage')
  @Put(':templateId/media')
  @Header('Cache-Control', 'no-store')
  setMedia(@Param('id', idParam) id: string, @Param('templateId', idParam) templateId: string, @Body(new ZodValidationPipe(setTemplateMediaSchema)) dto: SetTemplateMediaDto) {
    return this.templates.setDefaultMedia(id, templateId, dto.asset_id);
  }

  /** Quita el archivo por defecto: quien envía la plantilla deberá elegir uno. */
  @RequirePermission('channels.manage')
  @Delete(':templateId/media')
  @Header('Cache-Control', 'no-store')
  clearMedia(@Param('id', idParam) id: string, @Param('templateId', idParam) templateId: string) {
    return this.templates.clearDefaultMedia(id, templateId);
  }

  /** Vuelve a pedirle a Meta las plantillas de la conexión. */
  @RequirePermission('channels.manage')
  @Post('sync')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  sync(@Param('id', idParam) id: string) {
    return this.templates.sync(id);
  }
}

/** El panel de plantillas (82.4a): las conexiones de WhatsApp que pueden tenerlas. */
@Controller('whatsapp-templates')
export class TemplateChannelsController {
  constructor(@Inject(TemplatesService) private readonly templates: TemplatesService) {}

  @RequirePermission('channels.manage')
  @Get('channels')
  @Header('Cache-Control', 'no-store')
  channels() {
    return this.templates.channels();
  }
}
