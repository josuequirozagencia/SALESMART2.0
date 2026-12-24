import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { writeAudit } from '../audit';
import { contacts, tasks, type TenantTx } from '../../db';
import type { OrgDirectory } from '../organizations';
import { TaskNoticesService } from '../task-notices';

const DUE_MS = 3_600_000;

export interface SkippedSend {
  readonly contactId: string;
  /** Responsable de la conversación; sin dato, el del contacto. */
  readonly ownerId: string | null;
  /** Qué se intentaba enviar («El seguimiento de la IA», «Una automatización»). */
  readonly what: string;
  /** Por qué no salió, en palabras para una persona. */
  readonly reason: string;
  readonly source: 'ai' | 'automation';
  readonly dir: OrgDirectory;
  readonly now: Date;
}

/**
 * Aviso de «un mensaje automático no salió» (prompt AI Sales Team 5.6): una tarea para quien atiende al contacto, que además llega a su campana. Una sola abierta por contacto, para no llenar la lista.
 * Sin responsable (o con uno que ya no puede recibir trabajo) no se crea nada: el motivo queda en el historial y en la nota de la conversación.
 */
@Injectable()
export class SendAlertsService {
  constructor(@Inject(TaskNoticesService) private readonly taskNotices: TaskNoticesService) {}

  async skipped(tx: TenantTx, i: SkippedSend): Promise<boolean> {
    const [c] = await tx.select({ name: contacts.name, ownerId: contacts.ownerId, consent: contacts.consent }).from(contacts).where(and(eq(contacts.id, i.contactId), isNull(contacts.deletedAt))).limit(1);
    if (!c || c.consent === 'revoked') return false; // a quien pidió no ser contactado no se le pide a nadie que le escriba
    const assignee = i.ownerId ?? c.ownerId;
    if (!assignee || !i.dir.assignable.has(assignee)) return false;
    const title = `Mensaje automático sin enviar: escribe a ${c.name}`.slice(0, 200);
    const [open] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.contactId, i.contactId), eq(tasks.title, title), eq(tasks.status, 'open'), isNull(tasks.deletedAt))).limit(1);
    if (open) return false;
    const dueAt = new Date(i.now.getTime() + DUE_MS);
    const description = `${i.what} no pudo enviarse. ${i.reason}`.slice(0, 2000);
    const [t] = await tx.insert(tasks).values({ title, description, dueAt, assigneeId: assignee, contactId: i.contactId, createdBy: assignee }).returning({ id: tasks.id });
    await writeAudit(tx, { entityType: 'task', entityId: t!.id, newValue: { title, due_at: dueAt.toISOString(), assignee_id: assignee, contact_id: i.contactId, has_description: true }, source: i.source });
    await this.taskNotices.assignedBySystem(tx, { taskId: t!.id, assigneeId: assignee });
    return true;
  }
}
