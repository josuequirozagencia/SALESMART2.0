import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { assignDepartmentSchema, connectionMessagingSchema, createBranchSchema, updateBranchSchema, type AssignDepartmentDto, type ConnectionMessagingDto, type CreateBranchDto, type UpdateBranchDto } from './meta-branches.dto';
import { MetaAlertService } from './meta-alert.service';
import { MetaBranchesService } from './meta-branches.service';
import { eventsQuerySchema, messagingDatasetSchema, saveSettingsSchema, type EventsQuery, type MessagingDatasetDto, type SaveSettingsDto } from './meta-settings.dto';
import { MetaSettingsService } from './meta-settings.service';

/** Conexión de la empresa con la API de Conversiones de Meta y panel de eventos (M6.4, ADR-45/51). Solo quien administra integraciones; `no-store`: son credenciales y datos de clientes. */
@Controller('meta')
export class MetaSettingsController {
  constructor(
    @Inject(MetaSettingsService) private readonly meta: MetaSettingsService,
    @Inject(MetaBranchesService) private readonly branches: MetaBranchesService,
    @Inject(MetaAlertService) private readonly alerts: MetaAlertService,
  ) {}

  /** ¿Recibo el aviso de «eventos a Meta sin salir»? Es de cada persona. */
  @RequirePermission('integrations.manage')
  @Get('alert')
  @Header('Cache-Control', 'no-store')
  alertPreference() {
    return this.alerts.preference();
  }

  @RequirePermission('integrations.manage')
  @Put('alert')
  @Header('Cache-Control', 'no-store')
  setAlertPreference(@Body(new ZodValidationPipe(z.strictObject({ enabled: z.boolean() }))) b: { enabled: boolean }) {
    return this.alerts.setPreference(b.enabled);
  }

  /** Sucursales, departamentos y números con su mensajería: todo lo que pinta la pantalla (ADR-90). */
  @RequirePermission('integrations.manage')
  @Get('branches')
  @Header('Cache-Control', 'no-store')
  listBranches() {
    return this.branches.view();
  }

  @RequirePermission('integrations.manage')
  @Post('branches')
  @Header('Cache-Control', 'no-store')
  createBranch(@Body(new ZodValidationPipe(createBranchSchema)) b: CreateBranchDto) {
    return this.branches.create(b);
  }

  @RequirePermission('integrations.manage')
  @Patch('branches/:id')
  @Header('Cache-Control', 'no-store')
  updateBranch(@Param('id', new ZodValidationPipe(z.uuid())) id: string, @Body(new ZodValidationPipe(updateBranchSchema)) b: UpdateBranchDto) {
    return this.branches.update(id, b);
  }

  @RequirePermission('integrations.manage')
  @Post('branches/:id/test')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  testBranch(@Param('id', new ZodValidationPipe(z.uuid())) id: string) {
    return this.branches.test(id);
  }

  @RequirePermission('integrations.manage')
  @Put('departments/:id/branch')
  @Header('Cache-Control', 'no-store')
  assignDepartment(@Param('id', new ZodValidationPipe(z.uuid())) id: string, @Body(new ZodValidationPipe(assignDepartmentSchema)) b: AssignDepartmentDto) {
    return this.branches.assignDepartment(id, b.branch_id);
  }

  @RequirePermission('integrations.manage')
  @Put('connections/:id')
  @Header('Cache-Control', 'no-store')
  setMessaging(@Param('id', new ZodValidationPipe(z.uuid())) id: string, @Body(new ZodValidationPipe(connectionMessagingSchema)) b: ConnectionMessagingDto) {
    return this.branches.setMessaging(id, b);
  }

  @RequirePermission('integrations.manage')
  @Delete('connections/:id')
  @Header('Cache-Control', 'no-store')
  clearMessaging(@Param('id', new ZodValidationPipe(z.uuid())) id: string) {
    return this.branches.clearMessaging(id);
  }

  @RequirePermission('integrations.manage')
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings() {
    return this.meta.get();
  }

  @RequirePermission('integrations.manage')
  @Put('settings')
  @Header('Cache-Control', 'no-store')
  save(@Body(new ZodValidationPipe(saveSettingsSchema)) b: SaveSettingsDto) {
    return this.meta.save(b);
  }

  /** «Probar conexión»: vuelve a comprobar con Meta el dataset y el token guardados. */
  @RequirePermission('integrations.manage')
  @Post('settings/test')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  test() {
    return this.meta.test();
  }

  /** «Crear o recuperar el dataset de mensajes» de la cuenta de WhatsApp Business (V20): lo pide a Meta con el token guardado y lo guarda. */
  @RequirePermission('integrations.manage')
  @Post('messaging-dataset')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  messagingDataset(@Body(new ZodValidationPipe(messagingDatasetSchema)) b: MessagingDatasetDto) {
    return this.meta.ensureMessagingDataset(b.waba_id);
  }

  /** Vuelve a poner en cola los fallidos y bloqueados que aún acepta Meta; los de más de 7 días pasan a «vencido». */
  @RequirePermission('integrations.manage')
  @Post('events/retry-all')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retryAll() {
    return this.meta.retryAll();
  }

  @RequirePermission('integrations.manage')
  @Get('events')
  @Header('Cache-Control', 'no-store')
  events(@Query(new ZodValidationPipe(eventsQuerySchema)) q: EventsQuery) {
    return this.meta.events(q);
  }

  @RequirePermission('integrations.manage')
  @Post('events/:id/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Param('id', new ZodValidationPipe(z.uuid())) id: string) {
    return this.meta.retry(id);
  }
}
