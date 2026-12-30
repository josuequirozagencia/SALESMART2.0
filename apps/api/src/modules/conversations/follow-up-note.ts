import { inArray } from 'drizzle-orm';
import { messages, type TenantTx } from '../../db';

/** Dónde guarda la nota de un seguimiento sus datos (`messages.meta`): el paso, el agente y los mensajes que creó. */
export const FOLLOW_UP_NOTE = 'follow_up_note';

export interface FollowUpNote {
  step: number;
  agent: string;
  /** Lo que sigue al nombre del agente: la plantilla, los archivos, la automatización. */
  detail: string;
  message_ids: string[];
}
export type FollowUpNoteState = 'pending' | 'sent' | 'failed' | 'partial';

/** Cómo va lo que envió el paso, según el estado REAL de sus mensajes. */
export function followUpNoteState(statuses: readonly string[]): FollowUpNoteState {
  const failed = statuses.filter((s) => s === 'failed').length;
  if (failed > 0) return failed === statuses.length ? 'failed' : 'partial';
  return statuses.includes('queued') ? 'pending' : 'sent';
}

export function followUpNoteText(n: Pick<FollowUpNote, 'step' | 'agent' | 'detail'>, state: FollowUpNoteState): string {
  const by = `el agente ${n.agent}${n.detail}`;
  const text = {
    pending: `Seguimiento ${n.step} en cola para salir. Lo preparó ${by}`,
    sent: `Seguimiento ${n.step} enviado por ${by}`,
    failed: `Seguimiento ${n.step} NO salió. Lo preparó ${by}. El motivo está en el mensaje`,
    partial: `Seguimiento ${n.step} salió incompleto: una parte no se envió. Lo preparó ${by}. El motivo está en el mensaje`,
  }[state];
  return text.slice(0, 2000);
}

function noteOf(meta: Record<string, unknown>): FollowUpNote | null {
  const n = meta[FOLLOW_UP_NOTE] as Partial<FollowUpNote> | null | undefined;
  return n && typeof n.step === 'number' && typeof n.agent === 'string' && typeof n.detail === 'string' && Array.isArray(n.message_ids) && n.message_ids.length > 0 ? (n as FollowUpNote) : null;
}

/**
 * El texto al día de las notas de seguimiento de una página del hilo. Se DERIVA al leer: un mensaje puede fallar minutos después de crearse, o salir más tarde con «Reintentar», y la nota no
 * puede decir otra cosa que el mensaje. Las notas anteriores a este cambio no traen los datos y conservan su texto.
 */
export async function followUpNoteTexts(tx: TenantTx, rows: ReadonlyArray<{ id: string; kind: string; meta: Record<string, unknown> }>): Promise<Map<string, string>> {
  const notes = rows.flatMap((r) => {
    const note = r.kind === 'note' ? noteOf(r.meta) : null;
    return note ? [{ id: r.id, note }] : [];
  });
  if (notes.length === 0) return new Map();
  const found = await tx.select({ id: messages.id, status: messages.status }).from(messages).where(inArray(messages.id, [...new Set(notes.flatMap((n) => n.note.message_ids))]));
  const status = new Map(found.map((f) => [f.id, f.status]));
  return new Map(notes.map(({ id, note }) => [id, followUpNoteText(note, followUpNoteState(note.message_ids.map((m) => status.get(m)).filter((s): s is string => s !== undefined)))]));
}
