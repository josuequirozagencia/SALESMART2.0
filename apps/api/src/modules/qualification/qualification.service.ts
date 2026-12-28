import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { agents, contactQualifications, contacts, Database, type TenantTx } from '../../db';
import { touchContacts } from '../../db/contact-touch';
import { ConflictError, NotFoundError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { seatName } from '../agent-seats';
import { writeAudit } from '../audit';
import { ContactsService, type ContactScope } from '../contacts';
import { DomainEventBus } from '../events';
import { OrgMembersService, pendingPerson } from '../organizations';
import type { MarkQualificationDto } from './qualification.dto';
import { QualificationNoticesService } from './qualification-notices.service';

/** Si una persona quita la marca, la IA no la vuelve a poner durante este tiempo. Una persona sí puede. */
export const AI_REMARK_BLOCK_DAYS = 30;

export interface QualificationView {
  interest: string;
  wants_schedule: boolean;
  wants_price: boolean;
  source: 'ai' | 'manual';
  /** La persona que la marcó (nulo si fue la IA). */
  by: { id: string; name: string } | null;
  /** El agente de IA que la marcó (nulo si fue una persona). */
  agent: { id: string; name: string } | null;
  conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface QualifiedByAi {
  status: 'created' | 'updated' | 'unchanged';
  interest: string;
  wantsSchedule: boolean;
  wantsPrice: boolean;
}

export type AiBlocked = 'unavailable' | 'opted_out' | 'removed_recently';

/**
 * Prospecto calificado (ADR-102): el cliente dijo qué área o producto le interesa y quiere saber horarios, precios o ambos. Hay UNA calificación vigente por contacto; marcar otra vez completa lo que
 * faltaba. A quien pidió no ser contactado no se le marca. Quitar no borra (queda el historial). Todo cambio se audita y mueve el «Actualizado» del contacto.
 */
@Injectable()
export class QualificationService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ContactsService) private readonly contactsSvc: ContactsService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(DomainEventBus) private readonly events: DomainEventBus,
    @Inject(QualificationNoticesService) private readonly notices: QualificationNoticesService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  // ------------------------------------------------------------------ personas (con su alcance: 404 uniforme si no ven el contacto)

  async get(scope: ContactScope, contactId: string): Promise<{ qualification: QualificationView | null }> {
    const view = await this.db.withTenant(async (tx) => {
      await this.contactsSvc.visibleContactIn(tx, scope, contactId);
      return this.viewIn(tx, contactId);
    });
    return this.members.hydrate({ qualification: view });
  }

  /** Marcar (o corregir): lo que escribe una persona reemplaza lo que había. */
  async mark(scope: ContactScope, contactId: string, dto: MarkQualificationDto, now = new Date()): Promise<{ qualification: QualificationView | null }> {
    const userId = TenantContext.current().userId ?? null;
    const view = await this.db.withTenant(async (tx) => {
      await this.contactsSvc.visibleContactIn(tx, scope, contactId);
      const consent = await this.lock(tx, contactId);
      if (consent === 'revoked') throw new ConflictError('CONTACT_OPTED_OUT', 'El contacto pidió no ser contactado: no se puede marcar como calificado');
      const cur = await this.live(tx, contactId);
      const next = { interest: dto.interest, wantsSchedule: dto.wants_schedule, wantsPrice: dto.wants_price };
      if (cur && cur.interest === next.interest && cur.wantsSchedule === next.wantsSchedule && cur.wantsPrice === next.wantsPrice) return this.viewIn(tx, contactId);
      if (cur) await tx.update(contactQualifications).set({ ...next, source: 'manual', markedBy: userId, agentId: null, updatedAt: now }).where(eq(contactQualifications.id, cur.id));
      const [created] = cur ? [] : await tx.insert(contactQualifications).values({ contactId, ...next, source: 'manual', markedBy: userId, createdAt: now, updatedAt: now }).returning({ id: contactQualifications.id });
      await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: 'qualification', oldValue: cur ? audited(cur) : null, newValue: audited(next), source: 'manual' });
      await touchContacts(tx, [contactId], now);
      if (created) await this.announce(tx, { contactId, qualificationId: created.id, by: 'manual', conversationId: null });
      return this.viewIn(tx, contactId);
    });
    return this.members.hydrate({ qualification: view });
  }

  async remove(scope: ContactScope, contactId: string, now = new Date()): Promise<{ qualification: null }> {
    const userId = TenantContext.current().userId ?? null;
    await this.db.withTenant(async (tx) => {
      await this.contactsSvc.visibleContactIn(tx, scope, contactId);
      await this.lock(tx, contactId);
      const cur = await this.live(tx, contactId);
      if (!cur) return;
      await tx.update(contactQualifications).set({ removedAt: now, removedBy: userId, updatedAt: now }).where(eq(contactQualifications.id, cur.id));
      await writeAudit(tx, { entityType: 'contact', entityId: contactId, field: 'qualification', oldValue: audited(cur), newValue: null, source: 'manual' });
      await touchContacts(tx, [contactId], now);
    });
    return { qualification: null };
  }

  // ------------------------------------------------------------------ agente de IA (el que llama ya sabe que puede hablar con este contacto)

  /** Por qué el agente no puede marcar ahora a este contacto; null = puede. */
  async aiBlockedIn(tx: TenantTx, contactId: string, now = new Date()): Promise<AiBlocked | null> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c) return 'unavailable';
    if (c.consent === 'revoked') return 'opted_out';
    if (await this.live(tx, contactId)) return null;
    const [removed] = await tx.select({ at: contactQualifications.removedAt }).from(contactQualifications).where(and(eq(contactQualifications.contactId, contactId), isNotNull(contactQualifications.removedAt))).orderBy(desc(contactQualifications.removedAt)).limit(1);
    return removed?.at && now.getTime() - removed.at.getTime() < AI_REMARK_BLOCK_DAYS * 86_400_000 ? 'removed_recently' : null;
  }

  /** La IA marca o completa: nunca quita lo que ya estaba ni cambia el interés que ya había. Quien llama comprueba antes `aiBlockedIn` en la misma transacción. */
  async markByAiIn(tx: TenantTx, i: { contactId: string; agentId: string; conversationId: string; messageId: string | null; interest: string; wantsSchedule: boolean; wantsPrice: boolean; now: Date }): Promise<QualifiedByAi> {
    await this.lock(tx, i.contactId);
    const cur = await this.live(tx, i.contactId);
    if (cur) {
      const wantsSchedule = cur.wantsSchedule || i.wantsSchedule;
      const wantsPrice = cur.wantsPrice || i.wantsPrice;
      const next = { interest: cur.interest, wantsSchedule, wantsPrice };
      if (wantsSchedule === cur.wantsSchedule && wantsPrice === cur.wantsPrice) return { status: 'unchanged', ...next };
      await tx.update(contactQualifications).set({ wantsSchedule, wantsPrice, updatedAt: i.now }).where(eq(contactQualifications.id, cur.id));
      await writeAudit(tx, { entityType: 'contact', entityId: i.contactId, field: 'qualification', oldValue: audited(cur), newValue: audited(next), source: 'ai' });
      await touchContacts(tx, [i.contactId], i.now);
      return { status: 'updated', ...next };
    }
    const next = { interest: i.interest, wantsSchedule: i.wantsSchedule, wantsPrice: i.wantsPrice };
    const [created] = await tx.insert(contactQualifications).values({ contactId: i.contactId, ...next, source: 'ai', agentId: i.agentId, conversationId: i.conversationId, messageId: i.messageId, createdAt: i.now, updatedAt: i.now }).returning({ id: contactQualifications.id });
    await writeAudit(tx, { entityType: 'contact', entityId: i.contactId, field: 'qualification', oldValue: null, newValue: audited(next), source: 'ai' });
    await touchContacts(tx, [i.contactId], i.now);
    await this.announce(tx, { contactId: i.contactId, qualificationId: created!.id, by: 'ai', conversationId: i.conversationId });
    this.db.afterCommit(() => void this.notices.qualified(created!.id));
    return { status: 'created', ...next };
  }

  // ------------------------------------------------------------------ internos

  /**
   * Anuncia a las automatizaciones que hay un prospecto calificado (solo la primera vez), en su propio `SAVEPOINT`: si una regla no se puede encolar, la marca se guarda igual y el agente sigue
   * respondiendo (se registra, sin datos del cliente).
   */
  private async announce(tx: TenantTx, i: { contactId: string; qualificationId: string; by: 'ai' | 'manual'; conversationId: string | null }): Promise<void> {
    await tx.execute(sql`SAVEPOINT qualification_announce`);
    try {
      await this.events.emit(tx, { type: 'contact_qualified', contactId: i.contactId, key: `qualified:${i.qualificationId}`, by: i.by, conversationId: i.conversationId });
      await tx.execute(sql`RELEASE SAVEPOINT qualification_announce`);
    } catch (e) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT qualification_announce`);
      this.log.error({ err: e instanceof Error ? e.name : 'Error', qualification_id: i.qualificationId }, 'no se pudo anunciar un prospecto calificado a las automatizaciones');
    }
  }

  /** Bloquea la fila del contacto (dos marcas a la vez no crean dos vigentes) y devuelve su consentimiento. */
  private async lock(tx: TenantTx, contactId: string): Promise<string> {
    const [c] = await tx.select({ consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1).for('update');
    if (!c) throw new NotFoundError();
    return c.consent;
  }

  private async live(tx: TenantTx, contactId: string) {
    const [row] = await tx.select().from(contactQualifications).where(and(eq(contactQualifications.contactId, contactId), isNull(contactQualifications.removedAt))).limit(1);
    return row ?? null;
  }

  private async viewIn(tx: TenantTx, contactId: string): Promise<QualificationView | null> {
    const q = await this.live(tx, contactId);
    if (!q) return null;
    const [agent] = q.agentId ? await tx.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.id, q.agentId)).limit(1) : [];
    return {
      interest: q.interest,
      wants_schedule: q.wantsSchedule,
      wants_price: q.wantsPrice,
      source: q.source as 'ai' | 'manual',
      by: pendingPerson(q.markedBy),
      agent: agent ? { id: agent.id, name: seatName(agent.name) } : null,
      conversation_id: q.conversationId,
      created_at: q.createdAt.toISOString(),
      updated_at: q.updatedAt.toISOString(),
    };
  }
}

/** Lo que va a la auditoría (nunca el texto del mensaje del cliente). */
const audited = (q: { interest: string; wantsSchedule: boolean; wantsPrice: boolean }) => ({ interest: q.interest, wants_schedule: q.wantsSchedule, wants_price: q.wantsPrice });
