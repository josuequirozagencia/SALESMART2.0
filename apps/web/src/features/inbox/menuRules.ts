import type { ChatMessage, Conversation } from '../../lib/types';

/**
 * Qué se puede hacer con cada mensaje (menú de mensajes, Fase 1): reglas puras, para que el menú, los botones de la burbuja y las pruebas digan lo mismo. La interfaz solo OFRECE:
 * el servidor vuelve a verificar cada acción.
 */

/** ¿Se puede responder citando este mensaje? Solo uno que ya salió o llegó (el proveedor necesita su identificador), de una conversación en la que se puede escribir, abierta, con la ventana
 *  de 24 h abierta y que no sea de GoHighLevel, Messenger ni Instagram (no tienen citas). El servidor lo vuelve a verificar. */
export function canQuote(c: Conversation, m: ChatMessage): boolean {
  return !m.is_note && m.status !== 'queued' && m.status !== 'failed' && c.status !== 'closed' && c.can.reply && c.window.open && c.channel.kind !== 'ghl' && (c.channel.kind !== 'social' || c.channel.network === 'whatsapp');
}

/** Reaccionar: solo WhatsApp oficial, dentro de la ventana de 24 h y quien puede responder. */
export function canReactIn(c: Conversation): boolean {
  return c.can.reply && c.window.open && (c.channel.kind ?? 'whatsapp') === 'whatsapp';
}

/** Lo que «Copiar» se lleva: el texto (o el pie del archivo) y, sin él, la transcripción de la nota de voz. Null: no hay nada que copiar y la opción no aparece. */
export function copyableText(m: ChatMessage): string | null {
  if (m.text && m.text.trim() !== '') return m.text;
  const t = m.transcript?.text;
  return t && t.trim() !== '' ? t : null;
}

export interface MenuOptions {
  info: boolean;
  reply: boolean;
  copy: string | null;
  react: boolean;
}

export function menuOptions(c: Conversation, m: ChatMessage): MenuOptions {
  // Notas internas: solo «Copiar» (no salen al cliente: ni se citan ni se reacciona; editarlas o borrarlas no existe)
  if (m.is_note) return { info: false, reply: false, copy: copyableText(m), react: false };
  return { info: true, reply: canQuote(c, m), copy: copyableText(m), react: m.direction === 'in' && canReactIn(c) };
}

/** ¿Hay algo que ofrecer? Sin nada, no hay menú (ni flechita). */
export const hasMenu = (o: MenuOptions): boolean => o.info || o.reply || o.copy !== null || o.react;

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const GAP = 6;
const EDGE = 8;

/**
 * Dónde poner el menú sin salirse de la zona visible (con el teclado abierto, `view` es solo lo que queda a la vista). Con un punto (clic derecho) nace ahí y se voltea si no cabe;
 * con un rectángulo (la flechita o la burbuja) va debajo y, si no cabe, encima. `alignEnd` lo alinea por la derecha (mensajes nuestros).
 */
export function placeMenu(view: Box, size: { width: number; height: number }, at: { point: { x: number; y: number } } | { rect: Box; alignEnd: boolean }): { left: number; top: number } {
  const right = view.left + view.width - EDGE;
  const bottom = view.top + view.height - EDGE;
  const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(v, Math.max(min, max)));
  let left: number;
  let top: number;
  if ('point' in at) {
    left = at.point.x + size.width > right ? at.point.x - size.width : at.point.x;
    top = at.point.y + size.height > bottom ? at.point.y - size.height : at.point.y;
  } else {
    const { rect, alignEnd } = at;
    left = alignEnd ? rect.left + rect.width - size.width : rect.left;
    const below = rect.top + rect.height + GAP;
    const above = rect.top - GAP - size.height;
    top = below + size.height <= bottom ? below : above >= view.top + EDGE ? above : bottom - size.height;
  }
  return { left: clamp(left, view.left + EDGE, right - size.width), top: clamp(top, view.top + EDGE, bottom - size.height) };
}
