import { Controller, Get, Header, Inject, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import { TenantContext } from '../../tenant';
import { FollowUpAnalyticsService } from './follow-up-analytics.service';

const instant = z.iso.datetime({ offset: true });
const summaryQuerySchema = z.object({ from: instant.optional(), to: instant.optional() }).strict();

/**
 * «Seguimientos del periodo» (ADR-87, Fase 6). Lectura con `analytics.view`: el asesor ve solo las conversaciones que atiende y, con `analytics.view_all`, toda la empresa.
 * `no-store`: son datos de clientes.
 */
@Controller('follow-ups')
export class FollowUpAnalyticsController {
  constructor(@Inject(FollowUpAnalyticsService) private readonly analytics: FollowUpAnalyticsService) {}

  @RequirePermission('analytics.view')
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  summary(@Req() req: AuthedRequest, @Query(new ZodValidationPipe(summaryQuerySchema)) q: z.infer<typeof summaryQuerySchema>) {
    return this.analytics.summary({ userId: TenantContext.current().userId ?? '', viewAll: req.principal?.permissions?.has('analytics.view_all') === true }, q);
  }
}
