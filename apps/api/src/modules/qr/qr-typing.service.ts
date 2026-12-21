import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { channelAccounts, contactPhones, conversationParticipants, conversations, Database, qrAccounts } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { TenantContext } from '../../tenant';
import { OrgMembersService } from '../organizations';
import { RealtimeService, TypingBus, type TypingEvent } from '../realtime';
import { QrConnectionsService } from './qr-connections.service';

/** No se vuelve a avisar «escribiendo» a la misma conversación antes de esto (el navegador ya manda uno cada pocos segundos mientras la persona escribe; esto solo evita llamar a WhatsApp de más). */
const RESEND_COMPOSING_MS = 6_000;

/**
 * Manda el indicador de escribiendo a WhatsApp cuando una persona escribe en el redactor (v34), hoy solo por WhatsApp por QR (Evolution o WAHA). Se suscribe a `TypingBus` al arrancar: así
 * `realtime` no conoce nada de canales. Mejor esfuerzo en todo sentido — valida que la persona pueda ver la conversación, pero nunca lanza ni bloquea el tiempo real; un fallo del lado de
 * WhatsApp solo se registra.
 */
@Injectable()
export class QrTypingService implements OnModuleInit {
  private readonly lastSent = new Map<string, { composing: boolean; at: number }>();

  constructor(
    @Inject(TypingBus) private readonly bus: TypingBus,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(Database) private readonly db: Database,
    @Inject(QrConnectionsService) private readonly connections: QrConnectionsService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  onModuleInit(): void {
    this.bus.subscribe((e) => void this.onClientTyping(e));
  }

  private async onClientTyping(e: TypingEvent): Promise<void> {
    try {
      await TenantContext.run({ organizationId: e.organizationId }, () => this.send(e));
    } catch (err) {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'no se pudo mandar el indicador de escribiendo');
    }
  }

  private async send(e: TypingEvent): Promise<void> {
    const key = `${e.organizationId}:${e.conversationId}`;
    const prev = this.lastSent.get(key);
    if (e.composing && prev && prev.composing && Date.now() - prev.at < RESEND_COMPOSING_MS) return;
    if (this.lastSent.size > 5_000) this.lastSent.clear(); // tope simple: una conversación que vuelva a escribir después solo vuelve a llamar a WhatsApp, nada se rompe

    const [row] = await this.db.withTenant((tx) =>
      tx
        .select({
          peerId: conversations.peerId,
          contactId: conversations.contactId,
          ownerId: conversations.ownerId,
          status: channelAccounts.status,
          deletedAt: channelAccounts.deletedAt,
          provider: channelAccounts.provider,
          instance: qrAccounts.instanceName,
        })
        .from(conversations)
        .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, conversations.organizationId), eq(channelAccounts.id, conversations.channelAccountId)))
        .leftJoin(qrAccounts, and(eq(qrAccounts.organizationId, channelAccounts.organizationId), eq(qrAccounts.channelAccountId, channelAccounts.id)))
        .where(eq(conversations.id, e.conversationId))
        .limit(1),
    );
    if (!row || row.deletedAt !== null || row.status !== 'active' || !row.instance) return;
    if (row.provider !== 'evolution' && row.provider !== 'waha') return; // v34: solo WhatsApp por QR por ahora

    if (row.ownerId !== e.userId) {
      const isParticipant = await this.db.withTenant((tx) =>
        tx
          .select({ id: conversationParticipants.userId })
          .from(conversationParticipants)
          .where(and(eq(conversationParticipants.conversationId, e.conversationId), eq(conversationParticipants.userId, e.userId), isNull(conversationParticipants.revokedAt)))
          .limit(1),
      );
      if (isParticipant.length === 0) {
        const canAll = (await this.members.withPermission('inbox.view_all')).includes(e.userId);
        if (!canAll) return; // ni dueño, ni colaborador vigente, ni «ve todo»: no se le hace de cuenta que escribe
      }
    }

    // ADR-73: un `…@lid` no es un teléfono; se usa el del contacto si ya se conoce, igual que al enviar un mensaje
    const peer = String(row.peerId ?? '');
    const isLid = /@lid$/.test(peer);
    let to = isLid ? '' : peer.replace(/@.*$/, '').replace(/:\d+$/, '').replace(/\D/g, '');
    if (to === '') {
      const [p] = await this.db.withTenant((tx) => tx.select({ e164: contactPhones.e164 }).from(contactPhones).where(and(eq(contactPhones.contactId, row.contactId), isNull(contactPhones.deletedAt), eq(contactPhones.isPrimary, true))).limit(1));
      to = p ? p.e164.replace(/^\+/, '') : '';
    }
    if (to === '') return;

    const creds = await this.connections.credentials(row.provider);
    if (!creds) return;
    const adapter = this.connections.adapter(row.provider);
    if (!adapter.setPresence) return;
    this.lastSent.set(key, { composing: e.composing, at: Date.now() });
    await adapter.setPresence(creds, row.instance, { to, state: e.composing ? 'composing' : 'paused' }).catch((err: unknown) => {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'WhatsApp por QR rechazó el indicador de escribiendo');
    });
  }
}
