/**
 * Qué admite cada conexión para ESCRIBIR al cliente. Funciones PURAS: la usan el redactor (permisos y avisos), el despachador (que decide al momento de enviar) y los mensajes automáticos,
 * para que todos digan lo mismo.
 *  - WhatsApp oficial (Meta): mensajes libres solo dentro de las 24 h del último mensaje del cliente; fuera, plantillas.
 *  - Puente de Zernio (ADR-82): WhatsApp, 24 h y fuera de ellas plantillas desde la Bandeja (82.4a). Messenger e Instagram, 24 h libres y, hasta 7 días, solo lo que una PERSONA escribe en ese momento
 *    (etiqueta «agente humano» de Meta): nunca el agente de IA, las automatizaciones, los programados ni los seguimientos.
 *  - GoHighLevel y WhatsApp por QR: sin ventana (cada uno tiene sus propias reglas).
 */
export type SocialNetwork = 'facebook' | 'instagram' | 'whatsapp';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Hasta cuándo Meta deja que una persona escriba en Messenger o Instagram con la etiqueta «agente humano». */
export const HUMAN_AGENT_MS = 7 * DAY_MS;

/** La red de una cuenta conectada con Zernio; null en cualquier otra conexión. */
export const networkOf = (provider: string, settings: Record<string, unknown>): SocialNetwork | null => {
  const p = provider === 'zernio' ? settings['platform'] : null;
  return p === 'facebook' || p === 'instagram' || p === 'whatsapp' ? p : null;
};

/** ¿El canal tiene la ventana de 24 h de Meta? */
export const hasWindow = (provider: string): boolean => provider !== 'ghl' && provider !== 'evolution' && provider !== 'waha';

/** ¿Pueden los envíos AUTOMÁTICOS (recordatorios de citas) usar plantillas? Hoy solo por la conexión oficial; por Zernio las envía una persona desde la Bandeja (82.4a). */
export const supportsTemplates = (provider: string): boolean => provider === 'meta_cloud';

/** ¿La conexión admite enviar plantillas de WhatsApp? La oficial y WhatsApp vía Zernio. Lo usan las reglas de Automatizaciones; los recordatorios de citas siguen con `supportsTemplates`. */
export const supportsTemplateSend = (provider: string, network: SocialNetwork | null): boolean => provider === 'meta_cloud' || (provider === 'zernio' && network === 'whatsapp');

/** Marca el identificador de una conversación que aún no existe en el proveedor social: se abre con la primera plantilla (ADR-85). */
export const NEW_SOCIAL_PEER = 'new:';

export const allowsHumanAgent = (provider: string, network: SocialNetwork | null): boolean => provider === 'zernio' && (network === 'facebook' || network === 'instagram');

/** `free`: cualquier mensaje · `human_agent`: solo porque lo escribió una persona ahora · `closed`: no se puede escribir texto libre. */
export type SendPolicy = 'free' | 'human_agent' | 'closed';

export function sendPolicy(i: { provider: string; network: SocialNetwork | null; lastInboundAt: Date | null; now: Date; typedByPerson: boolean }): SendPolicy {
  if (!hasWindow(i.provider)) return 'free';
  if (!i.lastInboundAt) return 'closed';
  const age = i.now.getTime() - i.lastInboundAt.getTime();
  if (age < DAY_MS) return 'free';
  return i.typedByPerson && allowsHumanAgent(i.provider, i.network) && age < HUMAN_AGENT_MS ? 'human_agent' : 'closed';
}

/** Por qué no se puede escribir texto libre, con palabras de la persona. */
export function windowClosedText(i: { provider: string; network: SocialNetwork | null; lastInboundAt: Date | null; now: Date }): string {
  if (allowsHumanAgent(i.provider, i.network)) {
    const beyond = !i.lastInboundAt || i.now.getTime() - i.lastInboundAt.getTime() >= HUMAN_AGENT_MS;
    return beyond
      ? 'Pasaron más de 7 días desde el último mensaje del cliente: Meta ya no permite escribirle hasta que vuelva a escribir'
      : 'Pasaron más de 24 horas desde el último mensaje del cliente: hasta los 7 días solo puede escribirle una persona, a mano';
  }
  return 'Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp solo permite escribirle con una plantilla aprobada';
}
