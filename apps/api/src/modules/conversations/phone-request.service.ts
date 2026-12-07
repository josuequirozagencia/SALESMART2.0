import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { channelAccounts, contactPhones, contactRequestSettings, conversations, Database, messages, type TenantTx } from '../../db';
import { ConflictError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';

/** El texto por omisión del pedido de teléfono. Sobre el mensaje WhatsApp muestra el botón nativo «Compartir contacto» (ADR-81, 81.2). */
export const DEFAULT_PHONE_REQUEST_TEXT = 'Para atenderte mejor, ¿puedes compartirnos tu número de teléfono? Toca el botón que aparece debajo de este mensaje.';
export const MAX_PHONE_REQUEST_TEXT = 500;

/** Un aviso que llega con más retraso que esto (p. ej. tras una caída del proceso) ya no dispara el pedido automático: el cliente escribió hace rato. */
const AUTO_REQUEST_MAX_AGE_MS = 60 * 60_000;

export interface PhoneRequestSettingsView {
  auto_enabled: boolean;
  /** El texto propio de la empresa; null = se usa el de siempre. */
  body: string | null;
  default_body: string;
  /** El texto que de verdad se enviará. */
  text: string;
}

export interface PhoneRequestInbound {
  conversationId: string;
  channelAccountId: string;
  contactId: string;
  /** El identificador con el que se le contesta (BSUID, si el cliente no compartió su teléfono). */
  peerId: string;
  receivedAt: Date;
  inboundAt: Date;
  now: Date;
}

/**
 * Pedir el teléfono a quien escribe por WhatsApp oficial con un nombre de usuario (ADR-81, 81.2). Dos caminos, ambos con el botón nativo «Compartir contacto»:
 *  - **Automático**: una sola vez por conversación, cuando el cliente escribe sin que tengamos su teléfono y la empresa no lo apagó. Es un mensaje `automation`: no es una respuesta humana, no detiene
 *    el SLA y no mueve la conversación.
 *  - **A mano**: la persona que atiende lo pide (lo arma `OutboundService`, que ya aplica permisos, ventana de 24 h y SLA); aquí solo se validan las condiciones y se toma el texto.
 * Corre dentro de la transacción de quien llama. El teléfono compartido se aprende en `ContactsService.learnSharedPhone`, nunca fusiona contactos.
 */
@Injectable()
export class PhoneRequestService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async getSettings(): Promise<PhoneRequestSettingsView> {
    return this.db.withTenant((tx) => this.settings(tx));
  }

  async saveSettings(input: { auto_enabled?: boolean | undefined; body?: string | null | undefined }): Promise<PhoneRequestSettingsView> {
    const c = TenantContext.current();
    return this.db.withTenant(async (tx) => {
      const [cur] = await tx.select().from(contactRequestSettings).limit(1);
      const next = { autoEnabled: input.auto_enabled ?? cur?.autoEnabled ?? true, body: input.body === undefined ? (cur?.body ?? null) : input.body };
      const now = new Date();
      const [row] = await tx
        .insert(contactRequestSettings)
        .values({ autoEnabled: next.autoEnabled, body: next.body, updatedBy: c.userId ?? null, updatedAt: now })
        .onConflictDoUpdate({ target: contactRequestSettings.organizationId, set: { autoEnabled: next.autoEnabled, body: next.body, updatedBy: c.userId ?? null, updatedAt: now } })
        .returning();
      // El texto no va a la auditoría (puede traer lo que la empresa quiera decir): solo si cambió y cuánto mide
      if (!cur || cur.autoEnabled !== next.autoEnabled) await writeAudit(tx, { entityType: 'contact_request_settings', entityId: row!.id, field: 'auto_enabled', oldValue: cur?.autoEnabled ?? true, newValue: next.autoEnabled });
      if ((cur?.body ?? null) !== next.body) await writeAudit(tx, { entityType: 'contact_request_settings', entityId: row!.id, field: 'body_length', oldValue: cur?.body?.length ?? null, newValue: next.body?.length ?? null });
      return this.view(next.autoEnabled, next.body);
    });
  }

  /** Lo que de verdad se enviaría (también lo usa la pantalla para mostrar la vista previa). */
  async settings(tx: TenantTx): Promise<PhoneRequestSettingsView> {
    const [cur] = await tx.select({ autoEnabled: contactRequestSettings.autoEnabled, body: contactRequestSettings.body }).from(contactRequestSettings).limit(1);
    return this.view(cur?.autoEnabled ?? true, cur?.body ?? null);
  }

  private view(autoEnabled: boolean, body: string | null): PhoneRequestSettingsView {
    return { auto_enabled: autoEnabled, body, default_body: DEFAULT_PHONE_REQUEST_TEXT, text: body ?? DEFAULT_PHONE_REQUEST_TEXT };
  }

  /**
   * Pedido AUTOMÁTICO tras un mensaje que entra de alguien sin teléfono. Devuelve true si dejó el mensaje en cola. Una sola vez por conversación: se «reclama» con un UPDATE condicionado, así que dos
   * avisos simultáneos no mandan dos pedidos.
   */
  async afterInbound(tx: TenantTx, p: PhoneRequestInbound): Promise<boolean> {
    if (p.now.getTime() - p.receivedAt.getTime() > AUTO_REQUEST_MAX_AGE_MS) return false;
    const cfg = await this.settings(tx);
    if (!cfg.auto_enabled) return false;
    const [channel] = await tx.select({ status: channelAccounts.status, deletedAt: channelAccounts.deletedAt, provider: channelAccounts.provider }).from(channelAccounts).where(eq(channelAccounts.id, p.channelAccountId)).limit(1);
    if (!channel || channel.deletedAt !== null || channel.status !== 'active' || channel.provider !== 'meta_cloud') return false;
    if (await this.hasPhone(tx, p.contactId)) return false;
    const sentAt = new Date(Math.max(p.now.getTime(), p.inboundAt.getTime() + 1));
    const claimed = await tx
      .update(conversations)
      .set({ phoneRequestedAt: sentAt })
      .where(and(eq(conversations.id, p.conversationId), isNull(conversations.phoneRequestedAt)))
      .returning({ id: conversations.id });
    if (claimed.length === 0) return false;
    await tx.insert(messages).values({
      conversationId: p.conversationId,
      channelAccountId: p.channelAccountId,
      direction: 'out',
      senderType: 'automation',
      kind: 'interactive',
      body: cfg.text,
      meta: { contact_request: true },
      status: 'queued',
      sentAt,
      attempts: 0,
      nextAttemptAt: p.now,
    });
    return true;
  }

  /**
   * Valida un pedido A MANO y devuelve el texto que se enviará. 409 si la conexión no es WhatsApp oficial o si el contacto ya tiene teléfono (no hay nada que pedir). Marca la conversación como «ya se
   * pidió» para que el automático no repita. La ventana de 24 h y los permisos los aplica quien arma el envío.
   */
  async prepareManual(tx: TenantTx, c: { id: string; contactId: string; channelAccountId: string }, now: Date): Promise<string> {
    const [channel] = await tx.select({ provider: channelAccounts.provider }).from(channelAccounts).where(eq(channelAccounts.id, c.channelAccountId)).limit(1);
    if (channel?.provider !== 'meta_cloud') throw new ConflictError('PHONE_REQUEST_UNSUPPORTED', 'Solo se puede pedir el teléfono en conversaciones de WhatsApp oficial');
    if (await this.hasPhone(tx, c.contactId)) throw new ConflictError('CONTACT_HAS_PHONE', 'Este contacto ya tiene un teléfono: no hace falta pedirlo');
    await tx.update(conversations).set({ phoneRequestedAt: now }).where(eq(conversations.id, c.id));
    return (await this.settings(tx)).text;
  }

  private async hasPhone(tx: TenantTx, contactId: string): Promise<boolean> {
    const [p] = await tx.select({ n: sql<number>`1` }).from(contactPhones).where(and(eq(contactPhones.contactId, contactId), isNull(contactPhones.deletedAt))).limit(1);
    return p !== undefined;
  }
}
