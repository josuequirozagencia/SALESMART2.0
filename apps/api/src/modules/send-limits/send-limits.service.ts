import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { writeAudit } from '../audit';
import { Database, sendLimits, type TenantTx } from '../../db';
import { TenantContext } from '../../tenant';
import { blockedUntil, WEEK_MS } from './send-limits.rules';

const ORG_SETTINGS_ID = '00000000-0000-4000-8000-000000000100';

export interface SendLimitsView {
  per_day: number | null;
  per_week: number | null;
}

/**
 * Tope de mensajes automáticos sin respuesta por contacto (ADR-100). Cuentan los envíos marcados `meta.proactive` (seguimientos, automatizaciones y campañas) posteriores al último mensaje del
 * cliente: cuando contesta, la cuenta vuelve a cero. No cuentan las respuestas de la IA, las citas ni los saludos.
 */
@Injectable()
export class SendLimitsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  get(): Promise<SendLimitsView> {
    return this.db.withTenant((tx) => this.read(tx));
  }

  async set(input: SendLimitsView): Promise<SendLimitsView> {
    const by = TenantContext.current().userId ?? null;
    await this.db.withTenant(async (tx) => {
      const before = await this.read(tx);
      const row = { perDay: input.per_day, perWeek: input.per_week, updatedBy: by };
      await tx.insert(sendLimits).values(row).onConflictDoUpdate({ target: [sendLimits.organizationId], set: { ...row, updatedAt: new Date() } });
      await writeAudit(tx, { entityType: 'send_limits', entityId: ORG_SETTINGS_ID, field: 'per_contact', oldValue: before, newValue: input, source: 'manual' });
    });
    return { per_day: input.per_day, per_week: input.per_week };
  }

  /**
   * `null` = se le puede escribir; si no, desde cuándo. Se llama DENTRO de la transacción que va a encolar: con `lock` (por omisión) dos envíos simultáneos al mismo contacto se atienden de a uno.
   * Conviene llamarlo antes de bloquear la conversación.
   */
  async check(tx: TenantTx, contactId: string, now: Date, opts: { lock?: boolean } = {}): Promise<{ until: Date } | null> {
    const limits = await this.read(tx);
    if (limits.per_day === null && limits.per_week === null) return null;
    if (opts.lock !== false) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`send-limit:${contactId}`}, 0))`);
    const res = await tx.execute(sql`
      SELECT m.sent_at FROM conversations c
        JOIN messages m ON m.conversation_id = c.id AND m.organization_id = c.organization_id
       WHERE c.contact_id = ${contactId} AND m.direction = 'out' AND m.meta->>'proactive' = 'true' AND m.status <> 'failed'
         AND m.sent_at > ${new Date(now.getTime() - WEEK_MS).toISOString()}::timestamptz
         AND m.sent_at > COALESCE((SELECT max(x.last_inbound_at) FROM conversations x WHERE x.contact_id = ${contactId}), '-infinity'::timestamptz)
       ORDER BY m.sent_at DESC
       LIMIT 60`);
    const sent = (res.rows as Array<{ sent_at: Date | string }>).map((r) => new Date(r.sent_at));
    const until = blockedUntil(sent, { perDay: limits.per_day, perWeek: limits.per_week }, now);
    return until ? { until } : null;
  }

  private async read(tx: TenantTx): Promise<SendLimitsView> {
    const [row] = await tx.select({ perDay: sendLimits.perDay, perWeek: sendLimits.perWeek }).from(sendLimits).limit(1);
    return { per_day: row?.perDay ?? null, per_week: row?.perWeek ?? null };
  }
}
