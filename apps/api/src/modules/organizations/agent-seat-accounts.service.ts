import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Database, users } from '../../db';
import { TenantContext } from '../../tenant';

/** Un hash con la forma que exige la tabla, de bytes al azar: ninguna contraseña lo cumple. Además el estado `disabled` impide entrar. */
const unusableHash = (): string => `$argon2id$v=19$m=19456,t=2,p=1$${randomBytes(16).toString('base64url')}$${randomBytes(32).toString('base64url')}`;
/** El «(IA)» hace que, donde salga como responsable (bandeja, contactos, tablero), se vea que es un agente. `users.full_name` admite hasta 100 caracteres. */
const seatName = (name: string): string => `${name.trim().slice(0, 95)} (IA)`;

/**
 * ADR-101: crea (o pone al día el nombre de) el usuario de cada agente de IA para que pueda ser responsable de conversaciones. Mismo id que el agente, correo en un dominio que no existe
 * (`.invalid`), deshabilitado y SIN membresía: no entra, no recibe correos, no tiene permisos ni aparece en el equipo. Es identidad: se llama FUERA de toda transacción de negocio.
 */
@Injectable()
export class AgentSeatAccountsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async ensure(seats: ReadonlyArray<{ id: string; name: string }>): Promise<void> {
    if (seats.length === 0) return;
    const org = TenantContext.current().organizationId;
    await this.db.withIdentity(async (tx) => {
      for (const s of seats) {
        const fullName = seatName(s.name);
        await tx
          .insert(users)
          .values({ id: s.id, email: `agent-${s.id}@agents.invalid`, passwordHash: unusableHash(), status: 'disabled', fullName, agentOrganizationId: org })
          .onConflictDoUpdate({ target: users.id, set: { fullName, updatedAt: new Date() }, setWhere: sql`${users.agentOrganizationId} = ${org} AND ${users.fullName} IS DISTINCT FROM ${fullName}` });
      }
    });
  }
}
