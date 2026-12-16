import type { NormalizedInboundEvent } from '../conversations';

/**
 * Puerto de WhatsApp (ADR-02, ADR-50 #9). El núcleo —Inbox, conversaciones, CRM— solo habla con los tipos normalizados de `conversations`; ningún módulo
 * importa una forma de mensaje de un proveedor. Cada implementación (Meta Cloud, el fake de pruebas, mañana Evolution/QR) cumple el mismo contract test.
 * M5.1 define lo que usan las conexiones; M5.2 añade la verificación y la lectura de los avisos entrantes; M5.4 añadirá el envío.
 */

/** Credenciales de UN número (las descifra la bóveda justo antes de usarlas; nunca se registran). */
export interface WhatsAppCredentials {
  readonly accessToken: string;
}

/** Lo que el proveedor sabe de un número. */
export interface NumberInfo {
  /** Número visible, en el formato del proveedor («+593 98 421 7730»). */
  readonly displayPhone: string;
  /** Nombre verificado del negocio, si el proveedor lo informa. */
  readonly verifiedName: string | null;
}

/**
 * `invalid_token` el proveedor no acepta el token · `number_not_found` no encuentra el número · `unavailable` no respondió o falló de su lado (se puede reintentar) ·
 * `rate_limited` límite de envíos (se puede reintentar) · `window_closed` pasaron las 24 h: solo plantillas · `recipient_invalid` el destinatario no puede recibir
 * (número inválido, sin WhatsApp, fuera de la lista de prueba) · `template_unavailable` la plantilla ya no existe o está en pausa o deshabilitada · `template_params` las
 * variables enviadas no coinciden con lo que la plantilla pide · `media_rejected` el proveedor no aceptó el archivo (tipo o tamaño) · `media_unavailable` el archivo que el
 * cliente mandó ya no está en el proveedor (vence) · `rejected` cualquier otro rechazo del proveedor.
 */
export type WhatsAppErrorCode = 'invalid_token' | 'number_not_found' | 'unavailable' | 'rate_limited' | 'window_closed' | 'recipient_invalid' | 'template_unavailable' | 'template_params' | 'media_rejected' | 'media_unavailable' | 'rejected';

/** ¿Tiene sentido volver a intentar el mismo envío más tarde? Solo si el fallo fue pasajero. */
export const isRetryableError = (code: WhatsAppErrorCode): boolean => code === 'unavailable' || code === 'rate_limited';

/** Fallo del proveedor, traducido a un código nuestro. El mensaje NUNCA incluye el token ni datos del cliente. */
export class WhatsAppProviderError extends Error {
  constructor(
    readonly code: WhatsAppErrorCode,
    message: string,
    /** Solo al CREAR una plantilla: la explicación de Meta, para mostrársela a quien la escribió. No se registra. */
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'WhatsAppProviderError';
  }
}

/** Lo que se entiende de un aviso entrante del proveedor. */
export interface ParsedWebhook {
  /** Un elemento por cada aviso de un número. `raw` es la parte original de ese aviso, para poder reprocesarla igual. */
  readonly events: ReadonlyArray<{ readonly event: NormalizedInboundEvent; readonly raw: Record<string, unknown> }>;
  /** Cuántos mensajes o estados se descartaron (tipo que no usamos, teléfono inválido, formato roto). */
  readonly ignored: number;
}

/**
 * El mensaje al que una respuesta cita (v13 S3.3). `externalId` es el identificador que el proveedor le dio; `fromMe` dice si lo escribimos nosotros (la línea) o el cliente, y `text` su
 * texto (para los proveedores que lo piden en la cita). Meta Cloud solo usa `externalId` (`context.message_id`).
 */
export interface QuotedMessage {
  readonly externalId: string;
  readonly fromMe: boolean;
  readonly text: string | null;
}

/** Mensaje de texto a enviar. `to` es el teléfono de destino en dígitos (sin «+») o, si el cliente no compartió su teléfono, su BSUID (ADR-81, 81.2). `replyTo`: lo cita (v13 S3.3). */
export interface SendTextInput {
  readonly to: string;
  readonly text: string;
  readonly replyTo?: QuotedMessage | undefined;
}

/** Reacción a un mensaje del cliente (M5.8). `emoji` vacío quita la reacción. `targetExternalId` es el identificador que el proveedor le dio al mensaje del cliente. */
export interface SendReactionInput {
  /** Teléfono en dígitos o BSUID. */
  readonly to: string;
  readonly targetExternalId: string;
  readonly emoji: string;
}

// ── Plantillas (M5.6a) ──────────────────────────────────────────────────────

/** Categoría que Meta le asigna a la plantilla (de ella depende el cobro). */
export type TemplateCategory = 'marketing' | 'utility' | 'authentication' | 'other';
/** Estado de la plantilla en Meta: solo una `approved` se puede enviar. */
export type TemplateStatus = 'approved' | 'pending' | 'rejected' | 'paused' | 'disabled' | 'other';
export type TemplateHeaderFormat = 'text' | 'image' | 'video' | 'document' | 'location' | 'other';
/** `request_contact`: el botón oficial «Compartir contacto» (ADR-81, 81.3): fijo, sin texto propio ni valores al enviar. */
export type TemplateButtonType = 'quick_reply' | 'phone' | 'url' | 'request_contact' | 'other';

export interface TemplateButton {
  readonly type: TemplateButtonType;
  readonly text: string;
  /** Solo `url`: la dirección; si termina en `{{1}}` lleva una variable. */
  readonly url: string | null;
  /** Solo `phone`. */
  readonly phone: string | null;
}

/**
 * Una plantilla de WhatsApp como la entiende el núcleo (la misma forma para cualquier proveedor). Los textos conservan sus variables tal como las escribió quien la
 * creó: `{{1}}`, `{{2}}`… (`positional`) o `{{nombre}}` (`named`). `examples` guarda el ejemplo que dio en Meta para cada variable (clave = número o nombre).
 */
export interface NormalizedTemplate {
  /** Identificador de la plantilla en el proveedor. */
  readonly externalId: string;
  readonly name: string;
  /** Código de idioma del proveedor (`es`, `es_MX`…). */
  readonly language: string;
  readonly category: TemplateCategory;
  readonly status: TemplateStatus;
  readonly parameterFormat: 'positional' | 'named';
  /** `mediaExampleUrl`: solo con imagen, video o documento (enmienda ADR-86): la dirección del archivo de ejemplo que Meta guardó al aprobarla, si la da (Tres mejoras · Parte 3). */
  readonly header: { readonly format: TemplateHeaderFormat; readonly text: string | null; readonly examples: Readonly<Record<string, string>>; readonly mediaExampleUrl: string | null } | null;
  readonly body: { readonly text: string; readonly examples: Readonly<Record<string, string>> } | null;
  readonly footer: string | null;
  readonly buttons: readonly TemplateButton[];
  /** Componentes que no entendemos (carrusel, oferta por tiempo limitado…): la plantilla se lista, pero no se envía desde aquí. */
  readonly unsupported: readonly string[];
  /** Por qué Meta la rechazó, si la rechazó. */
  readonly rejectedReason: string | null;
}

/** Un valor para una variable de la plantilla. `name` solo si la plantilla usa variables con nombre. */
export interface TemplateParameter {
  readonly name: string | null;
  readonly text: string;
}

/** Los valores de una parte de la plantilla: encabezado, cuerpo o el botón de URL con variable (`index` = posición del botón). */
export interface TemplateSendComponent {
  readonly type: 'header' | 'body' | 'button';
  readonly subType: 'url' | null;
  readonly index: number | null;
  readonly parameters: readonly TemplateParameter[];
}

export interface SendTemplateInput {
  /** Teléfono de destino en dígitos (sin «+») o BSUID. */
  readonly to: string;
  readonly name: string;
  readonly language: string;
  /** Solo las partes que llevan variables; una plantilla sin variables va sin componentes. */
  readonly components: readonly TemplateSendComponent[];
  /** El archivo del encabezado, si la plantilla lo lleva (imagen, video o documento): el adaptador lo sube al proveedor y lo referencia en el encabezado (Parte 3, ADR-86). */
  readonly headerMedia?: TemplateHeaderFile | undefined;
}

/** El archivo que va en el encabezado de una plantilla. `filename` solo para documentos (el nombre con el que lo ve el cliente). */
export interface TemplateHeaderFile {
  readonly kind: 'image' | 'video' | 'document';
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly filename: string | null;
}

// ── Crear plantillas (ADR-82, 82.4a) ────────────────────────────────────────

export interface NewTemplateButton {
  readonly type: 'quick_reply' | 'url' | 'phone' | 'request_contact';
  readonly text: string;
  /** Solo `url` (sin variables). */
  readonly url: string | null;
  /** Solo `phone`, en formato internacional («+593…»). */
  readonly phone: string | null;
}

/** Una plantilla por crear, ya validada: variables posicionales (`{{1}}`…) con un ejemplo cada una. Se envía a Meta para que la revise. */
export interface NewTemplate {
  readonly name: string;
  readonly language: string;
  readonly category: 'marketing' | 'utility';
  /** Encabezado de texto, con a lo sumo la variable `{{1}}`; `example` solo si la lleva. */
  readonly header: { readonly text: string; readonly example: string | null } | null;
  /** `examples[i]` es el ejemplo de la variable `{{i+1}}`. */
  readonly body: { readonly text: string; readonly examples: readonly string[] };
  readonly footer: string | null;
  readonly buttons: readonly NewTemplateButton[];
}

/** Lo que responde el proveedor al crearla: queda en revisión (`pending`) hasta que Meta decida. */
export interface CreatedTemplate {
  readonly externalId: string;
  readonly status: TemplateStatus;
  readonly category: TemplateCategory;
}

// ── Archivos adjuntos (M5.6d) ───────────────────────────────────────────────

export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';

/** Un archivo a enviar: el adaptador lo sube al proveedor y manda el mensaje que lo referencia. `caption` no aplica al audio ni a los stickers. */
export interface SendMediaInput {
  /** Teléfono de destino en dígitos (sin «+») o BSUID. */
  readonly to: string;
  readonly kind: MediaKind;
  readonly bytes: Buffer;
  readonly mimeType: string;
  /** Solo documentos: el nombre con el que lo ve el cliente. */
  readonly filename: string | null;
  readonly caption: string | null;
}

/** Pedir el teléfono al cliente (ADR-81, 81.2): un mensaje con el botón nativo «Compartir contacto». `to` es el BSUID o el teléfono; `text` es lo que se ve sobre el botón. */
export interface RequestContactInfoInput {
  readonly to: string;
  readonly text: string;
}

/** Un archivo que el cliente mandó, ya descargado del proveedor. */
export interface DownloadedMedia {
  readonly bytes: Buffer;
  readonly mimeType: string | null;
}

export interface SentMessage {
  /** Identificador que el proveedor le dio al mensaje: con él llegarán sus estados de entrega. */
  readonly externalId: string;
}

/** Una app de Meta y su secreto (ADR-80): la propia de una empresa. */
export interface MetaAppCredentials {
  readonly appId: string;
  readonly appSecret: string;
}

export interface MetaAppInfo {
  /** Nombre de la app en Meta, si lo informa. */
  readonly name: string | null;
}

export interface WhatsAppProvider {
  readonly name: 'meta_cloud' | 'fake';
  /** ¿El App ID y el App Secret son pareja? (ADR-80 #7). `invalid_token` si el proveedor no los acepta; `unavailable` si no respondió. Nunca incluye el secreto en un error. */
  describeApp(app: MetaAppCredentials): Promise<MetaAppInfo>;
  /** Consulta el número con el token dado: sirve para comprobar que ambos son válidos. */
  describeNumber(credentials: WhatsAppCredentials, phoneNumberId: string): Promise<NumberInfo>;
  /** Envía un mensaje de texto desde el número. Lanza `WhatsAppProviderError` (con un mensaje seguro: sin token ni texto del cliente) si no se pudo. */
  sendText(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTextInput): Promise<SentMessage>;
  /** Todas las plantillas de la cuenta de WhatsApp Business (`wabaId`), de cualquier estado. Lanza `WhatsAppProviderError` si no se pudo. */
  listTemplates(credentials: WhatsAppCredentials, wabaId: string): Promise<readonly NormalizedTemplate[]>;
  /** Crea una plantilla en la cuenta de WhatsApp Business; Meta la revisa. Lanza `WhatsAppProviderError` (`rejected` con `detail` si Meta no la aceptó). */
  createTemplate(credentials: WhatsAppCredentials, wabaId: string, template: NewTemplate): Promise<CreatedTemplate>;
  /**
   * Reacciona con un emoji a un mensaje que el cliente mandó (M5.8). No es un mensaje: el proveedor solo avisa `sent`. Meta no la entrega si el mensaje tiene más de 30 días, fue
   * borrado o es otra reacción. Lanza `WhatsAppProviderError` (mensaje seguro) si no se pudo. **Sin validar contra Meta real** (y quitarla con un emoji vacío).
   */
  sendReaction(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendReactionInput): Promise<SentMessage>;
  /** Envía una plantilla aprobada desde el número (dentro o fuera de las 24 h). Lanza `WhatsAppProviderError` (mensaje seguro) si no se pudo. */
  sendTemplate(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTemplateInput): Promise<SentMessage>;
  /** Sube un archivo al proveedor y lo envía en un mensaje desde el número. Lanza `WhatsAppProviderError` (mensaje seguro: sin token, teléfono ni contenido) si no se pudo. */
  sendMedia(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendMediaInput): Promise<SentMessage>;
  /**
   * Pide al cliente que comparta su teléfono (ADR-81, 81.2): mensaje interactivo `request_contact_info`. Solo es válido dentro de las 24 h. Lanza `WhatsAppProviderError` (mensaje seguro) si
   * no se pudo. **Sin validar contra Meta real** (la forma del cuerpo sale de documentación de terceros).
   */
  requestContactInfo(credentials: WhatsAppCredentials, phoneNumberId: string, input: RequestContactInfoInput): Promise<SentMessage>;
  /** Descarga un archivo que el cliente mandó. `maxBytes` acota lo que se acepta leer. Lanza `WhatsAppProviderError` (`media_unavailable` si ya no existe o supera el tope). */
  downloadMedia(credentials: WhatsAppCredentials, mediaId: string, maxBytes: number): Promise<DownloadedMedia>;
  /**
   * Descarga el archivo de ejemplo del encabezado de una plantilla (`header.mediaExampleUrl`; enmienda ADR-86, Tres mejoras · Parte 3): para sincronizarlo como archivo por defecto sin que
   * alguien lo vuelva a subir. `maxBytes` acota lo que se acepta leer. Lanza `WhatsAppProviderError` (`media_unavailable` si la dirección no es válida o ya no existe, `unavailable` si no es de
   * confianza o no se pudo leer).
   */
  downloadTemplateHeaderExample(credentials: WhatsAppCredentials, url: string, maxBytes: number): Promise<DownloadedMedia>;
  /** ¿El aviso entrante lo firmó de verdad el proveedor? `rawBody` es el cuerpo EXACTO recibido; `appSecret`, el secreto de la aplicación de la plataforma. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean;
  /** Lee un aviso entrante (ya verificado) y lo traduce a eventos normalizados, uno por número. Nunca lanza por un contenido mal formado. */
  parseWebhook(body: unknown, now?: Date): ParsedWebhook;
  /** Vuelve a leer la parte `raw` de un aviso guardado. */
  parseStored(raw: Record<string, unknown>, now?: Date): ParsedWebhook;
}

export const WHATSAPP_PROVIDER = Symbol('WHATSAPP_PROVIDER');
