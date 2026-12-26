import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Put, Req } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import type { ContactScope } from '../contacts';
import { markQualificationSchema, type MarkQualificationDto } from './qualification.dto';
import { QualificationService } from './qualification.service';

const idParam = new ZodValidationPipe(z.uuid());
/** El alcance sale de los permisos VERIFICADOS del principal (igual que en contactos): sin `contacts.view_all` solo se tocan los contactos propios. */
const scopeOf = (req: AuthedRequest): ContactScope => ({ viewAll: req.principal?.permissions?.has('contacts.view_all') === true });

/** La calificación de un contacto (ADR-102): verla, marcarla y quitarla. Mismos permisos y alcance que ver y editar el contacto. */
@Controller('contacts')
export class QualificationController {
  constructor(@Inject(QualificationService) private readonly qualification: QualificationService) {}

  @RequirePermission('contacts.read')
  @Get(':id/qualification')
  @Header('Cache-Control', 'no-store')
  get(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.qualification.get(scopeOf(req), id);
  }

  @RequirePermission('contacts.write')
  @Put(':id/qualification')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  mark(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(markQualificationSchema)) body: MarkQualificationDto) {
    return this.qualification.mark(scopeOf(req), id, body);
  }

  @RequirePermission('contacts.write')
  @Delete(':id/qualification')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  remove(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.qualification.remove(scopeOf(req), id);
  }
}
