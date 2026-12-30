/**
 * Puerto de correo transaccional (infraestructura compartida por `auth` y `organizations`). El núcleo solo conoce esta interfaz:
 * el adaptador real (Resend, ADR-37) y los fakes viven en este directorio. Cada adaptador tiene su fake y su contract test.
 */
export const MAIL_PROVIDER = Symbol('MAIL_PROVIDER');

export interface VerificationMail {
  to: string;
  /** Código en claro: SOLO existe aquí y en el correo; la BD guarda su HMAC. Nunca se registra en logs de producción. */
  code: string;
  expiresInMinutes: number;
}

export interface PasswordResetMail {
  to: string;
  /**
   * Enlace COMPLETO `<FRONTEND_BASE_URL><RESET_LINK_PATH>#token=<token>`, construido en el servidor a partir de configuración
   * explícita (nunca del Host de la petición). El token va en el fragmento: no llega a servidores, logs ni cabeceras Referer.
   * El token existe en claro solo aquí y en el correo (la BD guarda su SHA-256); no se registra.
   */
  resetUrl: string;
  expiresInMinutes: number;
}

export interface InvitationMail {
  to: string;
  /** Nombre de la empresa o agencia a la que se invita (se escapa en la plantilla). */
  organizationName: string;
  /** Qué se administrará: cambia solo el texto del correo. Por defecto, una empresa. */
  kind?: 'client' | 'agency';
  /**
   * Enlace COMPLETO `<FRONTEND_BASE_URL><INVITE_LINK_PATH>#token=<token>` (mismo criterio que `resetUrl`: lo arma el servidor, el token va en
   * el fragmento y existe en claro solo aquí y en el correo; la BD guarda su SHA-256; no se registra).
   */
  inviteUrl: string;
  expiresInDays: number;
}

/** Aviso al administrador de un cliente cuando cambia quién administra su cuenta (ADR-22; ADR-40). */
export interface OwnershipChangeMail {
  to: string;
  organizationName: string;
  /** Agencia que la administra a partir de ahora; `null` = administración directa (sin agencia). */
  agencyName: string | null;
  /** Agencia que la administraba antes; `null` = no tenía. */
  previousAgencyName: string | null;
}

/** Aviso de que una empresa fue eliminada (F3, ADR-59 #14): al dueño y a la agencia que la administraba. No lleva enlaces: no se puede entrar a una empresa eliminada. */
export interface CompanyDeletedMail {
  to: string;
  organizationName: string;
  /** Hasta cuándo se puede recuperar; después se borra definitivamente. */
  purgeAfter: Date;
  /** Zona horaria con la que se muestra la fecha (la de la empresa). */
  timeZone: string;
  /** A quién se escribe: cambia el texto (el dueño pierde su acceso; la agencia, su cliente). */
  audience: 'owner' | 'agency';
  /** Solo para el dueño (F3b): enlace de un solo propósito para pedir y bajar la copia completa de sus datos. El token va en el fragmento (#token=…), nunca en la ruta. */
  exportUrl?: string;
}

/** Aviso al dueño de que la copia completa de sus datos ya está lista (F3b, ADR-59 #9). El enlace lleva a una página que pide su contraseña antes de entregar la descarga. */
export interface CompanyExportReadyMail {
  to: string;
  organizationName: string;
  downloadUrl: string;
  /** Hasta cuándo se puede bajar (las partes se borran a las 48 horas). */
  expiresAt: Date;
  timeZone: string;
  parts: number;
  totalBytes: number;
}

/** Aviso de que a una empresa eliminada le queda menos de un día antes del borrado definitivo (F3c, ADR-59 #14): al dueño y a la agencia que la administraba. */
export interface CompanyPurgeNoticeMail {
  to: string;
  organizationName: string;
  /** Cuándo se borra de forma definitiva. */
  purgeAfter: Date;
  timeZone: string;
  audience: 'owner' | 'agency';
}

/** Aviso de que una empresa eliminada fue recuperada (F3, ADR-59 #14). */
export interface CompanyRecoveredMail {
  to: string;
  organizationName: string;
  audience: 'owner' | 'agency';
}

/** Aviso a quien administra las conexiones de una empresa: Google Calendar dejó de aceptar la conexión y hay que volver a conectarla (v11, ADR-67). No lleva datos de clientes ni detalles técnicos. */
export interface CalendarReconnectMail {
  to: string;
  organizationName: string;
  /** Enlace COMPLETO a Configuración › Google Calendar (`<FRONTEND_BASE_URL>/settings/calendar`; sin token: pide sesión). `null` = sin dirección pública configurada: el correo indica la ruta en palabras. */
  reconnectUrl: string | null;
}

/**
 * ADR-71: a la persona a la que un administrador le restableció el acceso. Lleva el enlace para crear una contraseña nueva (llega SOLO a su correo) y dice quién lo pidió y, si lo hay, el motivo. El enlace es el de ADR-28 (el token existe en claro solo
 * aquí y en el correo; no se registra).
 */
export interface AccessResetMail {
  to: string;
  /** Enlace COMPLETO `<FRONTEND_BASE_URL><RESET_LINK_PATH>#token=<token>`, armado en el servidor. */
  resetUrl: string;
  expiresInMinutes: number;
  /** Quién lo pidió, ya redactado («La agencia X», «El administrador Y», «El equipo de la plataforma»). */
  actorLabel: string;
  organizationName: string | null;
  reason: string | null;
}

/** ADR-71: aviso SIN enlace a los administradores del cliente cuando la agencia o la plataforma restablece el acceso de alguien de su empresa. */
export interface AccessResetNoticeMail {
  to: string;
  actorLabel: string;
  targetName: string;
  organizationName: string;
  reason: string;
}

/**
 * Aviso a quien administra la facturación de una empresa: no se pudo cobrar su plan (ADR-103). `failed` sale el día del cobro que no pasó y `reminder` el día 2. `pauseWhen` es la fecha y hora en
 * que la cuenta queda en pausa, ya escrita en la zona horaria de la empresa. Sin importes ni datos de tarjeta.
 */
export interface PaymentFailedMail {
  to: string;
  organizationName: string;
  stage: 'failed' | 'reminder';
  /** `failed` = un cobro que no pasó; `cancelled` = se canceló el plan y terminó lo pagado. */
  reason: 'failed' | 'cancelled';
  pauseWhen: string;
  /** Enlace COMPLETO a Configuración › Plan y pagos (`<FRONTEND_BASE_URL>/settings/billing`; pide sesión). `null` = sin dirección pública: el correo indica la ruta en palabras. */
  payUrl: string | null;
}

/**
 * Correo de una cita AL CLIENTE de una empresa (ADR-106): confirmación, cambio de hora o recordatorio. Sale con el nombre de la empresa como remitente (la dirección sigue siendo la de la plataforma). Los datos
 * que escribió el cliente no viajan aquí salvo su primer nombre, ya reducido a letras: un formulario público no puede usarse para mandar textos o enlaces a terceros.
 */
export interface AppointmentMail {
  to: string;
  kind: 'confirmation' | 'rescheduled' | 'reminder';
  organizationName: string;
  /** Correo de contacto de la empresa: a él llegan las respuestas. */
  replyTo: string | null;
  firstName: string | null;
  appointmentName: string;
  /** Ya redactadas en la zona de la empresa («lunes 4 de enero», «10:45», «hora de Ecuador»). */
  dateText: string;
  timeText: string;
  zoneText: string;
  durationMinutes: number;
  /** El enlace de Meet, solo https. */
  meetingUrl: string | null;
  /** La cita es por videollamada y el enlace todavía no existe. */
  meetingPending: boolean;
  /** Dirección, teléfono o enlace propio del tipo de cita. */
  place: string | null;
  /** Repetir un envío con la misma llave no entrega el correo dos veces. */
  idempotencyKey: string;
}

export interface MailProvider {
  /** false = no hay proveedor configurado: el registro responde 503 en lugar de fingir que envió. */
  readonly available: boolean;
  sendVerificationCode(mail: VerificationMail): Promise<void>;
  sendPasswordReset(mail: PasswordResetMail): Promise<void>;
  sendInvitation(mail: InvitationMail): Promise<void>;
  sendOwnershipChange(mail: OwnershipChangeMail): Promise<void>;
  sendCompanyDeleted(mail: CompanyDeletedMail): Promise<void>;
  sendCompanyExportReady(mail: CompanyExportReadyMail): Promise<void>;
  sendCompanyPurgeNotice(mail: CompanyPurgeNoticeMail): Promise<void>;
  sendCompanyRecovered(mail: CompanyRecoveredMail): Promise<void>;
  sendCalendarReconnect(mail: CalendarReconnectMail): Promise<void>;
  sendAccessReset(mail: AccessResetMail): Promise<void>;
  sendAccessResetNotice(mail: AccessResetNoticeMail): Promise<void>;
  sendPaymentFailed(mail: PaymentFailedMail): Promise<void>;
  sendAppointment(mail: AppointmentMail): Promise<void>;
}
