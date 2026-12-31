import { Controller, Get, Header, Inject, Param, Req } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import { TenantContext } from '../../tenant';
import { JourneyService, type JourneyAccess } from './journey.service';

/** El recorrido de un contacto, del primer clic a la venta (ADR-107). Lo lee quien puede ver el contacto; las citas y las ventas, según sus propios permisos. */
@Controller('contacts')
export class JourneyController {
  constructor(@Inject(JourneyService) private readonly journey: JourneyService) {}

  @RequirePermission('contacts.read')
  @Get(':id/journey')
  @Header('Cache-Control', 'no-store')
  get(@Req() req: AuthedRequest, @Param('id', new ZodValidationPipe(z.uuid())) id: string) {
    const can = req.principal?.permissions;
    const access: JourneyAccess = {
      userId: TenantContext.current().userId ?? '',
      appointments: !can?.has('appointments.read') ? null : can.has('appointments.view_all') ? 'all' : 'own',
      sales: !can?.has('sales.read') ? null : can.has('sales.view_all') ? 'all' : 'own',
    };
    return this.journey.get({ viewAll: can?.has('contacts.view_all') === true }, access, id);
  }
}
