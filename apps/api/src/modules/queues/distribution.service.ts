import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { conversations, queueDistributionState, queueMembers, queues, type TenantTx } from '../../db';
import { eligibleSeats, type SeatConversation } from '../agent-seats';
import { SlaService } from '../sla';
import { parseState, pickNext, type Candidate, type DistMode, type DistRules } from './distribution';
import { startOfLocalDay } from './local-day';
import type { Assignment, AssignmentContext } from './queues.types';

/** Conversaciones que cuentan como «abiertas» de un asesor (las que atiende ahora). */
export const OPEN_STATUSES = ['pending', 'working', 'waiting'] as const;

type QueueRow = typeof queues.$inferSelect;

export interface DistributionOptions {
  readonly contactOwnerId: string | null;
  readonly exclude?: ReadonlySet<string>;
  /** La conversación que se reparte: sin ella no entran los agentes de IA. */
  readonly conversation?: SeatConversation;
}

export interface MemberOverride {
  readonly userId: string;
  readonly weight: number;
}

/**
 * Reparto de una cola contra la base de datos (M5.3, ADR-07). Todo dentro de la transacción y el TenantContext de quien llama. El estado del reparto (a quién le
 * tocó, cuántas seguidas, créditos del ponderado) vive en `queue_distribution_state` y se lee con `FOR UPDATE`: dos repartos de la misma cola se hacen en fila.
 */
@Injectable()
export class DistributionService {
  constructor(@Inject(SlaService) private readonly sla: SlaService) {}

  /** Reglas de reparto de una cola. */
  rulesOf(q: Pick<QueueRow, 'mode' | 'batch' | 'dailyCap'>): DistRules {
    return { mode: q.mode as DistMode, batch: q.batch, dailyCap: q.dailyCap };
  }

  /**
   * A quién se le puede asignar en la cola, EN ORDEN ESTABLE (por alta en la cola y luego por id), con su peso y su carga. Solo cuenta quien está activo en la cola
   * y además puede recibir trabajo en la empresa. `members` sustituye lo guardado (simulación).
   */
  async candidates(tx: TenantTx, queueId: string, ctx: AssignmentContext, rules: DistRules, members?: readonly MemberOverride[], exclude?: ReadonlySet<string>, seats?: ReadonlySet<string>): Promise<Candidate[]> {
    const saved = await tx
      .select({ userId: queueMembers.userId, active: queueMembers.active, weight: queueMembers.weight, createdAt: queueMembers.createdAt })
      .from(queueMembers)
      .where(eq(queueMembers.queueId, queueId))
      .orderBy(asc(queueMembers.createdAt), asc(queueMembers.userId));
    const order = new Map(saved.map((r, i) => [r.userId, i]));
    const base: MemberOverride[] = members ? [...members] : saved.filter((r) => r.active).map((r) => ({ userId: r.userId, weight: r.weight }));
    const people = base
      .filter((m) => (ctx.assignable.has(m.userId) || seats?.has(m.userId) === true) && !exclude?.has(m.userId))
      // Los que ya estaban en la cola conservan su lugar; los nuevos van después, por id
      .sort((a, b) => (order.get(a.userId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.userId) ?? Number.MAX_SAFE_INTEGER) || a.userId.localeCompare(b.userId));
    if (people.length === 0) return [];
    // Quien tiene horario propio y ahora está fuera de él no recibe asignaciones nuevas (M10.4); la simulación con `members` también lo respeta
    const closed = await this.sla.closedUsers(tx, people.map((p) => p.userId), { now: ctx.hoursAt ?? ctx.now, timeZone: ctx.timeZone });
    const available = closed.size === 0 ? people : people.filter((p) => !closed.has(p.userId));
    if (available.length === 0) return [];
    const ids = available.map((p) => p.userId);

    const today = new Map<string, number>();
    if (rules.dailyCap > 0) {
      const since = startOfLocalDay(ctx.now, ctx.timeZone);
      const rows = await tx
        .select({ userId: conversations.ownerId, n: sql<number>`count(*)::int` })
        .from(conversations)
        // Solo cuenta lo que repartió el reparto automático: tomar o transferir a mano no consume el tope (ADR-50, M5.3/M5.5)
        .where(and(eq(conversations.queueId, queueId), inArray(conversations.ownerId, ids), eq(conversations.assignmentSource, 'distribution'), gte(conversations.assignedAt, since)))
        .groupBy(conversations.ownerId);
      for (const r of rows) if (r.userId) today.set(r.userId, r.n);
    }
    const open = new Map<string, number>();
    if (rules.mode === 'load') {
      const rows = await tx
        .select({ userId: conversations.ownerId, n: sql<number>`count(*)::int` })
        .from(conversations)
        .where(and(inArray(conversations.ownerId, ids), inArray(conversations.status, [...OPEN_STATUSES])))
        .groupBy(conversations.ownerId);
      for (const r of rows) if (r.userId) open.set(r.userId, r.n);
    }
    return available.map((p) => ({ userId: p.userId, weight: p.weight, todayCount: today.get(p.userId) ?? 0, openCount: open.get(p.userId) ?? 0 }));
  }

  /**
   * Elige al asesor de una cola para una conversación nueva y deja guardado el estado del reparto.
   *  - Reparto apagado → nadie (queda «sin asignar»).
   *  - «Solo contactos no asignados» y el contacto ya tiene dueño que puede recibir trabajo → va a él (cartera), sin tocar el reparto.
   *  - Si no, rotación / ponderado / carga entre los asesores activos de la cola, respetando el tope diario.
   *  - Con «respetar el horario» y la cola cerrada ahora (fuera de horario o feriado), nadie: el lead espera y se reparte al abrir (M5.5b).
   *  - `exclude`: personas a las que no se les asigna (la reasignación por falta de respuesta no vuelve a quien ya tuvo la conversación).
   */
  async assignFor(tx: TenantTx, queueId: string, ctx: AssignmentContext, opts: DistributionOptions): Promise<Assignment> {
    return this.choose(tx, queueId, ctx, opts, true);
  }

  /** Lo que haría {@link assignFor}, sin escribir ni gastar el turno (prueba en seco de una automatización). */
  async peekFor(tx: TenantTx, queueId: string, ctx: AssignmentContext, opts: DistributionOptions): Promise<Assignment> {
    return this.choose(tx, queueId, ctx, opts, false);
  }

  private async choose(tx: TenantTx, queueId: string, ctx: AssignmentContext, opts: DistributionOptions, commit: boolean): Promise<Assignment> {
    const [queue] = await tx.select().from(queues).where(and(eq(queues.id, queueId), isNull(queues.deletedAt))).limit(1);
    if (!queue || !queue.distributionOn) return { ownerId: null, reason: 'off' };
    if (queue.respectHours && !(await this.sla.isOpen(tx, queueId, { now: ctx.hoursAt ?? ctx.now, timeZone: ctx.timeZone }))) return { ownerId: null, reason: 'closed' };
    // Los agentes de IA solo entran cuando se reparte una conversación concreta (ADR-101): formularios, citas y simulaciones sin conversación son de personas
    const hoursAt = ctx.hoursAt ?? ctx.now;
    const seats = opts.conversation ? await eligibleSeats(tx, opts.conversation, { now: ctx.now, open: () => this.sla.isOpen(tx, queueId, { now: hoursAt, timeZone: ctx.timeZone }) }) : new Set<string>();
    if (queue.onlyUnassigned && opts.contactOwnerId !== null && (ctx.assignable.has(opts.contactOwnerId) || (seats.has(opts.contactOwnerId) && (await this.isMember(tx, queueId, opts.contactOwnerId)))) && !opts.exclude?.has(opts.contactOwnerId))
      return { ownerId: opts.contactOwnerId, reason: 'cartera', seat: seats.has(opts.contactOwnerId) };

    // El candado de la fila de estado serializa los repartos de ESTA cola
    if (commit) await tx.insert(queueDistributionState).values({ queueId }).onConflictDoNothing();
    const state = tx.select().from(queueDistributionState).where(eq(queueDistributionState.queueId, queueId)).limit(1);
    const [row] = commit ? await state.for('update') : await state;
    const rules = this.rulesOf(queue);
    const candidates = await this.candidates(tx, queueId, ctx, rules, undefined, opts.exclude, seats);
    const pick = pickNext(candidates, rules, parseState(row?.state));
    if (pick.userId === null) return { ownerId: null, reason: 'none_available' };
    if (commit) await tx.update(queueDistributionState).set({ state: { last: pick.state.last, streak: pick.state.streak, current: pick.state.current }, updatedAt: ctx.now }).where(eq(queueDistributionState.queueId, queueId));
    return { ownerId: pick.userId, reason: 'distributed', seat: seats.has(pick.userId) };
  }

  private async isMember(tx: TenantTx, queueId: string, userId: string): Promise<boolean> {
    const [m] = await tx.select({ userId: queueMembers.userId }).from(queueMembers).where(and(eq(queueMembers.queueId, queueId), eq(queueMembers.userId, userId), eq(queueMembers.active, true))).limit(1);
    return m !== undefined;
  }
}
