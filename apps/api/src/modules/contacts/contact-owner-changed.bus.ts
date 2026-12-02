import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';

/** El responsable de un contacto cambió (transferir una conversación, desactivar a una persona, reasignar por falta de respuesta, una automatización…). */
export interface ContactOwnerChanged {
  readonly contactId: string;
  /** Quien lo tenía; nulo si no tenía responsable. */
  readonly from: string | null;
  readonly to: string;
  /** Quién lo cambió: una persona o el sistema (así se audita lo que el aviso provoque). */
  readonly source: 'manual' | 'automation';
}

export type ContactOwnerChangedListener = (tx: TenantTx, event: ContactOwnerChanged) => Promise<void>;

/**
 * Aviso interno de que el responsable de un contacto cambió (V28, ADR-79 D15; patrón de `TagChangeBus`). `ContactsService.reassignOwner` lo anuncia DENTRO de su transacción y quien necesite
 * seguirlo —las citas abiertas del contacto pasan al nuevo responsable— se registra una vez al arrancar. Así `contacts` no importa a `appointments` (que ya depende de `inbox`, que depende de
 * `contacts`) y un solo gancho cubre los cuatro caminos que hoy cambian al responsable y los futuros. Cada oyente corre en su `SAVEPOINT`: un fallo del oyente se registra y NUNCA impide
 * el traspaso del contacto.
 */
@Injectable()
export class ContactOwnerChangedBus {
  private readonly listeners: ContactOwnerChangedListener[] = [];

  constructor(@Inject(APP_LOGGER) private readonly log: AppLogger) {}

  subscribe(listener: ContactOwnerChangedListener): () => void {
    if (!this.listeners.includes(listener)) this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  async publish(tx: TenantTx, event: ContactOwnerChanged): Promise<void> {
    for (const l of this.listeners) {
      await tx.execute(sql`SAVEPOINT contact_owner_listener`);
      try {
        await l(tx, event);
        await tx.execute(sql`RELEASE SAVEPOINT contact_owner_listener`);
      } catch (e) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT contact_owner_listener`);
        this.log.error({ err: e instanceof Error ? e.message : 'desconocido', contact_id: event.contactId }, 'un oyente del cambio de responsable falló (el contacto cambió de responsable igual)');
      }
    }
  }
}
