import type { EvolutionConnectionState } from '../channels';
import type { MediaKind, SentMessage } from '../channels';

/**
 * Puerto de la sesión de WhatsApp por QR (M9.6, ADR-54/ADR-31; canal NO OFICIAL). Aparte del puerto de Meta a propósito (decisión 1 de M9.6a): el QR no tiene plantillas, firma ni token por
 * número; tiene una INSTANCIA que se vincula escaneando un QR, un estado de sesión que se cae, y una clave global que es de la plataforma. El núcleo solo ve los tipos normalizados: ningún módulo
 * importa nada de Evolution. Cada implementación (Evolution, el fake) cumple el mismo contract test.
 */

/** Las credenciales de la PLATAFORMA (las guarda el Súper Admin en «Proveedores»; nunca van al navegador ni a un log). */
export interface QrCredentials {
  readonly baseUrl: string;
  readonly apiKey: string;
}

/**
 * `not_configured` el proveedor no acepta la clave o no hay credenciales · `not_found` la instancia no existe · `session_down` la sesión de WhatsApp no está abierta (hay que escanear otro QR; el mensaje
 * debe esperar) · `unavailable` el servidor de Evolution no respondió (se puede reintentar) · `rate_limited` límite (se puede reintentar) · `recipient_invalid` el número no puede recibir ·
 * `unsupported` este tipo de mensaje no se puede enviar por QR · `rejected` cualquier otro rechazo.
 */
export type QrErrorCode = 'not_configured' | 'not_found' | 'session_down' | 'unavailable' | 'rate_limited' | 'recipient_invalid' | 'unsupported' | 'rejected';

/** ¿Tiene sentido volver a intentar el mismo envío más tarde? Una sesión caída también espera: el mensaje no se pierde ni se reenvía por otra vía. */
export const isRetryableQr = (code: QrErrorCode): boolean => code === 'unavailable' || code === 'rate_limited' || code === 'session_down';

/** Fallo del proveedor traducido a un código nuestro. El mensaje NUNCA lleva la clave, el teléfono ni el texto del cliente. */
export class QrSessionError extends Error {
  constructor(
    readonly code: QrErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'QrSessionError';
  }
}

export interface QrCodeResult {
  /** La imagen del QR (PNG en base64, con o sin prefijo `data:`), o null si la sesión ya está abierta o aún no hay QR. */
  readonly base64: string | null;
  readonly state: EvolutionConnectionState;
}

/** El mensaje al que una respuesta cita (v13 S3.3); misma forma que `QuotedMessage` del WhatsApp oficial (el módulo QR no importa el de canales). */
export interface QrQuoted {
  readonly externalId: string;
  readonly fromMe: boolean;
  readonly text: string | null;
}

export interface QrSendMedia {
  /** Teléfono de destino en dígitos (sin «+»). */
  readonly to: string;
  readonly kind: MediaKind;
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly filename: string | null;
  readonly caption: string | null;
}

/** Un envío aceptado. `remoteJid` es el chat donde WhatsApp dejó el mensaje: hace falta para poder editarlo o eliminarlo después. */
export interface QrSent extends SentMessage {
  readonly remoteJid: string | null;
}

/** Un mensaje NUESTRO que ya salió, tal como WhatsApp lo identifica. */
export interface QrSentTarget {
  readonly externalId: string;
  readonly remoteJid: string;
}

/** Lo que Evolution guarda de los mensajes recientes de una sesión (v19 B3): cada registro tiene la misma forma que el `data` de un aviso `messages.upsert`. */
export interface QrRecentMessages {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  /** Había más mensajes dentro del periodo que el tope pedido: quien llama debe decirlo (la recuperación no es completa). */
  readonly truncated: boolean;
}

export interface QrSessionProvider {
  readonly name: 'evolution' | 'waha' | 'fake';
  /** Crea la instancia y le dice a qué dirección avisar. `webhookUrl` ya lleva el token: es un secreto. Lanza `QrSessionError`. */
  createInstance(credentials: QrCredentials, input: { instance: string; webhookUrl: string }): Promise<void>;
  /** Pide un QR nuevo (dura ~30 s; un QR sin escanear se agota tras unas renovaciones). */
  requestQr(credentials: QrCredentials, instance: string): Promise<QrCodeResult>;
  /** El estado de la sesión AHORA (el latido lo usa porque los avisos pueden perderse). */
  state(credentials: QrCredentials, instance: string): Promise<EvolutionConnectionState>;
  /** El teléfono y el nombre de perfil de la sesión abierta, para cuando ningún aviso los trajo (el latido lo pregunta una vez). Solo WAHA; Evolution los da en su aviso de conexión. */
  identity?(credentials: QrCredentials, instance: string): Promise<{ phone: string | null; profileName: string | null } | null>;
  /** Cierra la sesión de WhatsApp de la instancia (el teléfono queda desvinculado). */
  logout(credentials: QrCredentials, instance: string): Promise<void>;
  /** Borra la instancia en Evolution. Una instancia que ya no existe NO es un error. */
  deleteInstance(credentials: QrCredentials, instance: string): Promise<void>;
  /** Pide a una sesión ya creada los avisos que se añadieron después; devuelve si cambió algo (la sesión se reinicia sin volver a escanear). Solo WAHA. */
  syncEvents?(credentials: QrCredentials, instance: string): Promise<boolean>;
  /** La dirección de la foto de perfil de un número (dígitos, sin «+»), o null si no tiene foto o su privacidad no la deja ver. Falla igual que el resto (sesión caída, clave…). */
  fetchProfilePicture(credentials: QrCredentials, instance: string, phone: string): Promise<string | null>;
  /**
   * Los mensajes (entrantes y escritos desde el teléfono) que Evolution guardó desde `sinceMs` (v19 B3, «ponerse al día»): sirve para recuperar lo que un aviso perdido dejó sin llegar. Solo lectura.
   * A lo sumo `maxRecords` registros, los más recientes primero; `truncated` avisa si quedaron más. Falla igual que el resto (sesión caída, clave…).
   */
  listRecentMessages(credentials: QrCredentials, instance: string, input: { sinceMs: number; maxRecords: number }): Promise<QrRecentMessages>;
  sendText(credentials: QrCredentials, instance: string, input: { to: string; text: string; replyTo?: QrQuoted | undefined }): Promise<QrSent>;
  sendMedia(credentials: QrCredentials, instance: string, input: QrSendMedia): Promise<QrSent>;
  /** Descarga segura de un archivo de la instancia (WAHA: el webhook entrega una URL efímera). */
  downloadMedia?(credentials: QrCredentials, url: string, maxBytes: number): Promise<{ base64: string; mimeType: string } | null>;
  /** Cambia el texto de un mensaje nuestro ya enviado (solo texto: Evolution no edita bien los archivos). El límite de 15 minutos lo pone quien llama. */
  editText(credentials: QrCredentials, instance: string, input: QrSentTarget & { text: string }): Promise<void>;
  /** «Eliminar para todos» un mensaje nuestro ya enviado. WhatsApp no confirma que se haya borrado en el teléfono del cliente. */
  deleteForEveryone(credentials: QrCredentials, instance: string, input: QrSentTarget): Promise<void>;
  /**
   * Indicador de escribiendo (v34): avisa a WhatsApp que estamos escribiendo (`composing`) o que dejamos de hacerlo (`paused`) en el chat de ese número. Mejor esfuerzo: quien llama nunca
   * debe dejar que un fallo aquí tumbe nada más (no es un envío). Opcional porque el fake de pruebas no necesita implementarlo de verdad.
   */
  setPresence?(credentials: QrCredentials, instance: string, input: { to: string; state: 'composing' | 'paused' }): Promise<void>;
}

export const QR_SESSION = Symbol('QR_SESSION');
export const QR_SESSION_ADAPTERS = Symbol('QR_SESSION_ADAPTERS');
export type QrProviderName = 'evolution' | 'waha';
export type QrSessionAdapters = Readonly<Record<QrProviderName, QrSessionProvider>>;
