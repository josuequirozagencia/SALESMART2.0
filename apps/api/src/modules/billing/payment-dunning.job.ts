import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { AttributionEndpointsService } from '../organizations';
import { PaymentDunningService } from './payment-dunning.service';
import { SubscriptionCancelService } from './subscription-cancel.service';

/** Cada 10 minutos: reintenta detener las suscripciones reemplazadas, pone al día el cobro pendiente de cada empresa y manda los avisos de pago fallido que toquen (ADR-103). Un fallo en una empresa no frena a las demás. */
@Injectable()
export class PaymentDunningJob implements ScheduledJob {
  readonly name = 'payment-dunning';
  readonly intervalMs = 10 * 60_000;

  constructor(
    @Inject(PaymentDunningService) private readonly dunning: PaymentDunningService,
    @Inject(SubscriptionCancelService) private readonly cancels: SubscriptionCancelService,
    @Inject(AttributionEndpointsService) private readonly orgs: AttributionEndpointsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async run(now: Date): Promise<number> {
    let done = 0;
    for (const organizationId of await this.orgs.activeClientOrgIds()) {
      try {
        done += await TenantContext.run({ organizationId }, async () => {
          const stopped = await this.cancels.runDue(now);
          const changed = await this.dunning.sync(now);
          return stopped + (changed ? 1 : 0) + (await this.dunning.notices(now));
        });
      } catch (e) {
        this.log.warn({ organization_id: organizationId, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo revisar el cobro pendiente de una empresa');
      }
    }
    return done;
  }
}
