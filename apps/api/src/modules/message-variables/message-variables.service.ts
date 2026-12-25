import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { agents, appointments, contacts, type TenantTx } from '../../db';
import { whenParts } from '../appointments';
import { CustomValuesService } from '../custom-fields';
import type { OrgDirectory } from '../organizations';
import { customKeysIn, variablesIn, type ResolveContext } from '../quick-replies';

export interface MessageVariablesInput {
  readonly contactId: string;
  /** Quién atiende la conversación; sin dato, el responsable del contacto. */
  readonly advisorId: string | null;
  /** Los textos que se van a resolver: solo se lee lo que usan. */
  readonly texts: readonly string[];
  /** Nombre de la empresa, zona horaria y personas, leídos ANTES de la transacción (son de identidad). */
  readonly dir: OrgDirectory;
  readonly now: Date;
  /** Nombre del agente de IA (`{{mi_nombre}}` en sus seguimientos). */
  readonly agentName?: string;
}

/** Reúne los datos de un contacto para resolver las variables de un mensaje automático. Lo que no existe queda como «falta»: nunca se inventa. */
@Injectable()
export class MessageVariablesService {
  constructor(@Inject(CustomValuesService) private readonly custom: CustomValuesService) {}

  async contextFor(tx: TenantTx, i: MessageVariablesInput): Promise<ResolveContext> {
    const used = new Set(i.texts.flatMap((t) => variablesIn(t)));
    const [c] = await tx.select({ name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);

    const keys = new Set(i.texts.flatMap((t) => customKeysIn(t)));
    const values = keys.size === 0 ? {} : ((await this.custom.valuesFor(tx, 'contact', [i.contactId])).get(i.contactId) ?? {});

    let when: { fecha: string; hora: string } | null = null;
    if (used.has('fecha_cita') || used.has('hora_cita')) {
      // La próxima cita que sigue agendada: una pasada, cancelada o completada no se menciona
      const [next] = await tx
        .select({ startsAt: appointments.startsAt })
        .from(appointments)
        .where(and(eq(appointments.contactId, i.contactId), eq(appointments.status, 'scheduled'), gt(appointments.startsAt, i.now)))
        .orderBy(asc(appointments.startsAt))
        .limit(1);
      if (next) when = whenParts(next.startsAt, i.dir.timeZone);
    }

    const advisorId = i.advisorId ?? c?.ownerId ?? null;
    // ADR-101: si quien atiende es un agente de IA, `{{asesor}}` es su nombre (no sale de la identidad porque no es parte del equipo)
    const advisor = advisorId ? (i.dir.names?.get(advisorId) ?? (used.has('asesor') ? (await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, advisorId)).limit(1))[0]?.name : undefined) ?? null) : null;
    return {
      contactName: c?.name ?? '',
      contactPhone: null,
      agentName: i.agentName ?? '',
      orgName: i.dir.orgName ?? '',
      custom: Object.fromEntries(Object.entries(values).filter(([k]) => keys.has(k))),
      extras: { asesor: advisor, fecha_cita: when?.fecha ?? null, hora_cita: when?.hora ?? null },
    };
  }
}
