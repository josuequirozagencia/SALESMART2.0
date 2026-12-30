import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { agendas, appointments, appointmentTypes, Database, queues, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { BUILT_IN_VARIABLES, variablesIn } from '../quick-replies';
import { parseWeek, weekFromJson, weekHasOpenTime, weekToInput, weekToJson } from '../sla';
import { MAX_AGENDAS, MAX_APPOINTMENT_TYPES, type CreateAgendaDto, type CreateTypeDto, type UpdateAgendaDto, type UpdateTypeDto } from './agendas.dto';

/** Variables propias de una cita en los mensajes de un tipo (además de las del contacto y `{{contact.<campo>}}`). `hecho` es el nombre que el tipo le da a «lo que pasa». */
export const TYPE_VARIABLES = ['fecha', 'hora', 'tipo', 'hecho', 'asesor', 'agenda', 'enlace_videollamada'] as const;

type AgendaRow = typeof agendas.$inferSelect;
type TypeRow = typeof appointmentTypes.$inferSelect;
type WeekView = ReturnType<typeof weekToInput>;
const AGENDA_AUDIT = 'agenda';
const TYPE_AUDIT = 'appointment_type';

export interface AgendaView {
  id: string;
  name: string;
  capacity: number;
  buffer_minutes: number;
  /** Horario propio por día («HH:MM»); nulo = hereda el de `inherit_queue_id` o, sin él, el de la empresa. */
  days: WeekView | null;
  inherit_queue_id: string | null;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface TypeView {
  id: string;
  name: string;
  fact_name: string | null;
  modality: 'in_person' | 'video' | 'phone' | 'link';
  location: string | null;
  default_agenda_id: string | null;
  duration_minutes: number;
  duration_min_minutes: number;
  duration_max_minutes: number;
  min_notice_minutes: number;
  horizon_days: number;
  max_active_per_contact: number;
  confirmation_enabled: boolean;
  /** Correos al cliente: confirmación, cambio de hora y recordatorios (ADR-106). */
  email_enabled: boolean;
  confirmation_text: string | null;
  reminder_text: string | null;
  reminder_offsets: number[];
  ai_can_book: boolean;
  ai_can_reschedule: boolean;
  ai_can_cancel: boolean;
  ai_min_notice_minutes: number;
  ai_max_reschedules: number;
  ai_cancel_requires_reason: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface AgendaList {
  items: AgendaView[];
  limits: { max_agendas: number };
}
export interface TypeList {
  items: TypeView[];
  limits: { max_types: number };
  /** Las variables que se pueden usar en los mensajes de un tipo. */
  variables: string[];
}

const weekOrNull = (days: number[][][] | null): WeekView | null => {
  if (!days) return null;
  const week = weekFromJson(days);
  return weekHasOpenTime(week) ? weekToInput(week) : null;
};

const agendaView = (r: AgendaRow): AgendaView => ({
  id: r.id,
  name: r.name,
  capacity: r.capacity,
  buffer_minutes: r.bufferMinutes,
  days: weekOrNull(r.days),
  inherit_queue_id: r.inheritQueueId,
  archived: r.archivedAt !== null,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

const typeView = (r: TypeRow): TypeView => ({
  id: r.id,
  name: r.name,
  fact_name: r.factName,
  modality: r.modality as TypeView['modality'],
  location: r.location,
  default_agenda_id: r.defaultAgendaId,
  duration_minutes: r.durationMinutes,
  duration_min_minutes: r.durationMinMinutes,
  duration_max_minutes: r.durationMaxMinutes,
  min_notice_minutes: r.minNoticeMinutes,
  horizon_days: r.horizonDays,
  max_active_per_contact: r.maxActivePerContact,
  confirmation_enabled: r.confirmationEnabled,
  email_enabled: r.emailEnabled,
  confirmation_text: r.confirmationText,
  reminder_text: r.reminderText,
  reminder_offsets: r.reminderOffsets,
  ai_can_book: r.aiCanBook,
  ai_can_reschedule: r.aiCanReschedule,
  ai_can_cancel: r.aiCanCancel,
  ai_min_notice_minutes: r.aiMinNoticeMinutes,
  ai_max_reschedules: r.aiMaxReschedules,
  ai_cancel_requires_reason: r.aiCancelRequiresReason,
  archived: r.archivedAt !== null,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

/** Campos de un tipo, con su columna: para armar el cambio y la auditoría campo por campo. Los textos se auditan solo por su largo. */
const TYPE_FIELDS: ReadonlyArray<{ key: keyof UpdateTypeDto; col: keyof TypeRow; text?: true }> = [
  { key: 'name', col: 'name' },
  { key: 'fact_name', col: 'factName' },
  { key: 'modality', col: 'modality' },
  { key: 'location', col: 'location' },
  { key: 'default_agenda_id', col: 'defaultAgendaId' },
  { key: 'duration_minutes', col: 'durationMinutes' },
  { key: 'duration_min_minutes', col: 'durationMinMinutes' },
  { key: 'duration_max_minutes', col: 'durationMaxMinutes' },
  { key: 'min_notice_minutes', col: 'minNoticeMinutes' },
  { key: 'horizon_days', col: 'horizonDays' },
  { key: 'max_active_per_contact', col: 'maxActivePerContact' },
  { key: 'confirmation_enabled', col: 'confirmationEnabled' },
  { key: 'email_enabled', col: 'emailEnabled' },
  { key: 'confirmation_text', col: 'confirmationText', text: true },
  { key: 'reminder_text', col: 'reminderText', text: true },
  { key: 'reminder_offsets', col: 'reminderOffsets' },
  { key: 'ai_can_book', col: 'aiCanBook' },
  { key: 'ai_can_reschedule', col: 'aiCanReschedule' },
  { key: 'ai_can_cancel', col: 'aiCanCancel' },
  { key: 'ai_min_notice_minutes', col: 'aiMinNoticeMinutes' },
  { key: 'ai_max_reschedules', col: 'aiMaxReschedules' },
  { key: 'ai_cancel_requires_reason', col: 'aiCancelRequiresReason' },
];

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const shown = (v: unknown, text: boolean | undefined): unknown => (text && typeof v === 'string' ? { length: v.length } : v);
const bad = (path: string, code: string, message: string): ValidationError => new ValidationError([{ path, code, message }]);

/**
 * Agendas compartidas y tipos de cita (V28, ADR-79). La empresa sale SIEMPRE del TenantContext y la RLS acota cada consulta: lo de otra empresa responde 404 igual que
 * lo que no existe. Sin borrado: se archivan (y se pueden restaurar). Las citas ya agendadas conservan su tipo y su agenda aunque se archiven.
 */
@Injectable()
export class AgendasService {
  constructor(@Inject(Database) private readonly db: Database) {}

  // ── agendas ────────────────────────────────────────────────────────────────

  async listAgendas(includeArchived: boolean): Promise<AgendaList> {
    const rows = await this.db.withTenant((tx) =>
      tx
        .select()
        .from(agendas)
        .where(includeArchived ? undefined : isNull(agendas.archivedAt))
        .orderBy(asc(sql`${agendas.archivedAt} IS NOT NULL`), asc(sql`lower(${agendas.name})`)),
    );
    return { items: rows.map(agendaView), limits: { max_agendas: MAX_AGENDAS } };
  }

  async createAgenda(input: CreateAgendaDto): Promise<AgendaView> {
    return this.db
      .withTenant(async (tx) => {
        await this.lockOrg(tx, 'agendas');
        await this.assertRoom(tx, 'agenda');
        const hours = await this.hoursOf(tx, input.days, input.inherit_queue_id);
        const [row] = await tx
          .insert(agendas)
          .values({ name: input.name, capacity: input.capacity ?? 1, bufferMinutes: input.buffer_minutes ?? 0, days: hours.days, inheritQueueId: hours.inheritQueueId, createdBy: TenantContext.current().userId ?? null })
          .returning();
        await writeAudit(tx, {
          entityType: AGENDA_AUDIT,
          entityId: row!.id,
          newValue: { name: row!.name, capacity: row!.capacity, buffer_minutes: row!.bufferMinutes, own_hours: row!.days !== null, inherit_queue_id: row!.inheritQueueId },
          source: 'manual',
        });
        return agendaView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  async updateAgenda(id: string, input: UpdateAgendaDto): Promise<AgendaView> {
    return this.db
      .withTenant(async (tx) => {
        const cur = await this.mustAgenda(tx, id);
        const set: Partial<typeof agendas.$inferInsert> = {};
        const audits: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
        const change = (field: string, col: 'name' | 'capacity' | 'bufferMinutes', before: unknown, next: unknown) => {
          if (next === undefined || same(before, next)) return;
          (set as Record<string, unknown>)[col] = next;
          audits.push({ field, oldValue: before, newValue: next });
        };
        change('name', 'name', cur.name, input.name);
        change('capacity', 'capacity', cur.capacity, input.capacity);
        change('buffer_minutes', 'bufferMinutes', cur.bufferMinutes, input.buffer_minutes);
        if (input.days !== undefined || input.inherit_queue_id !== undefined) {
          // Pedir un horario propio suelta la herencia y al revés: nunca quedan los dos
          const wantInherit = input.inherit_queue_id !== undefined ? input.inherit_queue_id : input.days ? null : cur.inheritQueueId;
          const wantDays = input.days !== undefined ? input.days : input.inherit_queue_id ? null : weekOrNull(cur.days);
          const hours = await this.hoursOf(tx, wantDays, wantInherit);
          if (!same(cur.days, hours.days)) {
            set.days = hours.days;
            audits.push({ field: 'days', oldValue: weekOrNull(cur.days), newValue: weekOrNull(hours.days) });
          }
          if (cur.inheritQueueId !== hours.inheritQueueId) {
            set.inheritQueueId = hours.inheritQueueId;
            audits.push({ field: 'inherit_queue_id', oldValue: cur.inheritQueueId, newValue: hours.inheritQueueId });
          }
        }
        if (audits.length === 0) return agendaView(cur);
        const [row] = await tx.update(agendas).set({ ...set, updatedAt: new Date() }).where(eq(agendas.id, id)).returning();
        for (const a of audits) await writeAudit(tx, { entityType: AGENDA_AUDIT, entityId: id, field: a.field, oldValue: a.oldValue, newValue: a.newValue, source: 'manual' });
        return agendaView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  /** Archivar una agenda no se puede si algún tipo vigente la usa por omisión o si tiene citas por venir: primero se cambian o se cierran. */
  async archiveAgenda(id: string): Promise<AgendaView> {
    return this.db.withTenant(async (tx) => {
      const cur = await this.mustAgenda(tx, id);
      if (cur.archivedAt) return agendaView(cur);
      const [t] = await tx
        .select({ name: appointmentTypes.name })
        .from(appointmentTypes)
        .where(and(eq(appointmentTypes.defaultAgendaId, id), isNull(appointmentTypes.archivedAt)))
        .limit(1);
      if (t) throw new ConflictError('AGENDA_IN_USE', `El tipo de cita «${t.name}» usa esta agenda por omisión: cámbiale la agenda o archívalo primero`);
      const [a] = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(and(eq(appointments.agendaId, id), eq(appointments.status, 'scheduled'), gt(appointments.startsAt, new Date())))
        .limit(1);
      if (a) throw new ConflictError('AGENDA_HAS_APPOINTMENTS', 'Esta agenda tiene citas por venir: reprográmalas o cancélalas antes de archivarla');
      const [row] = await tx.update(agendas).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(agendas.id, id)).returning();
      await writeAudit(tx, { entityType: AGENDA_AUDIT, entityId: id, field: 'archived', oldValue: false, newValue: true, source: 'manual' });
      return agendaView(row!);
    });
  }

  async restoreAgenda(id: string): Promise<AgendaView> {
    return this.db
      .withTenant(async (tx) => {
        await this.lockOrg(tx, 'agendas');
        const cur = await this.mustAgenda(tx, id);
        if (!cur.archivedAt) return agendaView(cur);
        await this.assertRoom(tx, 'agenda');
        const [row] = await tx.update(agendas).set({ archivedAt: null, updatedAt: new Date() }).where(eq(agendas.id, id)).returning();
        await writeAudit(tx, { entityType: AGENDA_AUDIT, entityId: id, field: 'archived', oldValue: true, newValue: false, source: 'manual' });
        return agendaView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  // ── tipos de cita ──────────────────────────────────────────────────────────

  async listTypes(includeArchived: boolean): Promise<TypeList> {
    const rows = await this.db.withTenant((tx) =>
      tx
        .select()
        .from(appointmentTypes)
        .where(includeArchived ? undefined : isNull(appointmentTypes.archivedAt))
        .orderBy(asc(sql`${appointmentTypes.archivedAt} IS NOT NULL`), asc(sql`lower(${appointmentTypes.name})`)),
    );
    return { items: rows.map(typeView), limits: { max_types: MAX_APPOINTMENT_TYPES }, variables: [...BUILT_IN_VARIABLES.filter((v) => v !== 'telefono'), ...TYPE_VARIABLES] };
  }

  async createType(input: CreateTypeDto): Promise<TypeView> {
    return this.db
      .withTenant(async (tx) => {
        await this.lockOrg(tx, 'appointment_types');
        await this.assertRoom(tx, 'type');
        const v = this.typeValues(undefined, input);
        await this.assertAgenda(tx, v.defaultAgendaId);
        const [row] = await tx
          .insert(appointmentTypes)
          .values({ ...v, createdBy: TenantContext.current().userId ?? null })
          .returning();
        await writeAudit(tx, {
          entityType: TYPE_AUDIT,
          entityId: row!.id,
          newValue: { name: row!.name, modality: row!.modality, duration_minutes: row!.durationMinutes, default_agenda_id: row!.defaultAgendaId },
          source: 'manual',
        });
        return typeView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  async updateType(id: string, input: UpdateTypeDto): Promise<TypeView> {
    return this.db
      .withTenant(async (tx) => {
        const cur = await this.mustType(tx, id);
        const next = this.typeValues(cur, input) as Record<string, unknown>;
        const audits: Array<{ field: string; oldValue: unknown; newValue: unknown }> = [];
        const set: Record<string, unknown> = {};
        for (const f of TYPE_FIELDS) {
          if (input[f.key] === undefined) continue;
          const before = cur[f.col];
          const after = next[f.col];
          if (same(before, after)) continue;
          set[f.col] = after;
          audits.push({ field: f.key, oldValue: shown(before, f.text), newValue: shown(after, f.text) });
        }
        if (audits.length === 0) return typeView(cur);
        if (set['defaultAgendaId'] !== undefined) await this.assertAgenda(tx, set['defaultAgendaId'] as string | null);
        const [row] = await tx.update(appointmentTypes).set({ ...set, updatedAt: new Date() }).where(eq(appointmentTypes.id, id)).returning();
        for (const a of audits) await writeAudit(tx, { entityType: TYPE_AUDIT, entityId: id, field: a.field, oldValue: a.oldValue, newValue: a.newValue, source: 'manual' });
        return typeView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  async archiveType(id: string): Promise<TypeView> {
    return this.db.withTenant(async (tx) => {
      const cur = await this.mustType(tx, id);
      if (cur.archivedAt) return typeView(cur);
      const [row] = await tx.update(appointmentTypes).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(appointmentTypes.id, id)).returning();
      await writeAudit(tx, { entityType: TYPE_AUDIT, entityId: id, field: 'archived', oldValue: false, newValue: true, source: 'manual' });
      return typeView(row!);
    });
  }

  async restoreType(id: string): Promise<TypeView> {
    return this.db
      .withTenant(async (tx) => {
        await this.lockOrg(tx, 'appointment_types');
        const cur = await this.mustType(tx, id);
        if (!cur.archivedAt) return typeView(cur);
        await this.assertRoom(tx, 'type');
        // Si la agenda por omisión se archivó mientras tanto, el tipo vuelve sin agenda: no hereda una que ya no se ofrece
        const agenda = cur.defaultAgendaId ? (await tx.select({ archivedAt: agendas.archivedAt }).from(agendas).where(eq(agendas.id, cur.defaultAgendaId)).limit(1))[0] : undefined;
        const [row] = await tx
          .update(appointmentTypes)
          .set({ archivedAt: null, ...(agenda?.archivedAt ? { defaultAgendaId: null } : {}), updatedAt: new Date() })
          .where(eq(appointmentTypes.id, id))
          .returning();
        await writeAudit(tx, { entityType: TYPE_AUDIT, entityId: id, field: 'archived', oldValue: true, newValue: false, source: 'manual' });
        return typeView(row!);
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
  }

  // ── piezas ─────────────────────────────────────────────────────────────────

  /** El estado final de un tipo (lo que había + lo pedido), validado como un todo: así un cambio parcial no deja valores incoherentes. */
  private typeValues(cur: TypeRow | undefined, input: UpdateTypeDto | CreateTypeDto): typeof appointmentTypes.$inferInsert & { name: string } {
    const given = input as Record<string, unknown>;
    const pick = <T>(key: string, col: keyof TypeRow, fallback: T): T => {
      const v = given[key];
      return (v !== undefined ? v : cur ? cur[col] : fallback) as T;
    };
    const duration = pick('duration_minutes', 'durationMinutes', 30);
    const min = pick('duration_min_minutes', 'durationMinMinutes', 15);
    const max = pick('duration_max_minutes', 'durationMaxMinutes', 120);
    if (!(min <= duration && duration <= max)) throw bad('duration_minutes', 'invalid_duration', 'La duración debe estar entre la mínima y la máxima');
    const modality = pick<TypeView['modality']>('modality', 'modality', 'in_person');
    const confirmationText = pick<string | null>('confirmation_text', 'confirmationText', null);
    const reminderText = pick<string | null>('reminder_text', 'reminderText', null);
    this.assertVariables('confirmation_text', confirmationText, modality);
    this.assertVariables('reminder_text', reminderText, modality);
    return {
      name: pick<string>('name', 'name', ''),
      factName: pick<string | null>('fact_name', 'factName', null),
      modality,
      location: pick<string | null>('location', 'location', null),
      defaultAgendaId: pick<string | null>('default_agenda_id', 'defaultAgendaId', null),
      durationMinutes: duration,
      durationMinMinutes: min,
      durationMaxMinutes: max,
      minNoticeMinutes: pick('min_notice_minutes', 'minNoticeMinutes', 60),
      horizonDays: pick('horizon_days', 'horizonDays', 14),
      maxActivePerContact: pick('max_active_per_contact', 'maxActivePerContact', 1),
      confirmationEnabled: pick('confirmation_enabled', 'confirmationEnabled', true),
      emailEnabled: pick('email_enabled', 'emailEnabled', true),
      confirmationText,
      reminderText,
      reminderOffsets: pick<number[]>('reminder_offsets', 'reminderOffsets', []),
      aiCanBook: pick('ai_can_book', 'aiCanBook', false),
      aiCanReschedule: pick('ai_can_reschedule', 'aiCanReschedule', false),
      aiCanCancel: pick('ai_can_cancel', 'aiCanCancel', false),
      aiMinNoticeMinutes: pick('ai_min_notice_minutes', 'aiMinNoticeMinutes', 120),
      aiMaxReschedules: pick('ai_max_reschedules', 'aiMaxReschedules', 2),
      aiCancelRequiresReason: pick('ai_cancel_requires_reason', 'aiCancelRequiresReason', true),
    };
  }

  /** Un mensaje solo usa variables que existen; el enlace de la videollamada solo tiene sentido en un tipo de videollamada. */
  private assertVariables(path: string, text: string | null, modality: string): void {
    if (!text) return;
    const allowed = new Set<string>([...BUILT_IN_VARIABLES, ...TYPE_VARIABLES]);
    const used = variablesIn(text);
    for (const v of used) if (!allowed.has(v) && !v.startsWith('contact.')) throw bad(path, 'unknown_variable', `La variable {{${v}}} no existe`);
    if (modality !== 'video' && used.includes('enlace_videollamada')) throw bad(path, 'no_video', 'El mensaje usa el enlace de la videollamada, pero este tipo de cita no es una videollamada');
  }

  /** El horario de una agenda: propio (validado) o heredado (de un departamento vigente de esta empresa, o el de la empresa). Nunca los dos. */
  private async hoursOf(tx: TenantTx, days: CreateAgendaDto['days'], inheritQueueId: string | null | undefined): Promise<{ days: number[][][] | null; inheritQueueId: string | null }> {
    if (days && inheritQueueId) throw bad('days', 'hours_conflict', 'Una agenda usa su propio horario o hereda el de un departamento, no los dos');
    if (inheritQueueId) {
      const [q] = await tx.select({ id: queues.id }).from(queues).where(and(eq(queues.id, inheritQueueId), isNull(queues.deletedAt))).limit(1);
      if (!q) throw bad('inherit_queue_id', 'not_found', 'Ese departamento no existe');
    }
    if (!days) return { days: null, inheritQueueId: inheritQueueId ?? null };
    const parsed = parseWeek(days);
    if (!parsed.ok) throw bad(`days.${parsed.path}`, 'invalid_hours', parsed.message);
    if (!weekHasOpenTime(parsed.week)) throw bad('days', 'invalid_hours', 'La semana debe tener al menos un día abierto (para usar el horario de la empresa, quita el horario propio)');
    return { days: weekToJson(parsed.week), inheritQueueId: null };
  }

  /** La agenda por omisión de un tipo tiene que existir y estar vigente en esta empresa. */
  private async assertAgenda(tx: TenantTx, agendaId: string | null | undefined): Promise<void> {
    if (!agendaId) return;
    const [a] = await tx.select({ archivedAt: agendas.archivedAt }).from(agendas).where(eq(agendas.id, agendaId)).limit(1);
    if (!a || a.archivedAt) throw bad('default_agenda_id', 'not_found', 'Esa agenda no existe o está archivada');
  }

  /** Dos altas simultáneas no se pasan del tope: se serializan por empresa y tabla. */
  private async lockOrg(tx: TenantTx, table: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended((${`v28:${table}`}::text || ':' || app_org()::text), 0))`);
  }

  private async assertRoom(tx: TenantTx, what: 'agenda' | 'type'): Promise<void> {
    if (what === 'agenda') {
      const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(agendas).where(isNull(agendas.archivedAt));
      if ((n?.n ?? 0) >= MAX_AGENDAS) throw new ConflictError('AGENDA_LIMIT', `Se alcanzó el máximo de ${MAX_AGENDAS} agendas compartidas. Archiva alguna antes de crear otra`);
      return;
    }
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(appointmentTypes).where(isNull(appointmentTypes.archivedAt));
    if ((n?.n ?? 0) >= MAX_APPOINTMENT_TYPES) throw new ConflictError('TYPE_LIMIT', `Se alcanzó el máximo de ${MAX_APPOINTMENT_TYPES} tipos de cita. Archiva alguno antes de crear otro`);
  }

  private async mustAgenda(tx: TenantTx, id: string): Promise<AgendaRow> {
    const [row] = await tx.select().from(agendas).where(eq(agendas.id, id)).for('update').limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  private async mustType(tx: TenantTx, id: string): Promise<TypeRow> {
    const [row] = await tx.select().from(appointmentTypes).where(eq(appointmentTypes.id, id)).for('update').limit(1);
    if (!row) throw new NotFoundError();
    return row;
  }

  private nameTaken(e: unknown): ConflictError | undefined {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    if (cause?.code !== '23505') return undefined;
    if (cause.constraint === 'agendas_org_name_uq') return new ConflictError('AGENDA_EXISTS', 'Ya hay una agenda con ese nombre');
    if (cause.constraint === 'appointment_types_org_name_uq') return new ConflictError('TYPE_EXISTS', 'Ya hay un tipo de cita con ese nombre');
    return undefined;
  }
}
