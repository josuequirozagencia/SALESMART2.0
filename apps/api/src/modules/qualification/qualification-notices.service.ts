import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { contactQualifications, contacts, conversations, Database } from '../../db';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { humanOwner } from '../agent-seats';
import { NotificationsService } from '../notifications';
import { OrgMembersService } from '../organizations';
import { PushService } from '../push';
import { RealtimeService } from '../realtime';

/**
 * Aviso de «prospecto calificado por la IA» (ADR-102): campana, en vivo y push a quien atiende la conversación y, si no la lleva ninguna persona (sin asignar o con el agente de IA), a la
 * administración. Se llama DESPUÉS de confirmar la marca (quién administra se lee de identidad) y vuelve a leerla: si la acción se deshizo, no avisa. Mejor esfuerzo: nunca deshace la calificación.
 */
@Injectable()
export class QualificationNoticesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
    @Optional() @Inject(PushService) private readonly push?: PushService,
  ) {}

  async qualified(qualificationId: string): Promise<void> {
    try {
      const found = await this.db.withTenant(async (tx) => {
        const [q] = await tx
          .select({ conversationId: contactQualifications.conversationId, interest: contactQualifications.interest, contact: contacts.name, ownerId: conversations.ownerId })
          .from(contactQualifications)
          .innerJoin(contacts, and(eq(contacts.organizationId, contactQualifications.organizationId), eq(contacts.id, contactQualifications.contactId)))
          .innerJoin(conversations, and(eq(conversations.organizationId, contactQualifications.organizationId), eq(conversations.id, contactQualifications.conversationId)))
          .where(and(eq(contactQualifications.id, qualificationId), isNull(contactQualifications.removedAt), isNull(contacts.deletedAt)))
          .limit(1);
        return q ? { ...q, owner: await humanOwner(tx, q.ownerId) } : null;
      });
      if (!found?.conversationId) return;
      const conversationId = found.conversationId;
      const recipients = found.owner ? [found.owner] : (await this.members.assignable()).filter((p) => p.role === 'client_admin').map((p) => p.id);
      if (recipients.length === 0) return;
      const notices = await this.db.withTenant((tx) => this.notifications.recordQualified(tx, { conversationId, recipients }));
      if (notices.length === 0) return;
      this.realtime?.notify(TenantContext.current().organizationId, notices);
      await this.push?.notifyQualified(notices, { conversationId, contact: found.contact, interest: found.interest });
    } catch (e) {
      this.log.warn({ qualification_id: qualificationId, err: e instanceof Error ? e.name : 'Error' }, 'no se pudo avisar de un prospecto calificado');
    }
  }
}
