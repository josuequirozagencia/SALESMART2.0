/**
 * Puerto del proveedor que conecta las cuentas de Facebook, Instagram y WhatsApp de cada empresa (ADR-82: Zernio como puente hasta la conexión directa con Meta). El núcleo no conoce a Zernio:
 * solo estos tipos. La clave es de la PLATAFORMA y llega como argumento (la lee el servicio de «Proveedores»); ningún adaptador la guarda ni la registra.
 * Los mensajes entran por el webhook (82.2; su formato lo lee `channels/zernio-webhook`); aquí solo está la descarga de sus archivos. El envío se añade en 82.3.
 */
export const SOCIAL_PROVIDER = Symbol('SOCIAL_PROVIDER');

export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'whatsapp'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

/** `coexistence`: el número sigue funcionando en la app WhatsApp Business del teléfono. `api`: el número queda solo en la API. */
export type WhatsappOnboarding = 'coexistence' | 'api';

/** Identificadores que se aceptan de un proveedor (van en direcciones y en la base): nada que pueda cambiar una ruta. */
export const SOCIAL_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

export interface SocialAccountInfo {
  readonly accountId: string;
  readonly profileId: string;
  /** La red de la cuenta; una que no manejamos llega tal cual y el servicio la ignora. */
  readonly platform: string;
  readonly platformUserId: string | null;
  readonly username: string | null;
  readonly displayName: string | null;
  /** false: la cuenta está desconectada en el proveedor. */
  readonly active: boolean;
  /** La autorización venció o fue retirada: hay que volver a autorizar. */
  readonly needsReconnect: boolean;
}

export type SocialErrorCode =
  | 'not_configured'
  | 'unauthorized' // la clave de la plataforma no sirve
  | 'payment_required' // la cuenta de la plataforma con el proveedor necesita pagar o subir de plan
  | 'rate_limited'
  | 'not_found'
  | 'rejected' // el proveedor rechazó el pedido (datos o permisos)
  | 'unavailable' // no respondió o falló
  | 'media_unavailable' // el archivo ya no está (enlace vencido)
  | 'media_too_large'
  | 'media_blocked'; // la dirección del archivo no es de un origen admitido

/** Error del proveedor SIN su texto: podría repetir datos del cliente o de la clave. */
export class SocialError extends Error {
  constructor(
    readonly code: SocialErrorCode,
    readonly retryAfterSeconds?: number,
  ) {
    super(`proveedor social: ${code}`);
    this.name = 'SocialError';
  }
}

export interface SocialMessagingProvider {
  readonly name: string;
  /** Crea el perfil (el «cajón» de una empresa en el proveedor). Repetirlo con el mismo `externalId` devuelve el que ya existe. */
  createProfile(apiKey: string, input: { externalId: string; name: string }): Promise<{ profileId: string }>;
  /** La dirección a la que hay que mandar el navegador de la persona para que autorice su cuenta. Solo pide permisos de mensajería. */
  connectUrl(apiKey: string, input: { platform: SocialPlatform; profileId: string; redirectUrl: string; whatsappOnboarding?: WhatsappOnboarding | undefined; reconnectAccountId?: string | undefined }): Promise<{ url: string }>;
  /** Las cuentas que el proveedor tiene en ese perfil: es la ÚNICA fuente de verdad de una conexión (lo que vuelve en la dirección del navegador no está firmado). */
  listAccounts(apiKey: string, profileId: string): Promise<readonly SocialAccountInfo[]>;
  /** Desconecta la cuenta. Que ya no exista no es un error. */
  disconnectAccount(apiKey: string, accountId: string): Promise<void>;
  /** Baja un archivo que mandó un cliente desde el enlace del aviso: solo orígenes admitidos y hasta `maxBytes`. */
  downloadMedia(apiKey: string, url: string, maxBytes: number): Promise<{ bytes: Buffer; mimeType: string | null }>;
}

/** Sin proveedor (`ZERNIO_PROVIDER=none`): todo responde «no configurado». */
export class NoSocialProvider implements SocialMessagingProvider {
  readonly name = 'none';
  createProfile(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  connectUrl(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  listAccounts(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  disconnectAccount(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  downloadMedia(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
}
