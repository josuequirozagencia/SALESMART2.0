import type { Conversation } from '../../lib/types';

/**
 * El canal de una conversación visto como pieza visual (ADR-88): nombre legible, letra que entra en el badge del avatar y color del anillo y del badge. Es solo
 * presentación — ninguna regla de negocio depende de aquí; esas viven en `inboxFormat.ts` (`channelTag`, `humanOnly`…).
 *
 * Los colores pasan AA como superficie (no son texto): blanco sobre cada fondo está entre 3,3 y 3,9 (WCAG 1.4.11 pide ≥ 3 para elementos no textuales).
 */
export interface ChannelLook {
  /** Nombre humano para el `aria-label` y el `title`. */
  label: string;
  /** Letra blanca del badge; una sola sirve en 16 px sin recortarse. */
  letter: string;
  /** Hex del anillo y del badge. */
  color: string;
}

/** Fallback neutro cuando el canal no se reconoce; no debería verse en producción. */
const UNKNOWN: ChannelLook = { label: 'Canal', letter: '?', color: '#878787' };

const WHATSAPP: ChannelLook = { label: 'WhatsApp', letter: 'W', color: '#1D9E75' };
const QR: ChannelLook = { label: 'WhatsApp por QR', letter: 'Q', color: '#7F77DD' };
const GHL: ChannelLook = { label: 'GoHighLevel', letter: 'G', color: '#4A90E2' };
const MESSENGER: ChannelLook = { label: 'Messenger', letter: 'M', color: '#378ADD' };
const INSTAGRAM: ChannelLook = { label: 'Instagram', letter: 'I', color: '#D4537E' };
const WHATSAPP_ZERNIO: ChannelLook = { label: 'WhatsApp (vía Zernio)', letter: 'W', color: '#1D9E75' };

export function channelLook(channel: Conversation['channel']): ChannelLook {
  const kind = channel.kind;
  if (kind === 'qr') return QR;
  if (kind === 'ghl') return GHL;
  if (kind === 'social') {
    const n = channel.network;
    if (n === 'facebook') return MESSENGER;
    if (n === 'instagram') return INSTAGRAM;
    if (n === 'whatsapp') return WHATSAPP_ZERNIO;
    return UNKNOWN;
  }
  return WHATSAPP;
}
