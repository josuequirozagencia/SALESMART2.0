import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';

/** Una conversación quedó en manos de una persona: el reparto, quien la toma o la acepta, o una transferencia. */
export interface ConversationOwned {
  readonly conversationId: string;
  readonly contactId: string;
  readonly userId: string;
  readonly how: 'distributed' | 'taken' | 'accepted' | 'transferred';
  /** El departamento de la conversación (para el horario de quien no tiene uno propio). */
  readonly queueId: string | null;
  /** La zona horaria de la empresa: es de identidad (ADR-25), así que la lee quien publica, antes de su transacción. */
  readonly timeZone: string;
}

export type ConversationOwnedListener = (tx: TenantTx, event: ConversationOwned) => Promise<void>;

/**
 * Aviso interno de que una conversación tiene quien la atienda (V28, ADR-79; mismo patrón que `ContactOwnerChangedBus`). Se anuncia DENTRO de la transacción de quien lo causa, y quien necesite
 * reaccionar —las citas sin asesor del contacto pasan a esa persona— se registra una vez al arrancar: así `queues` e `inbox` no importan a `appointments`. Cada oyente corre en su `SAVEPOINT`:
 * un fallo del oyente se registra y NUNCA impide tomar, aceptar o repartir la conversación.
 */
@Injectable()
export class ConversationOwnerBus {
  private readonly listeners: ConversationOwnedListener[] = [];

  constructor(@Inject(APP_LOGGER) private readonly log: AppLogger) {}

  subscribe(listener: ConversationOwnedListener): () => void {
    if (!this.listeners.includes(listener)) this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  async publish(tx: TenantTx, event: ConversationOwned): Promise<void> {
    for (const l of this.listeners) {
      await tx.execute(sql`SAVEPOINT conversation_owner_listener`);
      try {
        await l(tx, event);
        await tx.execute(sql`RELEASE SAVEPOINT conversation_owner_listener`);
      } catch (e) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT conversation_owner_listener`);
        this.log.error({ err: e instanceof Error ? e.message : 'desconocido', conversation_id: event.conversationId }, 'un oyente de «la conversación tiene responsable» falló (la conversación cambió igual)');
      }
    }
  }
}
