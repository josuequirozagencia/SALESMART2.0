import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, lte, lt, or } from 'drizzle-orm';
import { channelAccounts, conversations, Database, messageChanges, messages, qrAccounts, type TenantTx } from '../../db';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { isRetryableQr, QrConnectionsService, QrSessionError, type QrCredentials, type QrProviderName } from '../qr';
import { RealtimeService } from '../realtime';
import { assertCanReply, loadConversation, scopeOf, type InboxAccess, type InboxScope } from './inbox.access';
import { changeRefusal, DELETE_WINDOW_MS, EDIT_WINDOW_MS, isDeleted, remoteJidOf, type ChangeAction, type ChangeRefusal } from './message-change-rules';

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
const inProgress = (): ConflictError => new ConflictError('MESSAGE_CHANGE_IN_PROGRESS', 'Se está aplicando un cambio en este mensaje. Inténtalo de nuevo en unos segundos');

/** Primer reintento a los 10 s y luego cada vez más espaciado, hasta uno cada 5 minutos, mientras dure el plazo de WhatsApp. */
export const retryDelay = (attempts: number): number => Math.min(5 * 60_000, 10_000 * 2 ** Math.max(0, attempts - 1));
/** Con la sesión caída no se llama a WhatsApp: se vuelve a mirar pronto y no cuenta como intento. */
export const SESSION_WAIT_MS = 30_000;
/** Lo que dura reservado un cambio mientras la tarea habla con WhatsApp; si el proceso muere, otra pasada lo retoma. */
export const IN_FLIGHT_MS = 60_000;
const RETRY_BATCH = 20;

/** El cambio que espera (o que no se pudo) sobre un mensaje, como lo ve la pantalla. */
export interface PendingChangeView {
  action: ChangeAction;
  state: 'pending' | 'failed';
  /** El texto nuevo, solo al editar. */
  text: string | null;
  /** Solo si no se pudo: `expired` · `rejected` · `connection_removed`. */
  reason: string | null;
  expires_at: string;
  can_cancel: boolean;
}

type Change = typeof messageChanges.$inferSelect;
const ACTIVE = ['pending', 'failed'];

/** Los cambios sin resolver de esos mensajes (para el hilo). `writes`: quien consulta puede escribirle al cliente ahora. */
export async function changesFor(tx: TenantTx, messageIds: readonly string[], viewer: { userId: string; viewAll: boolean; canReply: boolean }): Promise<Map<string, PendingChangeView>> {
  const found = new Map<string, PendingChangeView>();
  if (messageIds.length === 0) return found;
  const rows = await tx.select().from(messageChanges).where(and(inArray(messageChanges.messageId, [...messageIds]), inArray(messageChanges.status, ACTIVE))).orderBy(asc(messageChanges.createdAt), asc(messageChanges.id));
  for (const r of rows) {
    found.set(r.messageId, {
      action: r.action as ChangeAction,
      state: r.status as 'pending' | 'failed',
      text: r.body,
      reason: r.status === 'failed' ? r.reason : null,
      expires_at: r.expiresAt.toISOString(),
      can_cancel: viewer.canReply && (r.requestedBy === viewer.userId || viewer.viewAll),
    });
  }
  return found;
}

interface Plan {
  readonly instance: string;
  readonly provider: QrProviderName;
  readonly open: boolean;
  readonly externalId: string;
  readonly remoteJid: string;
  readonly expiresAt: Date;
}

/**
 * Editar y eliminar para todos un mensaje que YA salió por WhatsApp por QR (menú de mensajes, Fase 4; ADR-84). Reglas:
 *  - Quién y hasta cuándo: `message-change-rules` (editar: solo quien lo escribió, texto, 15 min; eliminar: además quien ve todo, 2 días), y solo quien puede responder la conversación.
 *  - Primero WhatsApp, fuera de toda transacción; solo si acepta se anota en el mensaje.
 *  - Si WhatsApp no responde o la sesión está caída, el cambio queda PENDIENTE (`message_changes`) y la tarea `message-changes` lo reintenta hasta que vence el plazo. Un rechazo de plano falla
 *    la petición como cualquier error. Hay como mucho un cambio pendiente por mensaje: manda el último que se pidió. Eliminar reemplaza a una edición pendiente.
 *  - Nada se borra: la fila queda, con el texto anterior (`meta.edited.previous`) o la marca `meta.deleted`. La auditoría no lleva el texto.
 *  - Que WhatsApp acepte NO garantiza que el cliente deje de ver lo que ya leyó: la interfaz lo dice.
 */
@Injectable()
export class MessageChangesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QrConnectionsService) private readonly connections: QrConnectionsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  /** Repetir la misma edición no hace nada. `pending`: WhatsApp no respondió y se reintentará solo. */
  async edit(access: InboxAccess, conversationId: string, messageId: string, text: string): Promise<{ id: string; edited_at: string | null; pending: boolean }> {
    const scope = this.writer(access);
    const now = new Date();
    const found = await this.db.withTenant(async (tx) => {
      const m = await this.load(tx, scope, 'edit', conversationId, messageId, now);
      const waiting = await this.waitingFor(tx, messageId, now);
      if (waiting?.action === 'delete') throw new ConflictError('MESSAGE_DELETE_PENDING', 'Este mensaje está esperando para eliminarse. Cancela la eliminación si quieres editarlo');
      if (m.row.body === text) {
        // Volver al texto que ya tiene el cliente = abandonar la edición que esperaba
        await this.supersede(tx, conversationId, messageId, now);
        return { same: true as const, at: editedAt(m.row.meta) };
      }
      return { same: false as const, plan: await this.session(tx, 'edit', m) };
    });
    if (found.same) return { id: messageId, edited_at: found.at, pending: false };

    const { plan } = found;
    const waits = await this.tryNow(messageId, plan, (c) => this.connections.adapter(plan.provider).editText(c, plan.instance, { externalId: plan.externalId, remoteJid: plan.remoteJid, text }));
    if (waits) {
      await this.queue(conversationId, messageId, 'edit', text, scope.userId, plan, waits, now);
      return { id: messageId, edited_at: null, pending: true };
    }
    await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, conversationId, messageId);
      // Alguien lo eliminó mientras tanto: manda la eliminación
      if (!row || isDeleted(row.meta)) return;
      await this.supersede(tx, conversationId, messageId, now);
      await this.applyEdit(tx, conversationId, messageId, row, text, scope.userId, now);
    });
    return { id: messageId, edited_at: now.toISOString(), pending: false };
  }

  /** «Eliminar para todos». Repetirlo devuelve la misma fecha sin volver a llamar a WhatsApp. */
  async remove(access: InboxAccess, conversationId: string, messageId: string): Promise<{ id: string; deleted_at: string | null; pending: boolean }> {
    const scope = this.writer(access);
    const now = new Date();
    const found = await this.db.withTenant(async (tx) => {
      const m = await this.load(tx, scope, 'delete', conversationId, messageId, now);
      if (m.deletedAt) return { already: m.deletedAt };
      await this.waitingFor(tx, messageId, now);
      return { already: null, plan: await this.session(tx, 'delete', m) };
    });
    if (found.already !== null) return { id: messageId, deleted_at: found.already, pending: false };

    const { plan } = found;
    const waits = await this.tryNow(messageId, plan, (c) => this.connections.adapter(plan.provider).deleteForEveryone(c, plan.instance, { externalId: plan.externalId, remoteJid: plan.remoteJid }));
    if (waits) {
      await this.queue(conversationId, messageId, 'delete', null, scope.userId, plan, waits, now);
      return { id: messageId, deleted_at: null, pending: true };
    }
    const at = await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, conversationId, messageId);
      if (!row) throw new NotFoundError();
      await this.supersede(tx, conversationId, messageId, now);
      if (isDeleted(row.meta)) return deletedAt(row.meta)!;
      await this.applyDelete(tx, conversationId, messageId, row, scope.userId, now);
      return now.toISOString();
    });
    return { id: messageId, deleted_at: at, pending: false };
  }

  /** Cancela el cambio que espera, o quita el aviso de uno que no se pudo. Lo hace quien lo pidió o quien ve todo; sin nada que cancelar no es un error. */
  async cancel(access: InboxAccess, conversationId: string, messageId: string): Promise<{ id: string; cancelled: boolean }> {
    const scope = this.writer(access);
    const now = new Date();
    const cancelled = await this.db.withTenant(async (tx) => {
      await loadConversation(tx, scope, conversationId);
      if (!(await this.lock(tx, conversationId, messageId))) throw new NotFoundError();
      const rows = await tx.select().from(messageChanges).where(and(eq(messageChanges.messageId, messageId), inArray(messageChanges.status, ACTIVE))).for('update');
      if (rows.length === 0) return false;
      if (!scope.viewAll && rows.some((r) => r.requestedBy !== scope.userId)) throw new ForbiddenError('NOT_AUTHOR', 'Solo quien pidió el cambio, o un administrador, puede cancelarlo');
      if (rows.some((r) => inFlight(r, now))) throw inProgress();
      await this.supersede(tx, conversationId, messageId, now);
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_change_cancelled', newValue: { message_id: messageId }, source: 'manual' });
      this.announce(conversationId, messageId);
      return true;
    });
    return { id: messageId, cancelled };
  }

  /** Lo que ya toca reintentar de la empresa del contexto. La llama la tarea periódica. */
  async runDue(now: Date): Promise<number> {
    const claimed = await this.db.withTenant(async (tx) => {
      const rows = await tx
        .select()
        .from(messageChanges)
        .where(and(eq(messageChanges.status, 'pending'), lte(messageChanges.nextAttemptAt, now), or(isNull(messageChanges.inFlightUntil), lt(messageChanges.inFlightUntil, now))))
        .orderBy(asc(messageChanges.nextAttemptAt), asc(messageChanges.id))
        .limit(RETRY_BATCH)
        .for('update', { skipLocked: true });
      if (rows.length > 0) await tx.update(messageChanges).set({ inFlightUntil: new Date(now.getTime() + IN_FLIGHT_MS), updatedAt: now }).where(inArray(messageChanges.id, rows.map((r) => r.id)));
      return rows;
    });
    if (claimed.length === 0) return 0;
    for (const change of claimed) {
      try {
        await this.retry(change, now);
      } catch (e) {
        // La reserva vence sola y otra pasada lo retoma
        this.log.error({ change_id: change.id, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo reintentar el cambio de un mensaje');
      }
    }
    return claimed.length;
  }

  private async retry(change: Change, now: Date): Promise<void> {
    const found = await this.db.withTenant(async (tx) => {
      const [row] = await tx
        .select({ meta: messages.meta, externalId: messages.externalId, conversationDeletedAt: conversations.deletedAt, channelDeletedAt: channelAccounts.deletedAt, instance: qrAccounts.instanceName, state: qrAccounts.state, provider: channelAccounts.provider })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .innerJoin(channelAccounts, eq(channelAccounts.id, conversations.channelAccountId))
        .leftJoin(qrAccounts, eq(qrAccounts.channelAccountId, channelAccounts.id))
        .where(eq(messages.id, change.messageId))
        .limit(1);
      return row ?? null;
    });
    // La conversación se eliminó aquí, o el mensaje ya quedó eliminado: no hay nada más que hacer
    if (!found || found.conversationDeletedAt) return this.settle(change, 'cancelled', null, now);
    if (isDeleted(found.meta)) return this.settle(change, change.action === 'delete' ? 'done' : 'cancelled', null, now);
    if (now >= change.expiresAt) return this.settle(change, 'failed', 'expired', now);
    const remoteJid = remoteJidOf(found.meta);
    if (found.channelDeletedAt || !found.instance || !found.externalId || !remoteJid) return this.settle(change, 'failed', 'connection_removed', now);
    if ((found.provider !== 'evolution' && found.provider !== 'waha') || found.state !== 'open') return this.postpone(change, SESSION_WAIT_MS, change.attempts, now);
    const credentials = await this.connections.credentials(found.provider);
    if (!credentials) return this.postpone(change, SESSION_WAIT_MS, change.attempts, now);

    const target = { externalId: found.externalId, remoteJid };
    try {
      if (change.action === 'edit') await this.connections.adapter(found.provider).editText(credentials, found.instance, { ...target, text: change.body! });
      else await this.connections.adapter(found.provider).deleteForEveryone(credentials, found.instance, target);
    } catch (e) {
      const code = e instanceof QrSessionError ? e.code : 'unavailable';
      this.log.warn({ message_id: change.messageId, code, attempts: change.attempts + 1 }, 'cambio de un mensaje por WhatsApp por QR no salió');
      if (isRetryableQr(code)) return this.postpone(change, retryDelay(change.attempts + 1), change.attempts + 1, now);
      return this.settle(change, 'failed', 'rejected', now);
    }
    await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, change.conversationId, change.messageId);
      await tx.update(messageChanges).set({ status: 'done', attempts: change.attempts + 1, inFlightUntil: null, resolvedAt: now, updatedAt: now }).where(and(eq(messageChanges.id, change.id), eq(messageChanges.status, 'pending')));
      if (!row || isDeleted(row.meta)) return;
      if (change.action === 'edit') await this.applyEdit(tx, change.conversationId, change.messageId, row, change.body!, change.requestedBy, now, 'automation');
      else await this.applyDelete(tx, change.conversationId, change.messageId, row, change.requestedBy, now, 'automation');
    });
  }

  private async settle(change: Change, status: 'done' | 'failed' | 'cancelled', reason: string | null, now: Date): Promise<void> {
    await this.db.withTenant(async (tx) => {
      await tx.update(messageChanges).set({ status, reason, inFlightUntil: null, resolvedAt: now, updatedAt: now }).where(and(eq(messageChanges.id, change.id), eq(messageChanges.status, 'pending')));
      if (status === 'failed') await writeAudit(tx, { entityType: 'conversation', entityId: change.conversationId, field: 'message_change_failed', newValue: { message_id: change.messageId, action: change.action, reason }, source: 'automation' });
      this.announce(change.conversationId, change.messageId);
    });
  }

  /** Para más tarde, sin pasarse del plazo: así vence a su hora y se avisa enseguida. */
  private async postpone(change: Change, waitMs: number, attempts: number, now: Date): Promise<void> {
    const next = new Date(Math.min(now.getTime() + waitMs, change.expiresAt.getTime()));
    await this.db.withTenant((tx) => tx.update(messageChanges).set({ attempts, nextAttemptAt: next, inFlightUntil: null, updatedAt: now }).where(and(eq(messageChanges.id, change.id), eq(messageChanges.status, 'pending'))));
  }

  /** Intenta el cambio ahora. Devuelve `null` si WhatsApp lo aceptó, o por qué hay que esperar; un rechazo de plano falla la petición. */
  private async tryNow(messageId: string, plan: Plan, call: (c: QrCredentials) => Promise<void>): Promise<'session' | 'unavailable' | null> {
    if (!plan.open) return 'session';
    const credentials = await this.credentials(plan.provider);
    try {
      await call(credentials);
      return null;
    } catch (e) {
      const code = e instanceof QrSessionError ? e.code : 'unavailable';
      this.log.warn({ message_id: messageId, code }, 'cambio de un mensaje por WhatsApp por QR no salió');
      if (code === 'session_down') return 'session';
      if (isRetryableQr(code)) return 'unavailable';
      throw new ConflictError('MESSAGE_CHANGE_FAILED', PROVIDER_TEXT['rejected']);
    }
  }

  private async queue(conversationId: string, messageId: string, action: ChangeAction, text: string | null, userId: string, plan: Plan, why: 'session' | 'unavailable', now: Date): Promise<void> {
    await this.db.withTenant(async (tx) => {
      const row = await this.lock(tx, conversationId, messageId);
      if (!row || isDeleted(row.meta)) return;
      await this.supersede(tx, conversationId, messageId, now);
      const attempts = why === 'unavailable' ? 1 : 0;
      const wait = why === 'unavailable' ? retryDelay(1) : SESSION_WAIT_MS;
      await tx.insert(messageChanges).values({ conversationId, messageId, action, body: text, requestedBy: userId, attempts, nextAttemptAt: new Date(Math.min(now.getTime() + wait, plan.expiresAt.getTime())), expiresAt: plan.expiresAt, createdAt: now, updatedAt: now });
      await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_change_queued', newValue: { message_id: messageId, action }, source: 'manual' });
      this.announce(conversationId, messageId);
    });
  }

  /** El cambio que ya espera sobre este mensaje, si lo hay; mientras la tarea lo está aplicando no se puede pedir otro. */
  private async waitingFor(tx: TenantTx, messageId: string, now: Date): Promise<Change | null> {
    const [row] = await tx.select().from(messageChanges).where(and(eq(messageChanges.messageId, messageId), eq(messageChanges.status, 'pending'))).orderBy(desc(messageChanges.createdAt)).limit(1);
    if (row && inFlight(row, now)) throw inProgress();
    return row ?? null;
  }

  /** Lo que quedaba sin resolver de este mensaje deja de valer: manda lo último que pidió la persona. */
  private async supersede(tx: TenantTx, conversationId: string, messageId: string, now: Date): Promise<void> {
    const done = await tx
      .update(messageChanges)
      .set({ status: 'cancelled', inFlightUntil: null, resolvedAt: now, updatedAt: now })
      .where(and(eq(messageChanges.conversationId, conversationId), eq(messageChanges.messageId, messageId), inArray(messageChanges.status, ACTIVE)))
      .returning({ id: messageChanges.id });
    if (done.length > 0) this.announce(conversationId, messageId);
  }

  private async applyEdit(tx: TenantTx, conversationId: string, messageId: string, row: { body: string | null; meta: Record<string, unknown> }, text: string, userId: string, now: Date, source: 'manual' | 'automation' = 'manual'): Promise<void> {
    const prev = row.meta['edited'] as { previous?: unknown } | undefined;
    // El texto ORIGINAL se conserva aunque se edite varias veces (o el aviso de WhatsApp llegue antes)
    const previous = prev && 'previous' in prev ? prev.previous : row.body;
    await tx
      .update(messages)
      .set({ body: text, meta: { ...row.meta, edited: { at: now.toISOString(), hidden: false, previous, by: userId } } })
      .where(eq(messages.id, messageId));
    await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_edited', newValue: source === 'manual' ? { message_id: messageId } : { message_id: messageId, requested_by: userId }, source });
    this.announce(conversationId, messageId);
  }

  private async applyDelete(tx: TenantTx, conversationId: string, messageId: string, row: { meta: Record<string, unknown> }, userId: string, now: Date, source: 'manual' | 'automation' = 'manual'): Promise<void> {
    await tx
      .update(messages)
      .set({ meta: { ...row.meta, deleted: { at: now.toISOString(), by: userId } } })
      .where(eq(messages.id, messageId));
    await writeAudit(tx, { entityType: 'conversation', entityId: conversationId, field: 'message_deleted', newValue: source === 'manual' ? { message_id: messageId } : { message_id: messageId, requested_by: userId }, source });
    this.announce(conversationId, messageId);
  }

  private announce(conversationId: string, messageId: string): void {
    this.realtime?.touchHere(conversationId, { message: { id: messageId, kind: 'updated' } });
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

  private async session(tx: TenantTx, action: ChangeAction, m: { row: typeof messages.$inferSelect; channelAccountId: string }): Promise<Plan> {
    const [qr] = await tx.select({ instance: qrAccounts.instanceName, state: qrAccounts.state, provider: channelAccounts.provider }).from(qrAccounts).innerJoin(channelAccounts, eq(channelAccounts.id, qrAccounts.channelAccountId)).where(eq(qrAccounts.channelAccountId, m.channelAccountId)).limit(1);
    if (!qr) throw sessionDown();
    if (qr.provider !== 'evolution' && qr.provider !== 'waha') throw sessionDown();
    const expiresAt = new Date(m.row.dispatchedAt!.getTime() + (action === 'edit' ? EDIT_WINDOW_MS : DELETE_WINDOW_MS));
    return { instance: qr.instance, provider: qr.provider, open: qr.state === 'open', externalId: m.row.externalId!, remoteJid: remoteJidOf(m.row.meta)!, expiresAt };
  }

  private async credentials(provider: QrProviderName): Promise<QrCredentials> {
    const found = await this.connections.credentials(provider);
    if (!found) throw new ConflictError('QR_NOT_CONFIGURED', 'WhatsApp por QR no está configurado en la plataforma');
    return found;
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
const inFlight = (c: Change, now: Date): boolean => c.inFlightUntil !== null && c.inFlightUntil > now;
const editedAt = (meta: Record<string, unknown>): string | null => stampOf(meta, 'edited');
const deletedAt = (meta: Record<string, unknown>): string | null => stampOf(meta, 'deleted');
