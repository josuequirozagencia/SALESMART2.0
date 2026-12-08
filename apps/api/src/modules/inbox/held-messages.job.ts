import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import { TenantContext } from '../../tenant';
import { ChannelRoutesService } from '../organizations';
import { HeldMessagesService } from './held-messages.service';

/**
 * Respaldo de la ventana para editar (ADR-83): suelta lo que el temporizador del proceso no soltó (un reinicio, varias instancias) y deja «sin enviar» las ediciones abandonadas. Recorre las
 * empresas con algún número conectado y trabaja cada una bajo SU contexto.
 */
@Injectable()
export class HeldMessagesJob implements ScheduledJob {
  readonly name = 'held-messages';
  readonly intervalMs = 5_000;

  constructor(
    @Inject(HeldMessagesService) private readonly held: HeldMessagesService,
    @Inject(ChannelRoutesService) private readonly routes: ChannelRoutesService,
  ) {}

  async run(now: Date): Promise<number> {
    let touched = 0;
    for (const organizationId of await this.routes.organizationIds()) touched += await TenantContext.run({ organizationId }, () => this.held.runDue(now));
    return touched;
  }
}
