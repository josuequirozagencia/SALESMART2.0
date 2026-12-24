import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { forms, tasks, type TenantTx } from '../../db';
import { writeAudit } from '../audit';
import { FollowUpStateService } from '../follow-ups';
import { OutreachService } from '../outreach';
import { TaskNoticesService } from '../task-notices';

type FormRow = typeof forms.$inferSelect;
export type FollowUpResult = 'none' | 'task' | 'template' | 'template_task' | 'text' | 'text_task';

export interface FollowUpInput {
  readonly form: FormRow;
  readonly contactId: string;
  readonly name: string;
  /** Teléfono en E.164. */
  readonly phone: string;
  /** Responsable del lead (cola o el que ya tenía el contacto); sin él no hay a quién asignarle la tarea. */
  readonly ownerId: string | null;
  readonly now: Date;
}

/** El valor de una variable de la plantilla: el texto con `{{nombre}}`, `{{primer_nombre}}` y `{{formulario}}` reemplazados; lo demás tal cual. Una línea y acotado (Meta rechaza saltos de línea). */
export function resolveParam(template: string, v: { name: string; formName: string }): string {
  const first = v.name.trim().split(/\s+/)[0] ?? '';
  return template
    .replace(/\{\{\s*nombre\s*\}\}/gi, v.name)
    .replace(/\{\{\s*primer_nombre\s*\}\}/gi, first)
    .replace(/\{\{\s*formulario\s*\}\}/gi, v.formName)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** El primer mensaje por WhatsApp QR con sus variables resueltas: las mismas que la plantilla, pero conserva los saltos de línea. */
export function resolveText(text: string, v: { name: string; formName: string }): string {
  return text
    .split('\n')
    .map((l) => l.replace(/\{\{\s*(?:nombre|primer_nombre|formulario)\s*\}\}/gi, (m) => resolveParam(m, v)))
    .join('\n')
    .trim();
}

/** La tarea del lead: cuánto tiempo tiene el responsable para contactarlo. */
export const FOLLOW_UP_TASK_DUE_MS = 60 * 60_000;

/**
 * Seguimiento automático de un envío de formulario (M9.2, ADR-09/54; F07). Corre DENTRO de la transacción del envío: o queda todo o nada. Dos piezas independientes:
 *  - **Plantilla de WhatsApp** (si el formulario la tiene): abre la conversación con el lead (sin conversación previa, la nueva queda con su responsable «pendiente»), y deja el mensaje de plantilla en cola
 *    como mensaje automático (lo envía la tarea de siempre; no cuenta como respuesta humana). Solo si el contacto no revocó su consentimiento, la conexión está activa y la plantilla existe, sigue
 *    aprobada y sus valores son válidos; si algo falla **no se pierde el lead**: queda la tarea.
 *  - **Texto por WhatsApp QR** (ADR-98; en lugar de la plantilla, que solo existe en la conexión oficial): el mismo camino, con el mensaje escrito en el formulario.
 *  - **Tarea** para el responsable («Contactar a …»), que vence en una hora; sin responsable no hay a quién asignarla; no se repite si ya hay una igual abierta para ese contacto.
 * Con `follow_up_ai`, tras el primer mensaje arranca la secuencia de seguimiento del agente de esa conexión (ADR-87/98): si el lead no contesta, el agente insiste según sus pasos; si no se puede
 * arrancar (sin agente, sin pasos…), el envío sigue igual. Lo que el lead conteste lo atiende el agente activo de la conexión, con o sin esta opción.
 */
@Injectable()
export class FormFollowUpService {
  constructor(
    @Inject(OutreachService) private readonly outreach: OutreachService,
    @Inject(TaskNoticesService) private readonly taskNotices: TaskNoticesService,
    @Inject(FollowUpStateService) private readonly chains: FollowUpStateService,
  ) {}

  async run(tx: TenantTx, i: FollowUpInput): Promise<FollowUpResult> {
    const f = i.form;
    const via = f.followUpTemplateId ? ('template' as const) : ('text' as const);
    const conversationId = !f.followUpChannelId ? null : f.followUpTemplateId ? await this.sendTemplate(tx, i, f.followUpChannelId, f.followUpTemplateId) : f.followUpText ? await this.sendText(tx, i, f.followUpChannelId, f.followUpText) : null;
    if (conversationId && f.followUpAi) await this.chains.startForForm(tx, conversationId, i.now);
    const task = i.form.followUpTask ? await this.createTask(tx, i) : false;
    return conversationId ? (task ? `${via}_task` : via) : task ? 'task' : 'none';
  }

  /** Deja la plantilla en cola y devuelve su conversación; null si no se pudo por cualquier motivo previsible (el lead no se pierde: queda la tarea). */
  private async sendTemplate(tx: TenantTx, i: FollowUpInput, channelId: string, templateId: string): Promise<string | null> {
    const params = Object.fromEntries(Object.entries(i.form.followUpParams).map(([k, v]) => [k, resolveParam(v, { name: i.name, formName: i.form.name })]));
    const r = await this.outreach.sendTemplate(tx, { contactId: i.contactId, phone: i.phone, channelId, templateId, params, queueId: i.form.queueId, ownerId: i.ownerId, now: i.now });
    return r.sent ? r.conversationId : null;
  }

  /** Deja el texto en cola por la conexión QR y devuelve su conversación; null si no se pudo (contacto que revocó, conexión apagada). */
  private async sendText(tx: TenantTx, i: FollowUpInput, channelId: string, text: string): Promise<string | null> {
    const body = resolveText(text, { name: i.name, formName: i.form.name });
    const r = await this.outreach.openAndSendText(tx, { contactId: i.contactId, phone: i.phone, channelId, text: body, queueId: i.form.queueId, ownerId: i.ownerId, now: i.now, senderType: 'automation' });
    return r.sent ? r.conversationId : null;
  }

  /** La tarea para el responsable; false si no hay responsable o ya existe una igual abierta (de las últimas 24 h). */
  private async createTask(tx: TenantTx, i: FollowUpInput): Promise<boolean> {
    if (!i.ownerId) return false;
    const title = `Contactar a ${i.name} (formulario «${i.form.name}»)`.slice(0, 200);
    const since = new Date(i.now.getTime() - 86_400_000);
    const [dup] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.contactId, i.contactId), eq(tasks.status, 'open'), isNull(tasks.deletedAt), gt(tasks.createdAt, since), eq(tasks.title, title))).limit(1);
    if (dup) return false;
    const dueAt = new Date(i.now.getTime() + FOLLOW_UP_TASK_DUE_MS);
    const [t] = await tx
      .insert(tasks)
      .values({ title, description: `Llegó por el formulario «${i.form.name}». Escríbele o llámalo cuanto antes.`, dueAt, assigneeId: i.ownerId, contactId: i.contactId, createdBy: i.ownerId })
      .returning({ id: tasks.id });
    await writeAudit(tx, { entityType: 'task', entityId: t!.id, newValue: { title, due_at: dueAt.toISOString(), assignee_id: i.ownerId, contact_id: i.contactId, has_description: true }, source: 'api' });
    await this.taskNotices.assignedBySystem(tx, { taskId: t!.id, assigneeId: i.ownerId });
    return true;
  }
}
