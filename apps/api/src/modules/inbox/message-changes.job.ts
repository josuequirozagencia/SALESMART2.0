import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import { TenantContext } from '../../tenant';
import { ChannelRoutesService } from '../organizations';
import { MessageChangesService } from './message-changes.service';

/** Reintenta las ediciones y eliminaciones que WhatsApp por QR no aceptó en el momento (ADR-84). Recorre las empresas con algún número conectado y trabaja cada una bajo SU contexto. */
@Injectable()
export class MessageChangesJob implements ScheduledJob {
  readonly name = 'message-changes';
  readonly intervalMs = 10_000;

  constructor(
    @Inject(MessageChangesService) private readonly changes: MessageChangesService,
    @Inject(ChannelRoutesService) private readonly routes: ChannelRoutesService,
  ) {}

  async run(now: Date): Promise<number> {
    let touched = 0;
    for (const organizationId of await this.routes.organizationIds()) touched += await TenantContext.run({ organizationId }, () => this.changes.runDue(now));
    return touched;
  }
}
