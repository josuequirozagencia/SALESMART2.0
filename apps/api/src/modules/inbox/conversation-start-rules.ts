import { DAY_MS, type SocialNetwork } from '../conversations';

/**
 * Por qué conexiones se le puede escribir PRIMERO a un contacto y cómo (ADR-85, fase 2). Funciones puras: las usan las opciones que ve la persona y el envío, así dicen lo mismo.
 *  - WhatsApp por QR: texto libre.
 *  - WhatsApp oficial: plantilla aprobada; si el cliente escribió por esa conexión en las últimas 24 h, también texto libre.
 *  - WhatsApp vía Zernio: siempre plantilla aprobada.
 *  - Messenger, Instagram y GoHighLevel: no se puede escribir primero desde aquí.
 */
export type StartKind = 'qr' | 'official' | 'whatsapp_social' | 'other';
export type StartMode = 'text' | 'template' | 'both';
export type StartBlock = 'already_open' | 'attended' | 'unsupported' | 'disabled' | 'not_your_department' | 'session_down';

export interface StartChannelFacts {
  readonly provider: string;
  readonly network: SocialNetwork | null;
  /** La conexión y su cuenta en el proveedor están activas. */
  readonly active: boolean;
  /** Solo QR: la sesión del teléfono está abierta. */
  readonly sessionOpen: boolean;
  readonly departmentId: string | null;
  /** Puede usar cualquier conexión (quien ve toda la bandeja). */
  readonly anyDepartment: boolean;
  readonly myDepartments: ReadonlySet<string>;
  /** El último mensaje del cliente por esta conexión, también en conversaciones ya finalizadas: de ahí sale la ventana de 24 h. */
  readonly lastInboundAt: Date | null;
  /** La conversación abierta del contacto en esta conexión, y si la persona puede verla. */
  readonly open: { readonly visible: boolean } | null;
}

export interface StartRule {
  readonly kind: StartKind;
  readonly mode: StartMode | null;
  readonly blocked: StartBlock | null;
  readonly reason: string | null;
}

export const START_BLOCK_TEXT: Readonly<Record<Exclude<StartBlock, 'unsupported'>, string>> = {
  already_open: 'Ya hay una conversación abierta por esta conexión',
  attended: 'Otra persona atiende a este contacto por esta conexión',
  disabled: 'Esta conexión está desactivada o desconectada',
  not_your_department: 'Esta conexión no es de tus departamentos',
  session_down: 'La sesión de WhatsApp por QR está caída: el administrador debe reconectarla en Configuración › Conexiones',
};

export const kindOf = (provider: string, network: SocialNetwork | null): StartKind => (provider === 'evolution' || provider === 'waha' ? 'qr' : provider === 'meta_cloud' ? 'official' : provider === 'zernio' && network === 'whatsapp' ? 'whatsapp_social' : 'other');

export const unsupportedText = (provider: string): string =>
  provider === 'ghl' ? 'Por GoHighLevel no se puede escribir primero desde aquí' : 'Messenger e Instagram no permiten escribir primero: el cliente tiene que escribirte antes';

export const windowIsOpen = (lastInboundAt: Date | null, now: Date): boolean => lastInboundAt !== null && now.getTime() - lastInboundAt.getTime() < DAY_MS;

export function startRule(f: StartChannelFacts, now: Date): StartRule {
  const kind = kindOf(f.provider, f.network);
  const mode: StartMode | null = kind === 'qr' ? 'text' : kind === 'whatsapp_social' ? 'template' : kind === 'official' ? (windowIsOpen(f.lastInboundAt, now) ? 'both' : 'template') : null;
  const blockedBy = (blocked: StartBlock): StartRule => ({ kind, mode, blocked, reason: blocked === 'unsupported' ? unsupportedText(f.provider) : START_BLOCK_TEXT[blocked] });
  // Una conversación ya abierta manda sobre todo lo demás: se abre esa (o se explica quién la tiene) aunque la conexión esté caída
  if (f.open) return blockedBy(f.open.visible ? 'already_open' : 'attended');
  if (kind === 'other') return blockedBy('unsupported');
  if (!f.active) return blockedBy('disabled');
  if (!f.anyDepartment && (f.departmentId === null || !f.myDepartments.has(f.departmentId))) return blockedBy('not_your_department');
  if (kind === 'qr' && !f.sessionOpen) return blockedBy('session_down');
  return { kind, mode, blocked: null, reason: null };
}

/** Por qué a un contacto no se le puede escribir primero por ninguna conexión. */
export type StartContactBlock = 'opted_out' | 'no_phone';

export const START_CONTACT_TEXT: Readonly<Record<StartContactBlock, string>> = {
  opted_out: 'El contacto pidió no ser contactado («No contactar»)',
  no_phone: 'El contacto no tiene teléfono, así que no se le puede escribir primero. Quien solo aparece con un nombre de usuario o un código de WhatsApp tiene que escribirte antes',
};

export const startContactBlock = (c: { consent: string; phone: string | null }): StartContactBlock | null => (c.consent === 'revoked' ? 'opted_out' : c.phone === null ? 'no_phone' : null);
