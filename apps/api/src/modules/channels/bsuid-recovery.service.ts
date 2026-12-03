import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Database } from '../../db';
import { PAYLOAD_RETENTION_DAYS } from './webhook-events.service';

/** Avisos que una pasada devuelve a la cola, por empresa. */
export const BSUID_RECOVERY_BATCH = 100;

/**
 * Recupera lo que se descartó antes de ADR-81: los mensajes de WhatsApp oficial que llegaron sin teléfono (solo con BSUID) en avisos que aún conservamos (30 días). Vuelve a poner esos avisos en la cola con la
 * marca de «recuperado» (`__catchup`): los mensajes entran como históricos —sin avisos al celular, reglas ni cronómetros— y lo que ya estaba guardado no se duplica. Cada aviso se devuelve a la cola UNA sola
 * vez (`__bsuid_recovery`). Es una tarea y no parte de la migración porque tiene que correr con el lector nuevo.
 */
@Injectable()
export class BsuidRecoveryService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /** Pasada de UNA empresa (la del contexto). Devuelve cuántos avisos puso de nuevo en la cola. */
  async run(now: Date, batch = BSUID_RECOVERY_BATCH): Promise<number> {
    const cutoff = new Date(now.getTime() - PAYLOAD_RETENTION_DAYS * 86_400_000).toISOString();
    const at = now.toISOString();
    return this.db.withTenant(async (tx) => {
      const r = await tx.execute(sql`
        UPDATE webhook_events SET payload = payload || '{"__catchup":1,"__bsuid_recovery":1}'::jsonb, status = 'pending', attempts = 0, processed_at = NULL, last_error = NULL, next_attempt_at = ${at}::timestamptz
        WHERE id IN (
          SELECT e.id FROM webhook_events e
          WHERE e.status = 'done' AND e.payload IS NOT NULL AND e.received_at > ${cutoff}::timestamptz
            AND NOT (e.payload ? '__qr') AND NOT (e.payload ? '__bsuid_recovery')
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload -> 'messages') = 'array' THEN e.payload -> 'messages' ELSE '[]'::jsonb END) AS m
              WHERE NOT (m ? 'from') AND m ? 'from_user_id' AND m ? 'id' AND m ->> 'type' NOT IN ('reaction', 'system')
                AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.organization_id = e.organization_id AND x.channel_account_id = e.channel_account_id AND x.external_id = m ->> 'id')
            )
          ORDER BY e.received_at
          LIMIT ${batch}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id`);
      return r.rows.length;
    });
  }
}
