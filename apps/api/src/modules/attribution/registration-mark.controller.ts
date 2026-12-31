import { Controller, Delete, Header, HttpCode, Inject, Param, Put, Req } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import type { ContactScope } from '../contacts';
import { RegistrationMarkService } from './registration-mark.service';

const idParam = new ZodValidationPipe(z.uuid());
/** El alcance sale de los permisos VERIFICADOS del principal (igual que en contactos): sin `contacts.view_all` solo se tocan los contactos propios. */
const scopeOf = (req: AuthedRequest): ContactScope => ({ viewAll: req.principal?.permissions?.has('contacts.view_all') === true });

/** Colocar o quitar la etiqueta del sistema «Registro completado» de un contacto (ADR-107). Al colocarla sale CompleteRegistration a Meta si llenó un formulario. Mismo permiso y alcance que editar un contacto. */
@Controller('contacts')
export class RegistrationMarkController {
  constructor(@Inject(RegistrationMarkService) private readonly registration: RegistrationMarkService) {}

  @RequirePermission('contacts.write')
  @Put(':id/registration')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  mark(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.registration.set(scopeOf(req), id, true);
  }

  @RequirePermission('contacts.write')
  @Delete(':id/registration')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  unmark(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.registration.set(scopeOf(req), id, false);
  }
}
