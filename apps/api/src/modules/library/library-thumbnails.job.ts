import { Inject, Injectable } from '@nestjs/common';
import type { ScheduledJob } from '../../jobs/scheduled-job';
import { TenantContext } from '../../tenant';
import { OrgDirectoryService } from '../organizations';
import { LibraryThumbnailsService } from './library-thumbnails.service';

/** Tarea periódica de las miniaturas de la Biblioteca (ADR-75, enmienda): recorre las empresas cliente y genera, por empresa y bajo SU contexto, unas pocas miniaturas pendientes. */
@Injectable()
export class LibraryThumbnailsJob implements ScheduledJob {
  readonly name = 'library-thumbnails';
  readonly intervalMs = 15_000;

  constructor(
    @Inject(LibraryThumbnailsService) private readonly thumbs: LibraryThumbnailsService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
  ) {}

  async run(now: Date): Promise<number> {
    let touched = 0;
    for (const organizationId of await this.directory.clientOrganizationIds()) {
      touched += await TenantContext.run({ organizationId }, () => this.thumbs.runDue(now));
    }
    return touched;
  }
}
