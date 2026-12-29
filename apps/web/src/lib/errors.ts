import { ApiError } from './api';

export function waitText(seconds: number): string {
  if (seconds < 90) return `${seconds} segundos`;
  const m = Math.ceil(seconds / 60);
  return m < 90 ? `${m} minutos` : `${Math.ceil(m / 60)} horas`;
}

/** Códigos de detalle que genera la validación automática de formularios (mensajes técnicos): no se muestran. Los demás los redactó el servidor para la persona. */
const AUTO_DETAIL_CODES = new Set(['invalid_type', 'too_small', 'too_big', 'invalid_format', 'custom', 'unrecognized_keys', 'invalid_value', 'invalid_union', 'not_multiple_of', 'invalid_key', 'invalid_element']);

/**
 * Como `friendlyError`, pero un `VALIDATION_ERROR` con un motivo redactado por el servidor (p. ej. «La variable {{x}} no existe») muestra ese motivo en vez de «Revisa los datos ingresados» (V29).
 * Solo para las pantallas que lo piden: en el resto el mensaje genérico es lo deseado.
 */
export function friendlyDetailError(e: unknown, fallback?: string): string {
  if (e instanceof ApiError && e.code === 'VALIDATION_ERROR') {
    const d = e.details.find((x) => x.message && !AUTO_DETAIL_CODES.has(x.code));
    if (d) return d.message;
  }
  return friendlyError(e, fallback);
}

/** Texto para el usuario a partir de un error de la API. Nunca revela si un correo existe (el servidor ya es uniforme). */
export function friendlyError(e: unknown, fallback = 'No pudimos completar la acción. Inténtalo de nuevo.'): string {
  if (!(e instanceof ApiError)) return fallback;
  if (e.status === 0) return e.message;
  if (e.status === 429) return `Demasiados intentos. Inténtalo de nuevo ${e.retryAfterSeconds ? `en ${waitText(e.retryAfterSeconds)}` : 'más tarde'}.`;
  switch (e.code) {
    case 'SIGNUP_UNAVAILABLE': return 'El registro no está disponible por el momento. Inténtalo más tarde.';
    case 'PASSWORD_RESET_UNAVAILABLE': return 'La recuperación de contraseña no está disponible por el momento. Inténtalo más tarde.';
    case 'EMAIL_DOMAIN_NOT_ALLOWED': return 'Usa un correo de trabajo o personal permanente, no uno temporal.';
    case 'INVALID_CODE': return 'Código inválido o vencido. Revisa los 6 dígitos o pide uno nuevo.';
    case 'INVALID_TOKEN': return 'El enlace es inválido o venció. Pide uno nuevo.';
    case 'INVALID_INVITATION': return 'La invitación no es válida o ya se usó.';
    case 'INVITATION_EXPIRED': return 'La invitación venció. Pide que te la reenvíen.';
    case 'INVALID_PASSWORD': return 'La contraseña no es correcta.';
    case 'INVITATIONS_UNAVAILABLE': return 'Las invitaciones no están disponibles: falta configurar la URL de la aplicación en el servidor.';
    // Analítica (ADR-51): el servidor redacta el motivo
    case 'EXPORT_DISABLED': return e.message;
    case 'AGENCY_NOT_FOUND': case 'AGENCY_SUSPENDED': case 'NO_AGENCY': return e.message;
    // Proveedores (ADR-42): el servidor ya redacta el motivo para el Súper Admin (sin datos secretos)
    case 'PROVIDER_NOT_CONFIGURED': case 'PROVIDER_ACTIVE': case 'PROVIDER_VAULT_UNAVAILABLE': case 'PROVIDER_VAULT_MISMATCH': case 'SERVICE_NOT_CONFIGURABLE': return e.message;
    // Cobro en línea (ADR-103): el servidor redacta el motivo
    case 'PAYMENTS_UNAVAILABLE': case 'PAYMENT_PROVIDER_ERROR': case 'ALREADY_SUBSCRIBED': case 'PLAN_CHANGE_LATER': case 'PLAN_CHANGE_NOW': case 'PLAN_CHANGE_UNSUPPORTED': case 'PLAN_LIMIT': case 'TEAM_FULL': case 'ITEM_NOT_FOUND': return e.message;
    // Reservas con disponibilidad (V28): el servidor redacta el motivo (ocupada, llena, otra reserva en curso, sin permiso para forzar)
    case 'PERSON_BUSY': case 'AGENDA_FULL': case 'AGENDA_BUSY': case 'FORCE_NOT_ALLOWED': return e.message;
    // Agendas y tipos de cita (V28): el servidor redacta el motivo (nombre repetido, tope, agenda en uso…)
    case 'AGENDA_EXISTS': case 'TYPE_EXISTS': case 'AGENDA_LIMIT': case 'TYPE_LIMIT': case 'AGENDA_IN_USE': case 'AGENDA_HAS_APPOINTMENTS': return e.message;
    // Plantillas con archivo en el encabezado (ADR-86): el servidor redacta el motivo (formato, archivo en uso, sin permiso para asesores, conexión sin soporte…)
    case 'TEMPLATE_MEDIA_MISMATCH': case 'TEMPLATE_MEDIA_REQUIRED': case 'TEMPLATE_MEDIA_NOT_USED': case 'TEMPLATE_MEDIA_UNSUPPORTED': case 'TEMPLATE_NO_MEDIA_HEADER': case 'LIBRARY_ASSET_NOT_FOR_ADVISORS': return e.message;
    // Modelos de IA de la plataforma (v11 S4): el servidor ya redacta el motivo
    case 'MODEL_EXISTS': case 'MODEL_NO_VISION': case 'VISION_ONLY_CHAT': return e.message;
    // Sugerencias de respuesta (v11 S4, ADR-61): el servidor ya redacta el motivo
    case 'NO_AGENT': case 'SUGGESTIONS_DISABLED': case 'NOTHING_TO_ANSWER': case 'SUGGESTION_LIMIT': case 'SUGGESTION_EMPTY': return e.message;
    // Marca de la plataforma (ADR-69): el servidor ya redacta el motivo del nombre, del icono y de los logos
    case 'BRANDING_NAME_INVALID': case 'BRANDING_UPLOAD_FAILED': case 'ICON_EMPTY': case 'ICON_TOO_LARGE': case 'ICON_NOT_PNG': case 'ICON_CORRUPT': case 'ICON_NOT_SQUARE': case 'ICON_TOO_SMALL': case 'ICON_TOO_BIG': case 'LOGO_EMPTY': case 'LOGO_TOO_LARGE': case 'LOGO_UNSUPPORTED': case 'LOGO_ANIMATED': case 'LOGO_TOO_WIDE': case 'LOGO_CORRUPT': case 'LOGO_TOO_BIG': case 'SOUND_EMPTY': case 'SOUND_TOO_LARGE': case 'SOUND_FORMAT_INVALID': return e.message;
    // Contactos (ADR-43): el servidor ya redacta el motivo para la persona
    case 'PHONE_TAKEN': return 'Uno de los teléfonos ya pertenece a otro contacto de tu empresa.';
    case 'OWNER_NOT_ALLOWED': return e.message;
    // Campos personalizados (ADR-44): el servidor ya redacta el motivo
    case 'CUSTOM_FIELD_EXISTS': case 'CUSTOM_FIELD_KEY_RESERVED': case 'CUSTOM_FIELD_LIMIT': case 'CUSTOM_FIELD_ARCHIVED': case 'CUSTOM_FIELD_ORDER_STALE': case 'CUSTOM_FIELD_NOT_ARCHIVED': case 'CUSTOM_FIELD_IN_USE': return e.message;
    // Etiquetas y listas (ADR-46): el servidor ya redacta el motivo
    case 'TAG_EXISTS': case 'TAG_SYSTEM': case 'TAG_LIMIT': case 'LIST_EXISTS': case 'LIST_LIMIT': case 'LIST_FULL': case 'LIST_NOT_FIXED': case 'LIST_NOT_DYNAMIC': case 'LIST_NOT_YOURS': case 'LIST_SHARE_NOT_ALLOWED': return e.message;
    // Pipelines y etapas (ADR-49): el servidor ya redacta el motivo
    case 'PIPELINE_EXISTS': case 'PIPELINE_LIMIT': case 'PIPELINE_LAST': case 'PIPELINE_HAS_OPPORTUNITIES': case 'PIPELINE_ORDER_STALE': case 'STAGE_EXISTS': case 'STAGE_LIMIT': case 'STAGE_KIND_TAKEN': case 'STAGE_KIND_HAS_OPPORTUNITIES': case 'STAGE_WON_REQUIRED': case 'STAGE_WON_HIDDEN': case 'STAGE_LAST_OPEN': case 'STAGE_HAS_CLOSED_OPPORTUNITIES': case 'STAGE_ORDER_STALE': case 'STAGE_HIDDEN': case 'OPPORTUNITY_OPEN_EXISTS': return e.message;
    // Empresas, notas y tareas (ADR-48): el servidor ya redacta el motivo
    case 'COMPANY_EXISTS': case 'COMPANY_LIMIT': case 'NOTE_NOT_YOURS': case 'TASK_NOT_YOURS': case 'TASK_SCOPE': case 'TASK_ASSIGNEE_NOT_ALLOWED': return e.message;
    // Conexiones de canales (ADR-50): el servidor ya redacta el motivo (sin datos secretos)
    case 'CHANNEL_EXISTS': case 'CHANNEL_NUMBER_IN_USE': case 'CHANNEL_LIMIT': case 'CHANNEL_TOKEN_INVALID': case 'CHANNEL_NUMBER_NOT_FOUND': case 'CHANNEL_PROVIDER_UNAVAILABLE': case 'CHANNEL_CREDENTIALS_UNREADABLE': case 'CHANNEL_VAULT_UNAVAILABLE': case 'CHANNEL_QUEUE_NOT_FOUND': case 'QUEUE_NOT_FOUND': case 'CHANNEL_DISCONNECTED': return e.message;
    // Plantillas de WhatsApp (82.4a): el servidor ya redacta el motivo (incluido el de Meta)
    case 'TEMPLATE_REJECTED': case 'TEMPLATE_EXISTS': return e.message;
    // App de Meta propia de la empresa (ADR-80): el servidor ya redacta el motivo (sin el App Secret)
    case 'META_APP_INVALID': case 'META_APP_BUSY': return e.message;
    // Colas y reparto (ADR-07): el servidor ya redacta el motivo
    case 'META_UNAVAILABLE': case 'META_UNREACHABLE': case 'META_DISABLED': case 'EVENT_NOT_RETRYABLE': case 'EVENT_TOO_OLD': case 'APPOINTMENT_CLOSED': case 'APPOINTMENT_ALREADY_CANCELLED': case 'APPOINTMENT_NO_CONVERSATION': case 'PRODUCT_EXISTS': case 'PRODUCT_LIMIT': case 'PRODUCT_UNAVAILABLE': case 'SALE_NO_QUEUE': case 'SALE_NO_SELLER': case 'SALE_CANCELLED': case 'SALE_ALREADY_CANCELLED': case 'PAYMENT_EXCEEDS_BALANCE': case 'CORRECTION_EXCEEDS_PAID': case 'CURRENCY_LOCKED': case 'REQUEST_LIMIT': case 'REQUEST_RESOLVED': case 'IDEMPOTENCY_MISMATCH': case 'IDEMPOTENCY_CONFLICT': case 'QUEUE_EXISTS': case 'QUEUE_LIMIT': case 'QUEUE_IN_USE': case 'QUEUE_DISTRIBUTION_OFF': return e.message;
    // Conexiones de un departamento (v7, ADR-65): el servidor ya redacta el motivo
    case 'QUICK_REPLY_ASSET_NOT_SHARED': case 'QUICK_REPLY_ASSET_UNAVAILABLE': case 'CHANNEL_NO_MEDIA': return e.message;
    case 'DESTINATION_REQUIRED': case 'DESTINATION_SAME': return e.message;
    // Fotos de productos (V26, ADR-78): el servidor ya redacta el motivo
    case 'PRODUCT_PHOTO_LIMIT': case 'PRODUCT_PHOTO_NOT_IMAGE': case 'PRODUCT_PHOTO_UNAVAILABLE': return e.message;
    // Cuentas sociales por Zernio (ADR-82): el servidor ya redacta el motivo (sin claves ni datos del proveedor)
    case 'SOCIAL_ACCOUNT_LIMIT': case 'SOCIAL_NOT_AVAILABLE': case 'SOCIAL_PROVIDER_ERROR': case 'SOCIAL_PROVIDER_PLAN': return e.message;
    // GoHighLevel (ADR-52): el servidor ya redacta el motivo (sin tokens ni datos del cliente)
    case 'GHL_NOT_CONNECTED': case 'GHL_REJECTED': case 'GHL_UNAVAILABLE': case 'GHL_ALREADY_ENROLLED': case 'GHL_TEXT_ONLY': case 'GHL_SCHEDULE_UNSUPPORTED': case 'GHL_OUTBOX_NOT_FAILED': return e.message;
    // Google Calendar (ADR-67): el servidor ya redacta el motivo (sin tokens ni datos de la cuenta)
    case 'CALENDAR_UNAVAILABLE': case 'CALENDAR_NEEDS_RECONNECT': case 'CALENDAR_UNREACHABLE': return e.message;
    // Créditos IA (ADR-53): el servidor ya redacta el motivo
    case 'AI_NO_CREDITS': case 'AI_HOLD_CLOSED': case 'AI_NOT_CONFIGURED': case 'AI_BUSY': case 'AI_UNAVAILABLE': return e.message;
    // Agentes (ADR-53): el servidor ya redacta el motivo
    case 'AGENT_TEST_LIMIT': case 'AGENT_EXISTS': case 'AGENT_LIMIT': case 'AGENT_INCOMPLETE': case 'AGENT_CHUNK_LIMIT': case 'CHANNEL_HAS_AGENT': case 'AGENT_PHOTO_TOO_LARGE': case 'AGENT_PHOTO_UNSUPPORTED': case 'AGENT_PHOTO_EMPTY': case 'AGENT_PHOTO_UPLOAD_FAILED': case 'PHOTO_TOO_LARGE': case 'PHOTO_UNSUPPORTED': case 'PHOTO_EMPTY': case 'PHOTO_UPLOAD_FAILED': return e.message;
    // Conocimiento (ADR-53): el servidor ya redacta el motivo
    case 'DOCUMENT_EXISTS': case 'DOCUMENT_LIMIT': case 'DOCUMENT_BUSY': case 'DOCUMENT_TOO_LARGE': case 'DOCUMENT_UNSUPPORTED': case 'DOCUMENT_EMPTY': case 'DOCUMENT_UPLOAD_FAILED': return e.message;
    // Formularios (ADR-09/54): el servidor ya redacta el motivo
    case 'FORM_EXISTS': case 'FORM_LIMIT': case 'FORM_INCOMPLETE': return e.message;
    // Campañas masivas (ADR-72): el servidor redacta el motivo (plan, consentimiento, límites, borradores)
    case 'PLAN_FEATURE_DISABLED': case 'CONSENT_DECLARATION_FORBIDDEN': case 'IDEMPOTENCY_KEY_IN_USE': case 'CAMPAIGN_NOT_EDITABLE': case 'CAMPAIGN_DRAFT_LIMIT': case 'AUDIENCE_TOO_LARGE': case 'CHANNEL_NOT_SUPPORTED_YET': case 'NO_RECIPIENTS': case 'CAMPAIGN_STATE': case 'CAMPAIGN_NOT_YOURS': case 'QR_RISK_NOT_ACCEPTED': case 'QR_SESSION_DOWN': case 'VARIANTS_DAILY_LIMIT': case 'VARIANTS_NONE_VALID': return e.message;
    // Pedir el teléfono (ADR-81, 81.2): el servidor redacta el motivo
    case 'CONTACT_HAS_PHONE': case 'PHONE_REQUEST_UNSUPPORTED': return e.message;
    // Automatizaciones (ADR-54): el servidor redacta el motivo
    case 'AUTOMATION_LIMIT': case 'AUTOMATION_NAME_TAKEN': case 'AUTOMATION_NOT_ACTIVE': return e.message;
    // SLA y feriados (ADR-50): el servidor ya redacta el motivo
    case 'HOLIDAY_EXISTS': case 'HOLIDAY_LIMIT': return e.message;
    // Inbox (ADR-16/50): el servidor ya redacta el motivo
    case 'REACTION_REJECTED': case 'REACTION_UNAVAILABLE': case 'REACTION_UNSUPPORTED': case 'WINDOW_CLOSED': case 'CONVERSATION_CLOSED': case 'CONVERSATION_UNASSIGNED': case 'CONVERSATION_STATE': case 'NOT_OWNER': case 'NOT_ASSIGNABLE': case 'CHANNEL_DISABLED': case 'MESSAGE_NOT_FAILED': case 'TEMPLATE_NOT_AVAILABLE': case 'CONVERSATION_NOT_ACCEPTED': case 'ALREADY_OWNER': case 'PARTICIPANT_LIMIT': case 'TRANSFER_TARGET_NOT_ALLOWED': case 'SHARE_TARGET_NOT_ALLOWED': return e.message;
    // Escribir primero a un contacto (ADR-85)
    case 'CONTACT_OPTED_OUT': case 'CONTACT_NO_PHONE': case 'CHANNEL_UNSUPPORTED': case 'CHANNEL_NOT_YOURS': case 'TEMPLATE_UNSUPPORTED': case 'CONVERSATION_ALREADY_OPEN': case 'CONVERSATION_ATTENDED': return e.message;
    // Respuestas rápidas (ADR-50): el servidor ya redacta el motivo
    case 'QUICK_REPLY_EXISTS': case 'QUICK_REPLY_LIMIT': case 'QUICK_REPLY_NOT_YOURS': case 'QUICK_REPLY_SHARE_NOT_ALLOWED': return e.message;
    // Mensajes programados (ADR-50): el servidor ya redacta el motivo
    case 'SCHEDULE_OUTSIDE_WINDOW': case 'SCHEDULE_LIMIT': case 'SCHEDULE_NOT_PENDING': case 'SCHEDULE_NOT_YOURS': return e.message;
    // Adjuntos y audio (ADR-50): el servidor ya redacta el motivo (tipo, tamaño, antivirus, almacenamiento no configurado…)
    case 'ATTACHMENT_UNSUPPORTED_TYPE': case 'ATTACHMENT_TOO_LARGE': case 'ATTACHMENT_EMPTY': case 'ATTACHMENT_TYPE_MISMATCH': case 'ATTACHMENT_INFECTED': case 'ATTACHMENT_SCAN_UNAVAILABLE': case 'ATTACHMENT_UPLOAD_FAILED':
    case 'ATTACHMENT_NOT_READY': case 'ATTACHMENT_EXPIRED': case 'ATTACHMENT_FAILED': case 'ATTACHMENT_ALREADY_SENT': case 'ATTACHMENT_CAPTION_INVALID':
    case 'STORAGE_NOT_CONFIGURED': case 'STORAGE_UNAVAILABLE': case 'AUDIO_CONVERSION_UNAVAILABLE': case 'AUDIO_CONVERSION_FAILED': return e.message;
    // Importar y exportar (ADR-47): el servidor ya redacta el motivo
    case 'IMPORT_DUPLICATE_FILE': return 'Este archivo ya se importó. Si quieres repetirlo, cancela la importación anterior o cambia el archivo.';
    case 'IMPORT_NOT_STAGING': case 'IMPORT_NOT_READY': case 'IMPORT_NOT_RUNNING': case 'IMPORT_LOCKED': case 'IMPORT_ROW_OUT_OF_ORDER': case 'EXPORT_TOO_LARGE': return e.message;
    // Usuarios del equipo (ADR-56): el servidor ya redacta el motivo
    case 'LAST_ADMIN': case 'SELF_NOT_ALLOWED': case 'MEMBER_EXISTS': case 'INVITE_NOT_ALLOWED': case 'ROLE_UNCHANGED': case 'MEMBER_INACTIVE': return e.message;
    // Eliminar y recuperar empresas (ADR-59): el servidor ya redacta el motivo
    case 'PASSWORD_INVALID': return 'La contraseña no es correcta.';
    // Restablecer el acceso de otra persona (ADR-71): el servidor ya redacta el motivo (sin revelar otras empresas)
    case 'RESET_NOT_ALLOWED': case 'ACCESS_RESET_UNAVAILABLE': return e.message;
    case 'ALREADY_DELETED': case 'AGENCY_HAS_CLIENTS': case 'COMPANY_DELETED': case 'NOT_RECOVERABLE': case 'RECOVERY_WINDOW_CLOSED': return e.message;
    // Descargar todo (F3b)
    case 'NOT_DELETED': case 'EXPORT_NOT_READY': return e.message;
    case 'INVITATION_ALREADY_ACCEPTED': return 'Esta invitación ya fue aceptada.';
    // Mensajes del servidor ya redactados para la persona (nombres de plan duplicados, plan en uso…)
    case 'PLAN_NAME_TAKEN': case 'PLAN_IN_USE': case 'PLAN_ARCHIVED': case 'PLAN_NOT_FOUND': return e.message;
    case 'EXTENSION_NOT_PENDING': return 'Esta solicitud ya fue resuelta (quizá por otra persona). Se actualizó la lista.';
    case 'EXTENSION_ALREADY_USED': return 'Tu cuenta ya usó su extensión.';
    case 'VALIDATION_ERROR': return 'Revisa los datos ingresados.';
    case 'UNAUTHORIZED': return 'Correo o contraseña incorrectos.';
    // Biblioteca de archivos (V21, ADR-75): el servidor ya redacta el motivo (sin claves ni direcciones del almacenamiento)
    case 'QUOTA_EXCEEDED': case 'FOLDER_EXISTS': case 'FOLDER_NOT_EMPTY': case 'VIRUS_SCAN_REQUIRED': return e.message;
    default: return e.status >= 500 ? 'Tuvimos un problema de nuestro lado. Inténtalo en unos minutos.' : fallback;
  }
}
