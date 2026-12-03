import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { ChannelRoutesService } from '../organizations';
import { BsuidRecoveryService } from './bsuid-recovery.service';

/** Vueltas seguidas sin nada que recuperar tras las cuales la tarea queda quieta hasta el próximo arranque. Son varias para cubrir lo que la versión anterior alcance a descartar durante un despliegue. */
export const BSUID_RECOVERY_QUIET_RUNS = 3;

/** Tarea de una sola vez (ADR-81 #7): recorre las empresas con número conectado y recupera los mensajes sin teléfono que se habían descartado. Lo recuperado lo procesa la tarea de avisos de siempre. */
@Injectable()
export class BsuidRecoveryJob implements ScheduledJob {
  readonly name = 'bsuid-recovery';
  readonly intervalMs = 10 * 60_000;
  private quiet = 0;

  constructor(
    @Inject(ChannelRoutesService) private readonly routes: ChannelRoutesService,
    @Inject(BsuidRecoveryService) private readonly recovery: BsuidRecoveryService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async run(now: Date): Promise<number> {
    if (this.quiet >= BSUID_RECOVERY_QUIET_RUNS) return 0;
    let requeued = 0;
    for (const organizationId of await this.routes.organizationIds()) {
      requeued += await TenantContext.run({ organizationId }, async () => {
        const n = await this.recovery.run(now);
        if (n > 0) this.log.info({ requeued: n }, 'avisos con mensajes sin teléfono puestos de nuevo en la cola');
        return n;
      });
    }
    this.quiet = requeued === 0 ? this.quiet + 1 : 0;
    return requeued;
  }
}
