/**
 * Puerto de salida de eventos a Meta (Conversions API). Ningún módulo importa el SDK ni el cliente HTTP de Meta: solo este contrato (adaptadores, CLAUDE.md).
 * Las credenciales son de CADA empresa (dataset y token, M6.4): el adaptador no guarda ninguna, las recibe en cada llamada.
 */
export type CapiEventType = 'Lead' | 'CompleteRegistration' | 'Schedule' | 'Purchase' | 'SaleCanceled';

export interface CapiEvent {
  /** Estable: Meta lo usa para no duplicar y nosotros para no encolar dos veces. */
  eventId: string;
  type: CapiEventType;
  eventTime: Date;
  /** Cuerpo del evento tal como se enviará (datos de usuario ya con huella SHA-256: nunca el teléfono en claro). */
  payload: Record<string, unknown>;
}

/** Credenciales de UNA empresa para la API de Conversiones. `testEventCode`: con él los eventos van a «Eventos de prueba» y no se cuentan. */
export interface CapiCredentials {
  datasetId: string;
  accessToken: string;
  testEventCode?: string | null;
}

/** Fallo de envío. `retryable`: si se puede reintentar (red, 5xx, límite) o es definitivo (credenciales, datos rechazados). El mensaje NO debe llevar secretos. */
export class CapiSendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** El fallo es de las credenciales (token vencido o sin permiso, dataset inexistente): hay que corregirlas, reintentar no sirve. */
    readonly credentials = false,
    /** `fbtrace_id` de Meta, si lo dio: es lo que pide su soporte para rastrear una petición. */
    readonly traceId: string | null = null,
  ) {
    super(message);
    this.name = 'CapiSendError';
  }
}

/** Lo que Meta contestó al aceptar un evento: cuántos dijo que recibió y su código de seguimiento. */
export interface CapiDelivery {
  eventsReceived: number;
  traceId: string | null;
}

/** Nombres que Meta da a un anuncio, su conjunto y su campaña (v20, ADR-55 enmienda). Solo lectura. */
export interface AdNames {
  adName: string | null;
  adsetId: string | null;
  adsetName: string | null;
  campaignId: string | null;
  campaignName: string | null;
}

export interface CapiProvider {
  /** `none` = sin proveedor configurado: el job no envía y los eventos quedan pendientes. */
  readonly kind: 'none' | 'fake' | 'meta';
  /** ¿Necesita las credenciales de la empresa para enviar? (`meta` sí; el fake de pruebas no.) */
  readonly requiresCredentials: boolean;
  /** Solo resuelve si Meta CONFIRMA que recibió el evento (`events_received` ≥ 1); cualquier otra cosa lanza `CapiSendError`. */
  send(event: CapiEvent, credentials: CapiCredentials): Promise<CapiDelivery>;
  /** Comprueba que el dataset existe y que el token puede usarlo. Devuelve el nombre del dataset si Meta lo informa. Lanza `CapiSendError`. */
  verify(credentials: CapiCredentials): Promise<{ name: string | null }>;
  /**
   * Busca los nombres de hasta 50 anuncios por su id (Marketing API, solo lectura). Devuelve una entrada por id pedido: `null` = Meta no lo devuelve (borrado o sin acceso con este token).
   * Lanza `CapiSendError` si el token no puede leer anuncios (`credentials = true`) o Meta no responde.
   */
  lookupAds(adIds: readonly string[], credentials: CapiCredentials): Promise<Record<string, AdNames | null>>;
  /**
   * La imagen de hasta 50 anuncios (Marketing API, solo lectura), para la miniatura de «Escalamiento»: la imagen del creativo o, si es un video, su portada o un fotograma.
   * Devuelve una entrada por id pedido: `null` = sin imagen, borrado o sin acceso. Lanza `CapiSendError` solo si el token no sirve o Meta no responde.
   */
  lookupAdImages(adIds: readonly string[], credentials: CapiCredentials): Promise<Record<string, string | null>>;
  /**
   * Crea o recupera el dataset vinculado a una cuenta de WhatsApp Business (`POST /{cuenta}/dataset`): es donde Meta recibe los eventos de mensajería. Si la cuenta ya tenía uno, devuelve ese.
   * El token necesita los permisos de WhatsApp (`whatsapp_business_management` y `whatsapp_business_manage_events`). Lanza `CapiSendError`.
   */
  ensureMessagingDataset(wabaId: string, credentials: CapiCredentials): Promise<{ datasetId: string }>;
}

export const CAPI_PROVIDER = Symbol('CAPI_PROVIDER');

/** Sin proveedor configurado. */
export class NoCapiProvider implements CapiProvider {
  readonly kind = 'none' as const;
  readonly requiresCredentials = false;
  send(): Promise<CapiDelivery> {
    return Promise.reject(new CapiSendError('No hay proveedor de Conversions API configurado', false));
  }
  verify(): Promise<{ name: string | null }> {
    return Promise.reject(new CapiSendError('No hay proveedor de Conversions API configurado', false));
  }
  lookupAds(): Promise<Record<string, AdNames | null>> {
    return Promise.reject(new CapiSendError('No hay proveedor de Conversions API configurado', false));
  }
  lookupAdImages(): Promise<Record<string, string | null>> {
    return Promise.reject(new CapiSendError('No hay proveedor de Conversions API configurado', false));
  }
  ensureMessagingDataset(): Promise<{ datasetId: string }> {
    return Promise.reject(new CapiSendError('No hay proveedor de Conversions API configurado', false));
  }
}
