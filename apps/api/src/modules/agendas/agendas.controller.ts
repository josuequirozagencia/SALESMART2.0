import { Body, Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import {
  createAgendaSchema,
  createTypeSchema,
  listQuerySchema,
  updateAgendaSchema,
  updateTypeSchema,
  type CreateAgendaDto,
  type CreateTypeDto,
  type ListQuery,
  type UpdateAgendaDto,
  type UpdateTypeDto,
} from './agendas.dto';
import { AgendasService } from './agendas.service';

const idParam = new ZodValidationPipe(z.uuid());
const query = new ZodValidationPipe(listQuerySchema);

/** Agendas compartidas (V28, ADR-79). Verlas basta con poder ver citas; crearlas y editarlas es del administrador (`agendas.manage`). */
@Controller('agendas')
export class AgendasController {
  constructor(@Inject(AgendasService) private readonly agendas: AgendasService) {}

  @RequirePermission('appointments.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query(query) q: ListQuery) {
    return this.agendas.listAgendas(q.include_archived !== undefined);
  }

  @RequirePermission('agendas.manage')
  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  create(@Body(new ZodValidationPipe(createAgendaSchema)) b: CreateAgendaDto) {
    return this.agendas.createAgenda(b);
  }

  @RequirePermission('agendas.manage')
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(@Param('id', idParam) id: string, @Body(new ZodValidationPipe(updateAgendaSchema)) b: UpdateAgendaDto) {
    return this.agendas.updateAgenda(id, b);
  }

  @RequirePermission('agendas.manage')
  @Post(':id/archive')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  archive(@Param('id', idParam) id: string) {
    return this.agendas.archiveAgenda(id);
  }

  @RequirePermission('agendas.manage')
  @Post(':id/restore')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  restore(@Param('id', idParam) id: string) {
    return this.agendas.restoreAgenda(id);
  }
}

/** Tipos de cita (V28, ADR-79): cómo es cada cita, qué mensajes salen y qué puede hacer la IA con ella. */
@Controller('appointment-types')
export class AppointmentTypesController {
  constructor(@Inject(AgendasService) private readonly agendas: AgendasService) {}

  @RequirePermission('appointments.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query(query) q: ListQuery) {
    return this.agendas.listTypes(q.include_archived !== undefined);
  }

  @RequirePermission('agendas.manage')
  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  create(@Body(new ZodValidationPipe(createTypeSchema)) b: CreateTypeDto) {
    return this.agendas.createType(b);
  }

  @RequirePermission('agendas.manage')
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(@Param('id', idParam) id: string, @Body(new ZodValidationPipe(updateTypeSchema)) b: UpdateTypeDto) {
    return this.agendas.updateType(id, b);
  }

  @RequirePermission('agendas.manage')
  @Post(':id/archive')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  archive(@Param('id', idParam) id: string) {
    return this.agendas.archiveType(id);
  }

  @RequirePermission('agendas.manage')
  @Post(':id/restore')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  restore(@Param('id', idParam) id: string) {
    return this.agendas.restoreType(id);
  }
}
