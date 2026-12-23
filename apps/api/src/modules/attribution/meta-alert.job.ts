import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { AttributionEndpointsService } from '../organizations';
import { CapiSenderService } from './capi-sender.service';
import { MetaAlertService } from './meta-alert.service';

/** Mira cada 10 minutos si alguna empresa tiene eventos a Meta sin salir y avisa a quien la administra. Un fallo en una empresa no frena a las demás. */
@Injectable()
export class MetaAlertJob implements ScheduledJob {
  readonly name = 'meta-events-alert';
  readonly intervalMs = 10 * 60_000;

  constructor(
    @Inject(MetaAlertService) private readonly alerts: MetaAlertService,
    @Inject(CapiSenderService) private readonly sender: CapiSenderService,
    @Inject(AttributionEndpointsService) private readonly orgs: AttributionEndpointsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async run(now: Date): Promise<number> {
    // Sin proveedor de envío en el servidor no hay nada que salga: no es un problema de la empresa
    if (!this.sender.enabled) return 0;
    let created = 0;
    for (const organizationId of await this.orgs.activeClientOrgIds()) {
      try {
        created += await TenantContext.run({ organizationId }, () => this.alerts.alertPass(now));
      } catch (e) {
        this.log.warn({ organization_id: organizationId, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudieron revisar los eventos a Meta de una empresa');
      }
    }
    return created;
  }
}
