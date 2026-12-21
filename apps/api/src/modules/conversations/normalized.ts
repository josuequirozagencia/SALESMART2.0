/**
 * Tipos NORMALIZADOS de mensajería (Build Spec §9, ADR-50 #9). Es lo único que el núcleo —conversaciones, CRM, Inbox— conoce de un canal: ningún módulo
 * importa una forma de mensaje de un proveedor. Cada adaptador (Meta Cloud, el fake, mañana Evolution/QR) traduce lo suyo a esto.
 */

/** Tipos de contenido que el núcleo entiende. Lo demás llega como `unsupported`. */
export type InboundKind = 'text' | 'image' | 'audio' | 'video' | 'document' | 'sticker' | 'location' | 'contacts' | 'interactive' | 'button' | 'unsupported';

/** Referencia a un archivo adjunto que el proveedor aún guarda (hasta M5.6 no lo descargamos). */
export interface NormalizedMedia {
  /** Identificador del archivo en el proveedor. */
  readonly id: string;
  readonly mimeType: string | null;
  readonly filename: string | null;
  /** Enlace temporal del proveedor, cuando el archivo se baja por dirección y no por identificador (Zernio, ADR-82). Solo vive hasta descargarlo; nunca va a registros ni a la pantalla. */
  readonly url?: string;
}

/** Quién es la persona en Messenger o en Instagram Direct (ADR-82): ahí no hay teléfono; es su identificador en ESA página o cuenta. Nunca se fusiona con otro contacto por sí solo. */
export interface NormalizedSocialSender {
  readonly kind: 'fb_sender' | 'ig_sender';
  readonly value: string;
}

/**
 * De dónde llegó el mensaje, cuando fue un clic a un anuncio (Click-to-WhatsApp, M6.6): lo informa Meta en el PRIMER mensaje tras el clic. Todo es opcional; sin `ctwaClid` no se puede
 * atribuir (ni informar a Meta) y se trata como un mensaje normal.
 */
export interface NormalizedReferral {
  /** Id del anuncio (o de la publicación) de Meta. */
  readonly sourceId: string | null;
  /** `ad` o `post`. */
  readonly sourceType: string | null;
  readonly sourceUrl: string | null;
  readonly headline: string | null;
  readonly body: string | null;
  readonly thumbnailUrl: string | null;
  readonly ctwaClid: string | null;
  /** Red donde se vio el anuncio, si el canal la informa (WhatsApp por QR: `externalAdReply.sourceApp`). Define el canal del contacto nuevo. */
  readonly platform?: 'facebook' | 'instagram' | null;
}

/** Mensaje que ENTRA: lo escribió un contacto. Un mismo `externalId` por canal identifica un mensaje (idempotencia). */
export interface NormalizedMessage {
  readonly externalId: string;
  /**
   * Teléfono de quien escribe, en E.164 con «+». `null` cuando WhatsApp no lo entrega: por QR, si identifica al contacto con su código `@lid` (ADR-73; entonces `lid` va lleno), y por WhatsApp oficial, si la
   * persona usa un nombre de usuario (ADR-81; entonces `bsuid` va lleno).
   */
  readonly from: string | null;
  /** El código `…@lid` con el que WhatsApp identifica a quien escribe (WhatsApp por QR), cuando lo informa. Sirve para reconocer al mismo contacto aunque no haya teléfono. */
  readonly lid?: string;
  /** El identificador de la persona para ese negocio (BSUID, `EC.123…`) que WhatsApp oficial informa en todos los avisos, tenga o no teléfono (ADR-81). */
  readonly bsuid?: string;
  /** Quién es en Messenger o Instagram (ADR-82); entonces `from` es null. */
  readonly social?: NormalizedSocialSender;
  /** Identificador de quien escribe tal como lo informó el proveedor (sin normalizar; para depurar). */
  readonly fromRaw: string;
  /** Nombre del perfil del contacto en el proveedor, si lo informa. */
  readonly profileName: string | null;
  readonly kind: InboundKind;
  /** Texto del mensaje, o el pie de un adjunto, o el título del botón elegido. */
  readonly text: string | null;
  readonly media: NormalizedMedia | null;
  /** Datos propios del tipo (ubicación, cantidad de contactos…). Nunca credenciales. */
  readonly extra: Readonly<Record<string, unknown>>;
  /** Cuándo lo envió el contacto (la hora que informa el proveedor). */
  readonly sentAt: Date;
  /** Si el mensaje llegó por un clic a un anuncio (M6.6). */
  readonly referral?: NormalizedReferral | null;
  /**
   * Quién lo escribió. Ausente o `contact`: el cliente (entra). `device` (v9, WhatsApp por QR): lo escribió la persona dueña de la línea desde su TELÉFONO; en ese caso `from` sigue siendo el CLIENTE
   * (el destinatario) y el mensaje se guarda como de salida, sin autor de la plataforma. `external` (ADR-82, Zernio): igual, pero escrito fuera de la plataforma sin saber desde dónde (la app de Meta,
   * el teléfono u otra herramienta).
   */
  readonly origin?: 'contact' | 'device' | 'external';
  /**
   * El teléfono que el cliente COMPARTIÓ al contestar nuestro botón «Compartir contacto» (ADR-81, 81.2), en E.164 con «+». Solo sale de una tarjeta de contacto marcada por WhatsApp como
   * `contact_request`: una tarjeta «other» puede ser el teléfono de otra persona y no cuenta.
   */
  readonly sharedPhone?: string;
  /** Si el mensaje CITA a otro (v13 S3.3): el identificador, en el proveedor, del mensaje citado. Ausente si no cita nada. */
  readonly replyToExternalId?: string;
}

/** Estado de un mensaje que SALIÓ, según el proveedor. */
export type DeliveryState = 'sent' | 'delivered' | 'read' | 'failed';

export interface NormalizedStatus {
  readonly externalId: string;
  readonly state: DeliveryState;
  readonly at: Date;
  /** Solo para `failed`: código y título del error del proveedor (sin datos del cliente). */
  readonly error: { readonly code: string; readonly title: string } | null;
  /** El BSUID de quien recibió el mensaje, si el proveedor lo informa (ADR-81): sirve para reconocerlo cuando escriba sin teléfono. */
  readonly recipientBsuid?: string;
}

/** WhatsApp avisa que una persona cambió de número o que su identificador cambió (ADR-81). No es un mensaje. */
export interface NormalizedIdentityChange {
  /** `number`: cambió de teléfono (y por eso de BSUID). `user_id`: cambió solo el BSUID, sin teléfono a la vista. */
  readonly kind: 'number' | 'user_id';
  readonly previousBsuid: string | null;
  readonly bsuid: string | null;
  /** Teléfono anterior y nuevo en E.164, si WhatsApp los informa. */
  readonly previousPhone: string | null;
  readonly phone: string | null;
  readonly at: Date;
}

/** Reacción del cliente a un mensaje (nuestro o suyo). `emoji` null = quitó su reacción. Un cliente tiene una sola reacción por mensaje: la última reemplaza a la anterior. */
export interface NormalizedReaction {
  /** Identificador, en el proveedor, del mensaje al que reacciona. */
  readonly targetExternalId: string;
  readonly emoji: string | null;
  readonly at: Date;
}

/** Alguien corrigió un mensaje ya enviado (WhatsApp por QR). No es un mensaje nuevo: cambia (o marca) el original. */
export interface NormalizedEdit {
  /** Identificador, en el proveedor, del mensaje corregido. */
  readonly targetExternalId: string;
  /** El texto nuevo; null cuando WhatsApp lo manda cifrado y solo se puede saber que cambió. */
  readonly text: string | null;
  /** Quién corrigió: `true` la línea de la empresa, `false` el cliente. Solo el autor de un mensaje puede corregirlo. */
  readonly fromMe: boolean;
  /** Identificadores del chat (el que informa el proveedor y su variante): la corrección de un cliente solo vale en su propio chat. */
  readonly chatIds: readonly string[];
  readonly at: Date;
  /** El autor lo borró «para todos»: el mensaje se conserva tal cual y solo se marca. */
  readonly deleted?: boolean;
}

/** Todo lo que un proveedor avisó de UN número en un mismo aviso. */
export interface NormalizedInboundEvent {
  /** Identificador del número de la empresa al que llegó (con él se resuelve la empresa). */
  readonly phoneNumberId: string;
  readonly messages: readonly NormalizedMessage[];
  readonly statuses: readonly NormalizedStatus[];
  readonly reactions: readonly NormalizedReaction[];
  readonly edits?: readonly NormalizedEdit[];
  readonly identityChanges?: readonly NormalizedIdentityChange[];
}
