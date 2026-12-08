import type { QuickReplyAsset } from '../../lib/types';

/**
 * Borradores del redactor, uno por conversación y solo en memoria de esta sesión del navegador (ADR-60, Fase 5): al volver a la lista y reabrir la conversación, lo escrito sigue
 * ahí. No se guarda en el servidor ni en el almacenamiento del navegador (puede llevar datos del cliente) y se borra al enviar o al salir de la sesión.
 */
export interface Draft {
  text: string;
  mode: 'reply' | 'note';
  /** La respuesta rápida con archivos que está preparada (V25). */
  quick?: { replyId: string; assets: QuickReplyAsset[] } | null;
}

const drafts = new Map<string, Draft>();

export function readDraft(conversationId: string): Draft {
  return drafts.get(conversationId) ?? { text: '', mode: 'reply' };
}

export function writeDraft(conversationId: string, draft: Draft): void {
  if (draft.text === '' && draft.mode === 'reply' && !draft.quick) drafts.delete(conversationId);
  else drafts.set(conversationId, draft);
}

type Restore = (text: string) => void;
const restorers = new Map<string, Restore>();

/** El redactor abierto de esa conversación escucha lo que vuelve a él. Devuelve cómo dejar de escuchar. */
export function onRestoreText(conversationId: string, fn: Restore): () => void {
  restorers.set(conversationId, fn);
  return () => {
    if (restorers.get(conversationId) === fn) restorers.delete(conversationId);
  };
}

/** Lo que ya había escrito se conserva: el texto devuelto se agrega debajo. */
export function mergeRestored(current: string, restored: string): string {
  return current.trim() === '' ? restored : `${current.trimEnd()}\n\n${restored}`;
}

/** «Deshacer envío» (ADR-83): el texto vuelve al redactor de su conversación, esté abierto o no. */
export function restoreText(conversationId: string, text: string): void {
  const open = restorers.get(conversationId);
  if (open) return open(text);
  const cur = readDraft(conversationId);
  writeDraft(conversationId, { ...cur, mode: 'reply', text: mergeRestored(cur.text, text) });
}

/** Olvida todos los borradores (al cerrar sesión y entre pruebas). */
export function clearDrafts(): void {
  drafts.clear();
}
