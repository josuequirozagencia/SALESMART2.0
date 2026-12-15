/**
 * Puerto del proveedor que conecta las cuentas de Facebook, Instagram y WhatsApp de cada empresa (ADR-82: Zernio como puente hasta la conexión directa con Meta). El núcleo no conoce a Zernio:
 * solo estos tipos. La clave es de la PLATAFORMA y llega como argumento (la lee el servicio de «Proveedores»); ningún adaptador la guarda ni la registra.
 * Los mensajes entran por el webhook (82.2; su formato lo lee `channels/zernio-webhook`); aquí están la descarga de sus archivos y el envío (82.3).
 */
import type { CreatedTemplate, NewTemplate, NormalizedTemplate, TemplateSendComponent } from '../channels';

export const SOCIAL_PROVIDER = Symbol('SOCIAL_PROVIDER');

export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'whatsapp'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

/** `coexistence`: el número sigue funcionando en la app WhatsApp Business del teléfono. `api`: el número queda solo en la API. */
export type WhatsappOnboarding = 'coexistence' | 'api';

/** Identificadores que se aceptan de un proveedor (van en direcciones y en la base): nada que pueda cambiar una ruta. */
export const SOCIAL_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
/** La forma de un identificador de conversación: va en la dirección, así que nada de barras ni de «..». */
export const SOCIAL_CONVERSATION_SHAPE = /^(?!\.{1,2}$)[A-Za-z0-9_.:=-]{1,200}$/;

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
  | 'in_progress' // el mismo envío (misma llave) está en curso
  | 'thread_not_owned' // otra aplicación de la página tiene el control de la conversación
  | 'attachment_fetch' // el proveedor no pudo bajar el archivo que le dimos
  | 'media_unavailable' // el archivo ya no está (enlace vencido)
  | 'media_too_large'
  | 'media_blocked'; // la dirección del archivo no es de un origen admitido

/** Error del proveedor SIN su texto: podría repetir datos del cliente o de la clave. */
export class SocialError extends Error {
  constructor(
    readonly code: SocialErrorCode,
    readonly retryAfterSeconds?: number,
    /** El código corto del proveedor (letras, números y `_`), solo para el registro del servidor. */
    readonly providerCode?: string,
    /** Solo al CREAR una plantilla: la explicación de Meta, para mostrársela a quien la escribió. No se registra. */
    readonly detail?: string,
  ) {
    super(`proveedor social: ${code}`);
    this.name = 'SocialError';
  }
}

export type SocialAttachmentType = 'image' | 'video' | 'audio' | 'file';

/** Un archivo en el encabezado de una plantilla de WhatsApp, por un enlace firmado de vida corta (Zernio v2 lo descarga él mismo; sin subida previa). */
export interface SocialHeaderMedia {
  readonly kind: 'image' | 'video' | 'document';
  readonly url: string;
  readonly filename: string | null;
}

export interface SocialSendInput {
  readonly accountId: string;
  /** La conversación en el proveedor: a ella se le responde. */
  readonly conversationId: string;
  readonly text: string | null;
  /** Un archivo, por un enlace firmado de vida corta que el proveedor descarga. */
  readonly attachment: { readonly url: string; readonly type: SocialAttachmentType; readonly name: string | null; /** Un audio OGG/Opus de WhatsApp que sale como nota de voz. */ readonly voiceNote?: boolean } | null;
  /** El mensaje que se cita (solo WhatsApp). */
  readonly replyToId: string | null;
  /** Messenger e Instagram pasadas las 24 h: etiqueta «agente humano» de Meta. Solo para lo que una persona escribió en ese momento. */
  readonly humanAgent: boolean;
  /** Repetir el mismo envío con la misma llave no manda dos mensajes. */
  readonly idempotencyKey: string;
  /** Una plantilla aprobada de WhatsApp (82.4a): va sola, sin texto ni archivo, y sale dentro o fuera de las 24 h. Con `headerMedia`, lleva un archivo en el encabezado (API v2 de Zernio). */
  readonly template?: { readonly name: string; readonly language: string; readonly components: readonly TemplateSendComponent[]; readonly headerMedia?: SocialHeaderMedia | null } | null;
}

/** Abrir una conversación de WhatsApp con alguien con quien aún no hay una en el proveedor (ADR-85): solo con una plantilla aprobada. */
export interface SocialStartInput {
  readonly accountId: string;
  /** El teléfono del cliente, solo dígitos con el código de país. */
  readonly participantId: string;
  readonly template: { readonly name: string; readonly language: string; readonly components: readonly TemplateSendComponent[] };
  /** El proveedor NO documenta que la respete al abrir: quien llama no debe reintentar solo un envío de resultado dudoso. */
  readonly idempotencyKey: string;
}

export interface SocialStarted {
  /** La conversación en el proveedor: de aquí en adelante se le responde a ella. */
  readonly conversationId: string;
  /** El identificador del mensaje, si lo informó. */
  readonly messageId: string | null;
}

export interface SocialSent {
  /** Los identificadores de Meta de lo enviado; en Messenger e Instagram un archivo con texto sale como DOS mensajes (primero el archivo). */
  readonly messageIds: readonly [string, ...string[]];
  /** El archivo salió pero el texto no. */
  readonly textFailed: boolean;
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
  /** Escribe en una conversación (82.3): texto, un archivo o, en WhatsApp, una plantilla aprobada (82.4a). */
  sendMessage(apiKey: string, input: SocialSendInput): Promise<SocialSent>;
  /** Abre la conversación de WhatsApp con una plantilla aprobada (ADR-85). Si ya existía en el proveedor, la plantilla entra en ella. */
  startConversation(apiKey: string, input: SocialStartInput): Promise<SocialStarted>;
  /** Las plantillas de una cuenta de WhatsApp, de cualquier estado (82.4a). */
  listTemplates(apiKey: string, accountId: string): Promise<readonly NormalizedTemplate[]>;
  /** Crea una plantilla en la cuenta de WhatsApp; Meta la revisa. `rejected` con `detail` si no la aceptó. */
  createTemplate(apiKey: string, accountId: string, template: NewTemplate): Promise<CreatedTemplate>;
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
  sendMessage(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  startConversation(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  listTemplates(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
  createTemplate(): Promise<never> {
    return Promise.reject(new SocialError('not_configured'));
  }
}
