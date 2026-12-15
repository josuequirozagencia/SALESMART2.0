import { Inject, Injectable, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, count, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { conversations, Database, heldMessages, sendPreferences, type TenantTx } from '../../db';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { OrgDirectoryService, OrgMembersService } from '../organizations';
import { RealtimeService } from '../realtime';
import { loadConversation, scopeOf, type InboxAccess, type InboxScope } from './inbox.access';
import type { ReplyDto } from './inbox.dto';
import type { MessageView } from './inbox.views';
import { OutboundDispatcher } from './outbound-dispatcher.service';
import { OutboundService } from './outbound.service';

/** Las ventanas que se pueden elegir, en segundos (0 = apagada: el mensaje sale al instante, como siempre). */
export const SEND_DELAYS = [0, 10, 30, 60] as const;
export type SendDelay = (typeof SEND_DELAYS)[number];
export const MAX_HELD_PER_CONVERSATION = 10;
/** Una edición abandonada no sale sola: a los 5 minutos queda «sin enviar» para que la persona decida. */
export const EDIT_ABANDON_MS = 5 * 60_000;
/** Si el servidor estuvo detenido y la cuenta venció hace más de esto, no sale tarde y sin avisar: queda «sin enviar». */
export const LATE_GIVE_UP_MS = 10 * 60_000;
const TICK_MS = 500;
const RELEASE_BATCH = 50;
const OPEN_STATES = ['waiting', 'editing', 'unsent'] as const;

type Row = typeof heldMessages.$inferSelect;

export interface HeldView {
  /** Distingue la respuesta de «enviar» cuando el mensaje quedó en espera de la de un mensaje ya creado. */
  held: true;
  id: string;
  text: string;
  reply_to_message_id: string | null;
  status: 'waiting' | 'editing' | 'unsent' | 'sent' | 'discarded';
  /** Por qué no salió (código; la interfaz lo redacta). */
  reason: string | null;
  send_after: string;
  /** Segundos que faltan según el servidor (el reloj del aparato puede estar mal). */
  seconds_left: number;
  delay_seconds: number;
  /** El mensaje en que se convirtió. */
  message_id: string | null;
  mine: boolean;
}

/** Lo que se lee de identidad ANTES de la transacción para poder soltar en nombre de cada autor. */
export interface ReleaseContext {
  roles: ReadonlyMap<string, string>;
  timeZone: string;
}

const REASON_BY_CODE: Record<string, string> = {
  CONVERSATION_CLOSED: 'conversation_closed',
  CONVERSATION_UNASSIGNED: 'conversation_changed',
  CONVERSATION_NOT_ACCEPTED: 'conversation_changed',
  NOT_OWNER: 'conversation_changed',
  NOT_FOUND: 'conversation_changed',
  WINDOW_CLOSED: 'window_closed',
  CHANNEL_DISABLED: 'channel_unavailable',
  REPLY_TARGET_NOT_SENT: 'error',
};

/**
 * Ventana para editar antes de enviar (ADR-83). Con la ventana encendida, lo que la persona envía queda EN ESPERA (no es un mensaje todavía) y sale solo al vencer la cuenta; mientras tanto
 * puede editarlo o deshacerlo. Las reglas de responder se comprueban al dejarlo y otra vez al salir: si ya no se puede, no sale y se ve como «no salió» con el motivo. La salida la dispara un
 * temporizador del propio servidor y, tras un reinicio, la tarea periódica `held-messages`. El texto es dato personal: no va a logs ni a la auditoría.
 */
@Injectable()
export class HeldMessagesService implements OnModuleInit, OnModuleDestroy {
  /** Lo que este proceso sabe que está por vencer (id → empresa y hora). Se pierde al reiniciar: para eso está la tarea. */
  private readonly due = new Map<string, { organizationId: string; at: number }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(OutboundService) private readonly outbound: OutboundService,
    @Inject(OutboundDispatcher) private readonly dispatcher: OutboundDispatcher,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Optional() @Inject(RealtimeService) private readonly realtime?: RealtimeService,
  ) {}

  /** El temporizador se crea al arrancar, fuera de cualquier petición: así no hereda el contexto de ninguna empresa. */
  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.due.clear();
  }

  async preference(access: InboxAccess): Promise<{ seconds: SendDelay }> {
    const scope = scopeOf(access);
    return { seconds: await this.db.withTenant((tx) => this.delayOf(tx, scope.userId)) };
  }

  async setPreference(access: InboxAccess, seconds: SendDelay): Promise<{ seconds: SendDelay }> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    await this.db.withTenant((tx) =>
      tx
        .insert(sendPreferences)
        .values({ userId: scope.userId, delaySeconds: seconds })
        .onConflictDoUpdate({ target: [sendPreferences.organizationId, sendPreferences.userId], set: { delaySeconds: seconds, updatedAt: new Date() } }),
    );
    return { seconds };
  }

  /**
   * Responder: sin ventana, como siempre. Con ventana, queda en espera. Salen al instante igualmente GoHighLevel y quien no es del equipo de la empresa (acceso de soporte): al vencer no
   * habría en nombre de quién comprobar los permisos.
   */
  async reply(access: InboxAccess, conversationId: string, dto: ReplyDto): Promise<MessageView | HeldView> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const delay = await this.db.withTenant((tx) => this.delayOf(tx, scope.userId));
    if (delay === 0 || !(await this.members.canBeAssigned(scope.userId))) return this.outbound.reply(access, conversationId, dto);
    const now = new Date();
    const replyTo = dto.reply_to_message_id ?? null;
    const row = await this.db.withTenant(async (tx) => {
      const { provider } = await this.outbound.checkReply(tx, scope, conversationId, replyTo, now);
      if (provider === 'ghl') return null;
      const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(heldMessages).where(and(eq(heldMessages.conversationId, conversationId), inArray(heldMessages.status, ['waiting', 'editing'])));
      if (n >= MAX_HELD_PER_CONVERSATION) throw new ConflictError('HELD_LIMIT', `Hay ${MAX_HELD_PER_CONVERSATION} mensajes esperando en esta conversación: espera a que salgan o deshaz alguno`);
      const [created] = await tx
        .insert(heldMessages)
        .values({ conversationId, createdBy: scope.userId, body: dto.text, replyToMessageId: replyTo, delaySeconds: delay, sendAfter: new Date(now.getTime() + delay * 1000), createdAt: now, updatedAt: now })
        .returning();
      await writeAudit(tx, { entityType: 'held_message', entityId: created!.id, newValue: { conversation_id: conversationId, delay_seconds: delay }, source: 'manual' });
      this.announce(conversationId);
      return created!;
    });
    if (!row) return this.outbound.reply(access, conversationId, dto);
    this.arm(row);
    return this.view(row, scope, now);
  }

  /** Lo que está en espera o sin enviar. Cada quien ve lo suyo; quien ve todo, además, lo ajeno que quedó sin enviar (para poder descartarlo). */
  async list(access: InboxAccess, conversationId: string): Promise<{ items: HeldView[] }> {
    const scope = scopeOf(access);
    const rows = await this.db.withTenant(async (tx) => {
      await loadConversation(tx, scope, conversationId);
      const mine = eq(heldMessages.createdBy, scope.userId);
      return tx
        .select()
        .from(heldMessages)
        .where(and(eq(heldMessages.conversationId, conversationId), inArray(heldMessages.status, [...OPEN_STATES]), scope.viewAll ? or(mine, eq(heldMessages.status, 'unsent')) : mine))
        .orderBy(asc(heldMessages.createdAt), asc(heldMessages.id));
    });
    const now = new Date();
    return { items: rows.map((r) => this.view(r, scope, now)) };
  }

  /** Empezar a editar: la cuenta se detiene. */
  async startEdit(access: InboxAccess, conversationId: string, id: string): Promise<HeldView> {
    return this.change(access, conversationId, id, 'author', async (tx, cur, now) => {
      this.assertOpen(cur);
      return this.update(tx, id, { status: 'editing', reason: null, editStartedAt: now, updatedAt: now });
    });
  }

  /** Guardar el texto: la cuenta vuelve a empezar. */
  async save(access: InboxAccess, conversationId: string, id: string, text: string): Promise<HeldView> {
    const scope = scopeOf(access);
    const view = await this.change(access, conversationId, id, 'author', async (tx, cur, now) => {
      this.assertOpen(cur);
      await this.outbound.checkReply(tx, scope, conversationId, cur.replyToMessageId, now);
      const row = await this.update(tx, id, { body: text, status: 'waiting', reason: null, editStartedAt: null, sendAfter: new Date(now.getTime() + cur.delaySeconds * 1000), updatedAt: now });
      if (text !== cur.body) await writeAudit(tx, { entityType: 'held_message', entityId: id, field: 'body', newValue: { edited: true }, source: 'manual' });
      return row;
    });
    this.due.set(view.id, { organizationId: TenantContext.current().organizationId, at: Date.parse(view.send_after) });
    return view;
  }

  /** Deshacer el envío (o descartar lo que no salió). Devuelve el texto para que vuelva al redactor. Repetirlo no cambia nada. */
  async discard(access: InboxAccess, conversationId: string, id: string): Promise<HeldView> {
    return this.change(access, conversationId, id, 'author_or_all', async (tx, cur, now) => {
      if (cur.status === 'discarded') return cur;
      this.assertOpen(cur);
      const row = await this.update(tx, id, { status: 'discarded', reason: null, editStartedAt: null, resolvedAt: now, updatedAt: now });
      await writeAudit(tx, { entityType: 'held_message', entityId: id, field: 'status', oldValue: cur.status, newValue: 'discarded', source: 'manual' });
      return row;
    });
  }

  /** «Enviar ahora»: sale ya, con los permisos y reglas de este momento. */
  async sendNow(access: InboxAccess, conversationId: string, id: string): Promise<HeldView> {
    const scope = scopeOf(access);
    const timeZone = (await this.directory.current()).timeZone;
    const view = await this.change(access, conversationId, id, 'author', async (tx, cur, now) => {
      this.assertOpen(cur);
      const messageId = await this.outbound.enqueueHeld(tx, scope, conversationId, cur, now, timeZone);
      return this.update(tx, id, { status: 'sent', reason: null, editStartedAt: null, messageId, resolvedAt: now, updatedAt: now });
    });
    if (view.message_id) await this.dispatch([view.message_id]);
    return view;
  }

  /** Lo de identidad que hace falta para soltar dentro de una transacción de negocio (se lee ANTES de abrirla). */
  async releaseContext(): Promise<ReleaseContext> {
    const [people, dir] = await Promise.all([this.members.assignable(), this.directory.current()]);
    return { roles: new Map(people.map((p) => [p.id, p.role])), timeZone: dir.timeZone };
  }

  /**
   * Antes de finalizar o transferir (dentro de su transacción): lo que estaba en su cuenta atrás sale en este momento; lo que se estaba editando queda sin enviar. Devuelve los mensajes creados,
   * que quien llama manda a enviar con `dispatch` después de confirmar.
   */
  async releaseForConversation(tx: TenantTx, conversationId: string, ctx: ReleaseContext, now: Date, why: 'conversation_closed' | 'conversation_changed'): Promise<string[]> {
    const rows = await tx.select().from(heldMessages).where(and(eq(heldMessages.conversationId, conversationId), inArray(heldMessages.status, ['waiting', 'editing']))).orderBy(asc(heldMessages.sendAfter), asc(heldMessages.id)).for('update');
    const sent: string[] = [];
    for (const row of rows) {
      if (row.status === 'editing') await this.leaveUnsent(tx, row, why, now);
      else {
        const messageId = await this.releaseRow(tx, row, ctx, now);
        if (messageId) sent.push(messageId);
      }
    }
    return sent;
  }

  /** La conversación se eliminó: lo que esperaba ya no tiene a dónde salir. */
  async discardForConversation(tx: TenantTx, conversationId: string, now: Date): Promise<void> {
    await tx.update(heldMessages).set({ status: 'discarded', reason: 'conversation_deleted', editStartedAt: null, resolvedAt: now, updatedAt: now }).where(and(eq(heldMessages.conversationId, conversationId), inArray(heldMessages.status, [...OPEN_STATES])));
  }

  /** Una pasada (bajo el TenantContext de la empresa): ediciones abandonadas, lo vencido hace demasiado y lo que ya toca. Devuelve cuántos resolvió. */
  async runDue(now: Date): Promise<number> {
    const isDue = or(and(eq(heldMessages.status, 'waiting'), sql`${heldMessages.sendAfter} <= ${now.toISOString()}::timestamptz`), and(eq(heldMessages.status, 'editing'), lt(heldMessages.editStartedAt, new Date(now.getTime() - EDIT_ABANDON_MS))));
    const pending = await this.db.withTenant((tx) =>
      tx.select({ conversationId: heldMessages.conversationId }).from(heldMessages).where(isDue).orderBy(asc(heldMessages.sendAfter), asc(heldMessages.id)).limit(RELEASE_BATCH),
    );
    if (pending.length === 0) return 0;
    const ctx = await this.releaseContext();
    const sent: string[] = [];
    let touched = 0;
    // Una transacción por conversación y con el mismo orden de bloqueo que deshacer, editar, finalizar y transferir (primero la conversación, luego sus filas): así no se cruzan
    for (const conversationId of new Set(pending.map((p) => p.conversationId))) {
      const out = await this.db.withTenant(async (tx) => {
        await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for('update');
        // Se vuelve a mirar con el bloqueo puesto: mientras se esperaba, pudo deshacerse o salir
        const rows = await tx.select().from(heldMessages).where(and(eq(heldMessages.conversationId, conversationId), isDue)).orderBy(asc(heldMessages.sendAfter), asc(heldMessages.id)).for('update');
        const released: string[] = [];
        for (const row of rows) {
          if (row.status === 'editing') await this.leaveUnsent(tx, row, 'edit_abandoned', now);
          else if (now.getTime() - row.sendAfter.getTime() > LATE_GIVE_UP_MS) await this.leaveUnsent(tx, row, 'late', now);
          else {
            const messageId = await this.releaseRow(tx, row, ctx, now);
            if (messageId) released.push(messageId);
          }
        }
        return { count: rows.length, released };
      });
      touched += out.count;
      sent.push(...out.released);
    }
    await this.dispatch(sent, now);
    return touched;
  }

  /** El envío al proveedor va fuera de la transacción; si falla, la tarea de envíos lo retoma. */
  async dispatch(messageIds: readonly string[], now: Date = new Date()): Promise<void> {
    for (const id of messageIds) {
      try {
        await this.dispatcher.dispatchOne(id, now);
      } catch (e) {
        this.log.error({ message_id: id, err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo intentar el envío de un mensaje en espera; lo retomará la tarea periódica');
      }
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.due.size === 0) return;
    const now = Date.now();
    const organizations = new Set<string>();
    for (const [id, d] of this.due) {
      if (d.at > now) continue;
      this.due.delete(id);
      organizations.add(d.organizationId);
    }
    if (organizations.size === 0) return;
    this.ticking = true;
    try {
      for (const organizationId of organizations) await TenantContext.run({ organizationId }, () => this.runDue(new Date()));
    } catch (e) {
      this.log.warn({ err: e instanceof Error ? e.name : 'desconocido' }, 'no se pudo soltar un mensaje en espera; lo retomará la tarea periódica');
    } finally {
      this.ticking = false;
    }
  }

  private arm(row: Row): void {
    this.due.set(row.id, { organizationId: TenantContext.current().organizationId, at: row.sendAfter.getTime() });
  }

  /** Suelta una fila en nombre de su autor, en su `SAVEPOINT`. Si ya no puede salir, queda sin enviar con el motivo. */
  private async releaseRow(tx: TenantTx, row: Row, ctx: ReleaseContext, now: Date): Promise<string | null> {
    const role = ctx.roles.get(row.createdBy);
    if (!role) {
      await this.leaveUnsent(tx, row, 'not_allowed', now);
      return null;
    }
    const scope: InboxScope = { userId: row.createdBy, canReply: true, viewAll: role === 'client_admin', canTransfer: false, canShare: false };
    await tx.execute(sql`SAVEPOINT held_one`);
    try {
      const messageId = await this.outbound.enqueueHeld(tx, scope, row.conversationId, row, now, ctx.timeZone);
      await tx.update(heldMessages).set({ status: 'sent', messageId, resolvedAt: now, updatedAt: now }).where(eq(heldMessages.id, row.id));
      await tx.execute(sql`RELEASE SAVEPOINT held_one`);
      this.announce(row.conversationId);
      return messageId;
    } catch (e) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT held_one`);
      const code = e instanceof AppError ? e.code : 'inesperado';
      await this.leaveUnsent(tx, row, REASON_BY_CODE[code] ?? 'error', now);
      this.log.warn({ held_id: row.id, code, err: e instanceof Error ? e.name : 'desconocido' }, 'un mensaje en espera no pudo salir');
      return null;
    }
  }

  private async leaveUnsent(tx: TenantTx, row: Row, reason: string, now: Date): Promise<void> {
    await tx.update(heldMessages).set({ status: 'unsent', reason, editStartedAt: null, updatedAt: now }).where(eq(heldMessages.id, row.id));
    this.announce(row.conversationId);
  }

  /** Cambiar una fila bajo bloqueo: primero la conversación (404 si no la ve), luego la fila. Editar, deshacer y la salida automática se ordenan por ese bloqueo. */
  private async change(access: InboxAccess, conversationId: string, id: string, who: 'author' | 'author_or_all', apply: (tx: TenantTx, cur: Row, now: Date) => Promise<Row>): Promise<HeldView> {
    const scope = scopeOf(access);
    if (!scope.canReply) throw new ForbiddenError();
    const now = new Date();
    const row = await this.db.withTenant(async (tx) => {
      await loadConversation(tx, scope, conversationId, true);
      const [cur] = await tx.select().from(heldMessages).where(and(eq(heldMessages.id, id), eq(heldMessages.conversationId, conversationId))).limit(1).for('update');
      // Lo ajeno que no se puede ver responde igual que lo que no existe
      if (!cur || (cur.createdBy !== scope.userId && !scope.viewAll)) throw new NotFoundError();
      if (cur.createdBy !== scope.userId && who === 'author') throw new ForbiddenError('HELD_NOT_YOURS', 'Solo quien lo escribió puede editarlo o enviarlo');
      const next = await apply(tx, cur, now);
      this.announce(conversationId);
      return next;
    });
    return this.view(row, scope, now);
  }

  private assertOpen(cur: Row): void {
    if (cur.status === 'sent') throw new ConflictError('HELD_ALREADY_SENT', 'Ese mensaje ya salió');
    if (cur.status === 'discarded') throw new ConflictError('HELD_NOT_PENDING', 'Ese mensaje ya se deshizo');
  }

  private async update(tx: TenantTx, id: string, values: Partial<Row>): Promise<Row> {
    const [row] = await tx.update(heldMessages).set(values).where(eq(heldMessages.id, id)).returning();
    return row!;
  }

  private async delayOf(tx: TenantTx, userId: string): Promise<SendDelay> {
    const [row] = await tx.select({ seconds: sendPreferences.delaySeconds }).from(sendPreferences).where(eq(sendPreferences.userId, userId)).limit(1);
    return (row?.seconds ?? 0) as SendDelay;
  }

  private announce(conversationId: string): void {
    this.realtime?.touchHere(conversationId, { scheduled: true });
  }

  private view(r: Row, scope: InboxScope, now: Date): HeldView {
    return {
      held: true,
      id: r.id,
      text: r.body,
      reply_to_message_id: r.replyToMessageId,
      status: r.status as HeldView['status'],
      reason: r.reason,
      send_after: r.sendAfter.toISOString(),
      seconds_left: r.status === 'waiting' ? Math.max(0, Math.ceil((r.sendAfter.getTime() - now.getTime()) / 1000)) : 0,
      delay_seconds: r.delaySeconds,
      message_id: r.messageId,
      mine: r.createdBy === scope.userId,
    };
  }
}
