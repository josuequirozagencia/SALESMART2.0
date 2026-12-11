import { Controller, Get, HttpCode, Inject, Param, Post, Header, Req } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import type { InboxAccess } from '../inbox';
import { FollowUpStateService } from './follow-up-state.service';

const idParam = new ZodValidationPipe(z.uuid());

/** Lo que la persona puede ver y hacer en la bandeja, sacado de sus permisos VERIFICADOS (nunca de la petición). */
const accessOf = (req: AuthedRequest): InboxAccess => ({
  viewAll: req.principal?.permissions?.has('inbox.view_all') === true,
  canReply: req.principal?.permissions?.has('inbox.reply') === true,
  canTransfer: req.principal?.permissions?.has('inbox.transfer') === true,
  canShare: req.principal?.permissions?.has('inbox.share') === true,
});

/**
 * El seguimiento con IA de UNA conversación (ADR-87). Ver exige `inbox.read` y poder abrir la conversación; activar, pausar, reanudar y cancelar, `inbox.reply` sobre ella (se reutiliza: es la misma
 * confianza que para escribirle al cliente). Una conversación que la persona no ve responde 404 igual que la inexistente. `no-store`: son datos de un cliente.
 */
@Controller('conversations')
export class FollowUpStateController {
  constructor(@Inject(FollowUpStateService) private readonly state: FollowUpStateService) {}

  @RequirePermission('inbox.read')
  @Get(':id/follow-up')
  @Header('Cache-Control', 'no-store')
  get(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.state.panel(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/follow-up')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  activate(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.state.activate(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/follow-up/pause')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  pause(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.state.pause(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/follow-up/resume')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  resume(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.state.resume(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/follow-up/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  cancel(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.state.cancel(accessOf(req), id);
  }
}
