import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { Database, messages, qrAccounts, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { QR_SESSION, QrConnectionsService, QrSessionError, type QrCredentials, type QrSessionProvider } from '../qr';
import { RealtimeService } from '../realtime';
import { assertCanReply, loadConversation, scopeOf, type InboxAccess, type InboxScope } from './inbox.access';
import { changeRefusal, isDeleted, remoteJidOf, type ChangeAction, type ChangeRefusal } from './message-change-rules';

const REFUSAL: Readonly<Record<Exclude<ChangeRefusal, 'not_author' | 'too_late' | 'kind'>, readonly [code: string, text: string]>> = {
  channel: ['MESSAGE_CHANGE_UNSUPPORTED', 'Por este canal no se puede cambiar un mensaje que ya salió'],
  not_ours: ['MESSAGE_CHANGE_UNSUPPORTED', 'Solo se pueden editar o eliminar los mensajes que una persona de tu equipo escribió en Sales Smart'],
  deleted: ['MESSAGE_DELETED', 'Este mensaje ya se eliminó'],
  not_sent: ['MESSAGE_NOT_SENT', 'Este mensaje todavía no ha salido'],
  unavailable: ['MESSAGE_CHANGE_UNAVAILABLE', 'Este mensaje no se puede cambiar: salió antes de que esta opción existiera'],
};

const PROVIDER_TEXT: Readonly<Record<string, string>> = {
  session_down: 'La sesión de WhatsApp por QR está caída: vuelve a escanear el QR en Configuración › Conexiones',
  unavailable: 'No pudimos comunicarnos con WhatsApp. Inténtalo de nuevo en unos minutos',
  rate_limited: 'WhatsApp limitó las peticiones de este número. Inténtalo de nuevo en unos minutos',
  rejected: 'WhatsApp no aceptó el cambio (el mensaje puede haber pasado su plazo o ya no existir)',
};

const sessionDown = (): ConflictError => new ConflictError('QR_SESSION_DOWN', PROVIDER_TEXT['session_down']);

interface Plan {
  readonly instance: string;
  readonly externalId: string;
  readonly remoteJid: string;
}

/**
 * Editar y eliminar para todos un mensaje que YA salió por WhatsApp por QR (menú de mensajes, Fase 4; ADR-84). Reglas:
 *  - Quién y hasta cuándo: `message-change-rules` (editar: solo quien lo escribió, texto, 15 min; eliminar: además quien ve todo, 2 días), y solo quien puede responder la conversación.
 *  - Primero WhatsApp, fuera de toda transacción; solo si acepta se anota aquí. Si falla, la petición falla y nada cambia (no hay cola ni reintentos).
 *  - Nada se borra: la fila queda, con el texto anterior (`meta.edited.previous`) o la marca `meta.deleted`. La auditoría no lleva el texto.
 *  - Que WhatsApp acepte NO garantiza que el cliente deje de ver lo que ya leyó: la interfaz lo dice.
 */
@Injectable()
export class MessageChangesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QR_SESSION) private readonly provider: QrSessionProvider,
    @Inject(QrConnectionsService) private readonly connections: QrConnectionsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  /** Repetir la misma edición no hace nada. */
  async edit(access: InboxAccess, conversationId: string, messageId: string, text: string): Promise<{ id: string; edited_at: string | null }> {
    const scope = this.writer(access);
    const now = new Date();
    const found = await this.db.withTenant(async (tx) => {
      const m = await this.load(tx, scope, 'edit', conversationId, messageId, now);
      if (m.row.body === text) return { same: true as const, at: editedAt(m.row.meta) };
      return { same: false as const, plan: await this.session(tx, m) };
    });
    if (found.same) return { id: messageId, edited_at: found.at };

    const credentials = await this.credentials();
    await this.atProvider(messageId, () => this.provider.editText(credentials, found.plan.instance, { externalId: found.plan.externalId, remoteJid: found.plan.remoteJid, text }));

    await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, conversationId, messageId);
      // Alguien lo eliminó mientras tanto: manda la eliminación
      if (!row || isDeleted(row.meta)) return;
      const prev = row.meta['edited'] as { previous?: unknown } | undefined;
      // El texto ORIGINAL se conserva aunque se edite varias veces (o el aviso de WhatsApp llegue antes)
      const previous = prev && 'previous' in prev ? prev.previous : row.body;
      await tx
        .update(messages)
        .set({ body: text, meta: { ...row.meta, edited: { at: now.toISOString(), hidden: false, previous, by: scope.userId } } })
        .where(eq(messages.id, messageId));
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_edited', newValue: { message_id: messageId }, source: 'manual' });
      this.realtime?.touchHere(conversationId, { message: { id: messageId, kind: 'updated' } });
    });
    return { id: messageId, edited_at: now.toISOString() };
  }

  /** «Eliminar para todos». Repetirlo devuelve la misma fecha sin volver a llamar a WhatsApp. */
  async remove(access: InboxAccess, conversationId: string, messageId: string): Promise<{ id: string; deleted_at: string }> {
    const scope = this.writer(access);
    const now = new Date();
    const found = await this.db.withTenant(async (tx) => {
      const m = await this.load(tx, scope, 'delete', conversationId, messageId, now);
      if (m.deletedAt) return { already: m.deletedAt };
      return { already: null, plan: await this.session(tx, m) };
    });
    if (found.already !== null) return { id: messageId, deleted_at: found.already };

    const credentials = await this.credentials();
    await this.atProvider(messageId, () => this.provider.deleteForEveryone(credentials, found.plan.instance, { externalId: found.plan.externalId, remoteJid: found.plan.remoteJid }));

    const at = await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, conversationId, messageId);
      if (!row) throw new NotFoundError();
      if (isDeleted(row.meta)) return deletedAt(row.meta)!;
      await tx
        .update(messages)
        .set({ meta: { ...row.meta, deleted: { at: now.toISOString(), by: scope.userId } } })
        .where(eq(messages.id, messageId));
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_deleted', newValue: { message_id: messageId }, source: 'manual' });
      this.realtime?.touchHere(conversationId, { message: { id: messageId, kind: 'updated' } });
      return now.toISOString();
    });
    return { id: messageId, deleted_at: at };
  }

  private writer(access: InboxAccess): InboxScope {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    return scope;
  }

  /** El mensaje, si la persona puede escribir en la conversación y las reglas lo permiten ahora. Eliminar algo ya eliminado no es un error. */
  private async load(tx: TenantTx, scope: InboxScope, action: ChangeAction, conversationId: string, messageId: string, now: Date) {
    const { c, channel, collab } = await loadConversation(tx, scope, conversationId);
    const [row] = await tx.select().from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId))).limit(1);
    if (!row) throw new NotFoundError();
    assertCanReply(scope, c, channel.state, collab, channel.provider);
    const refusal = changeRefusal(action, row, channel.provider, scope, now);
    if (refusal === 'deleted' && action === 'delete') return { row, channelAccountId: c.channelAccountId, deletedAt: deletedAt(row.meta) };
    if (refusal === 'not_author') throw new ForbiddenError('NOT_AUTHOR', action === 'edit' ? 'Solo quien escribió el mensaje puede editarlo' : 'Solo quien escribió el mensaje, o un administrador, puede eliminarlo');
    if (refusal === 'kind') throw new ConflictError('MESSAGE_CHANGE_UNSUPPORTED', action === 'edit' ? 'Solo se puede editar un mensaje de texto' : 'Este tipo de mensaje no se puede eliminar');
    if (refusal === 'too_late') throw new ConflictError(action === 'edit' ? 'EDIT_TOO_LATE' : 'DELETE_TOO_LATE', action === 'edit' ? 'WhatsApp solo deja editar durante los 15 minutos siguientes al envío' : 'WhatsApp solo deja eliminar para todos durante los 2 días siguientes al envío');
    if (refusal !== null) throw new ConflictError(...REFUSAL[refusal]);
    return { row, channelAccountId: c.channelAccountId, deletedAt: null };
  }

  private async session(tx: TenantTx, m: { row: typeof messages.$inferSelect; channelAccountId: string }): Promise<Plan> {
    const [qr] = await tx.select({ instance: qrAccounts.instanceName, state: qrAccounts.state }).from(qrAccounts).where(eq(qrAccounts.channelAccountId, m.channelAccountId)).limit(1);
    if (!qr || qr.state !== 'open') throw sessionDown();
    return { instance: qr.instance, externalId: m.row.externalId!, remoteJid: remoteJidOf(m.row.meta)! };
  }

  private async credentials(): Promise<QrCredentials> {
    const found = await this.connections.credentials();
    if (!found) throw new ConflictError('QR_NOT_CONFIGURED', 'WhatsApp por QR no está configurado en la plataforma');
    return found;
  }

  private async atProvider(messageId: string, call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (e) {
      const code = e instanceof QrSessionError ? e.code : 'unavailable';
      this.log.warn({ message_id: messageId, code }, 'cambio de un mensaje por WhatsApp por QR no salió');
      if (code === 'session_down') throw sessionDown();
      throw new ConflictError('MESSAGE_CHANGE_FAILED', PROVIDER_TEXT[code] ?? PROVIDER_TEXT['rejected']!);
    }
  }

  private async lock(tx: TenantTx, conversationId: string, messageId: string) {
    const [row] = await tx.select({ body: messages.body, meta: messages.meta }).from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId))).for('update').limit(1);
    return row ?? null;
  }
}

const stampOf = (meta: Record<string, unknown>, key: 'edited' | 'deleted'): string | null => {
  const v = meta[key] as { at?: unknown } | undefined;
  return typeof v?.at === 'string' ? v.at : null;
};
const editedAt = (meta: Record<string, unknown>): string | null => stampOf(meta, 'edited');
const deletedAt = (meta: Record<string, unknown>): string | null => stampOf(meta, 'deleted');
