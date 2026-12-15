import { and, eq } from 'drizzle-orm';
import { messageAttachments, messages, type TenantTx } from '../../db';
import type { TemplateSendComponent } from '../channels';
import { sendPolicy, windowClosedText, type SocialNetwork } from '../conversations';
import type { AttachmentKind } from '../attachments';
import { SOCIAL_CONVERSATION_SHAPE, type SocialAttachmentType, type SocialError, type SocialOutboundService, type SocialSent } from '../social';
import { typedByPerson } from './typed-by-person';

/**
 * La parte del despachador que escribe por una cuenta conectada con Zernio (ADR-82, 82.3): qué se puede enviar y cómo se explica lo que no salió. La ventana se decide al momento de ENVIAR (un
 * mensaje que esperó en cola puede haberse quedado fuera): en WhatsApp, 24 h; en Messenger e Instagram, además, hasta 7 días solo lo que una persona escribió en ese momento.
 */

/** Cuánto se le respeta al proveedor su «espera» (429) antes de dar el mensaje por fallido. */
export const SOCIAL_RATE_GIVE_UP_MS = 60 * 60_000;

/** Fallos pasajeros: se reintentan con espera creciente (con la misma llave, así nunca salen dos mensajes). */
export const SOCIAL_RETRYABLE: ReadonlySet<string> = new Set(['social_unavailable', 'social_attachment', 'social_rate']);

export const SOCIAL_ERROR_TEXT: Readonly<Record<string, string>> = {
  social_account: 'La cuenta conectada está desconectada o hay que volver a autorizarla: el administrador debe revisarla en Configuración › Conexiones',
  social_credentials: 'La plataforma no puede enviar por esta conexión: avisa al administrador de la plataforma',
  social_payment: 'La plataforma no puede enviar por esta conexión en este momento: avisa al administrador de la plataforma',
  social_not_found: 'La conversación ya no está disponible en la red social: espera a que el cliente vuelva a escribir',
  social_rejected: 'La red social rechazó el mensaje (puede estar fuera del plazo permitido, o el cliente no admite este tipo de mensaje)',
  social_template: 'WhatsApp no aceptó la plantilla: sincroniza las plantillas para ver si sigue aprobada y revisa en Meta que la cuenta de WhatsApp tenga un método de pago y la empresa esté verificada',
  social_thread: 'Otra aplicación conectada a la página tiene el control de esta conversación: respóndele desde ella, o en Meta deja «Social Media Connector» (así aparece Zernio) como aplicación predeterminada y permítele tomar el control de las conversaciones',
  social_attachment: 'La red social no pudo descargar el archivo tras varios intentos. Inténtalo de nuevo en unos minutos',
  social_unavailable: 'No pudimos entregarlo tras varios intentos. Inténtalo de nuevo en unos minutos',
  social_rate: 'La red social limitó los envíos de esta cuenta. Inténtalo de nuevo más tarde',
  social_unsupported: 'Por esta conexión solo se pueden enviar texto, imágenes, video, audio y documentos',
  social_not_open: 'La conversación todavía no está abierta en WhatsApp: envíale primero una plantilla aprobada',
  social_unsure: 'No sabemos si la plantilla llegó a salir. Revisa en WhatsApp antes de reintentar, para no enviarla dos veces',
};

/** Una conversación que iniciamos nosotros y que el proveedor aún no tiene (ADR-85): en lugar de su identificador se guarda el teléfono con esta marca. */
export const NEW_SOCIAL_PEER = 'new:';

/** El fallo del proveedor → el código que se guarda en el mensaje. */
export function socialFailureCode(e: SocialError): string {
  switch (e.code) {
    case 'not_configured':
    case 'unauthorized':
      return 'social_credentials';
    case 'payment_required':
      return 'social_payment';
    case 'rate_limited':
      return 'social_rate';
    case 'not_found':
      return 'social_not_found';
    case 'thread_not_owned':
      return 'social_thread';
    case 'attachment_fetch':
      return 'social_attachment';
    case 'in_progress':
    case 'unavailable':
      return 'social_unavailable';
    default:
      return 'social_rejected';
  }
}

export interface SocialPlan {
  accountId: string;
  conversationId: string;
  text: string | null;
  humanAgent: boolean;
  replyToId: string | null;
  file: { storageKey: string; kind: AttachmentKind; mimeType: string; filename: string | null; type: SocialAttachmentType; name: string | null; voiceNote?: boolean } | null;
  /** Una plantilla aprobada de WhatsApp (82.4a): va sola y no depende de la ventana de 24 h. */
  template: { name: string; language: string; components: readonly TemplateSendComponent[] } | null;
  /** El archivo del encabezado de la plantilla (extensión de ADR-86 por Zernio v2, 2026-12): el adjunto saliente del mismo mensaje. */
  headerMedia?: { storageKey: string; kind: 'image' | 'video' | 'document'; mimeType: string; filename: string | null } | null;
  /** El enlace firmado del archivo; se pone fuera de la transacción. */
  url?: string;
  /** El enlace firmado del archivo del encabezado; se pone fuera de la transacción. */
  headerMediaUrl?: string;
  queuedAt: Date;
  /** La conversación aún no existe en el proveedor (ADR-85): se abre con la plantilla, a este teléfono. */
  start?: { participantId: string } | null;
  /** Cuántas veces se reintentó a mano algo que el proveedor ya había aceptado: cada una lleva su propia llave. */
  resend?: number;
}

/** El contador de reintentos a mano guardado en el mensaje. */
export const resendOf = (meta: Record<string, unknown>): number => (typeof meta['resend'] === 'number' ? meta['resend'] : 0);

const ATTACHMENT_TYPE: Readonly<Record<string, SocialAttachmentType>> = { image: 'image', video: 'video', audio: 'audio', document: 'file' };

interface Queued {
  id: string;
  channelAccountId: string;
  kind: string;
  body: string | null;
  meta: Record<string, unknown>;
  senderType: string;
  sentAt: Date;
  replyToMessageId: string | null;
}

export async function prepareSocial(
  tx: TenantTx,
  social: SocialOutboundService,
  m: Queued,
  conv: { peerId: string; network: SocialNetwork | null; lastInboundAt: Date | null },
  now: Date,
): Promise<{ ok: true; plan: SocialPlan } | { ok: false; code: string; text?: string }> {
  const accountId = await social.accountOf(tx, m.channelAccountId);
  if (!accountId || !conv.network) return { ok: false, code: 'social_account' };
  if (!SOCIAL_CONVERSATION_SHAPE.test(conv.peerId)) return { ok: false, code: 'social_not_found' };
  const opening = conv.peerId.startsWith(NEW_SOCIAL_PEER) ? conv.peerId.slice(NEW_SOCIAL_PEER.length) : null;
  if (opening !== null && (conv.network !== 'whatsapp' || m.kind !== 'template')) return { ok: false, code: 'social_not_open' };

  if (m.kind === 'template') {
    if (conv.network !== 'whatsapp') return { ok: false, code: 'social_unsupported' };
    const t = m.meta['template'] as { name?: unknown; language?: unknown; send?: unknown; header_media?: { format?: unknown } } | undefined;
    if (!t || typeof t.name !== 'string' || typeof t.language !== 'string' || !Array.isArray(t.send)) return { ok: false, code: 'template_data' };
    // Plantilla con archivo en el encabezado (extensión de ADR-86 por Zernio v2, 2026-12): su archivo es el adjunto saliente del mismo mensaje
    let headerMedia: SocialPlan['headerMedia'] = null;
    if (t.header_media) {
      const [att] = await tx.select({ storageKey: messageAttachments.storageKey, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, kind: messageAttachments.kind, state: messageAttachments.state, scanStatus: messageAttachments.scanStatus }).from(messageAttachments).where(and(eq(messageAttachments.messageId, m.id), eq(messageAttachments.direction, 'out'))).limit(1);
      if (!att || att.state !== 'ready' || !att.storageKey || att.scanStatus === 'infected' || att.kind !== t.header_media.format) return { ok: false, code: 'attachment_data' };
      headerMedia = { storageKey: att.storageKey, kind: att.kind as 'image' | 'video' | 'document', mimeType: att.mimeType, filename: att.filename };
    }
    return { ok: true, plan: { accountId, conversationId: conv.peerId, text: null, humanAgent: false, replyToId: null, file: null, template: { name: t.name, language: t.language, components: t.send as TemplateSendComponent[] }, headerMedia, queuedAt: m.sentAt, resend: resendOf(m.meta), start: opening !== null ? { participantId: opening } : null } };
  }

  const attachmentType = ATTACHMENT_TYPE[m.kind];
  if (m.kind !== 'text' && !attachmentType) return { ok: false, code: 'social_unsupported' };

  const facts = { provider: 'zernio', network: conv.network, lastInboundAt: conv.lastInboundAt, now };
  const policy = sendPolicy({ ...facts, typedByPerson: typedByPerson(m) });
  if (policy === 'closed') return { ok: false, code: 'window_closed', text: windowClosedText(facts) };

  let file: SocialPlan['file'] = null;
  if (attachmentType) {
    const [att] = await tx
      .select({ storageKey: messageAttachments.storageKey, mimeType: messageAttachments.mimeType, filename: messageAttachments.filename, kind: messageAttachments.kind, state: messageAttachments.state })
      .from(messageAttachments)
      .where(and(eq(messageAttachments.messageId, m.id), eq(messageAttachments.direction, 'out')))
      .limit(1);
    if (!att || att.state !== 'ready' || !att.storageKey) return { ok: false, code: 'attachment_data' };
    file = { storageKey: att.storageKey, kind: att.kind as AttachmentKind, mimeType: att.mimeType, filename: att.filename, type: attachmentType, name: conv.network === 'whatsapp' && attachmentType === 'file' ? att.filename : null };
  } else if (m.body === null) return { ok: false, code: 'social_unsupported' };

  // Solo WhatsApp admite citar; en Messenger e Instagram no se promete
  let replyToId: string | null = null;
  if (conv.network === 'whatsapp' && m.replyToMessageId) {
    const [q] = await tx.select({ externalId: messages.externalId }).from(messages).where(eq(messages.id, m.replyToMessageId)).limit(1);
    replyToId = q?.externalId ?? null;
  }
  const text = file && file.kind === 'audio' ? null : m.body;
  return { ok: true, plan: { accountId, conversationId: conv.peerId, text, humanAgent: policy === 'human_agent', replyToId, file: file && conv.network === 'whatsapp' && file.mimeType === 'audio/ogg' ? { ...file, voiceNote: true } : file, template: null, queuedAt: m.sentAt, resend: resendOf(m.meta) } };
}

export async function attemptSocial(social: SocialOutboundService, plan: SocialPlan, messageId: string): Promise<SocialSent & { conversationId?: string }> {
  const idempotencyKey = plan.resend ? `${messageId}-r${plan.resend}` : messageId;
  if (plan.start && plan.template) {
    const started = await social.start({ accountId: plan.accountId, participantId: plan.start.participantId, template: plan.template, idempotencyKey });
    // Sin identificador del mensaje queda «enviado» igual: volver a abrir la conversación lo mandaría dos veces
    return { messageIds: [started.messageId ?? ''], textFailed: false, conversationId: started.conversationId };
  }
  return social.send({
    accountId: plan.accountId,
    conversationId: plan.conversationId,
    text: plan.text,
    attachment: plan.file ? { url: plan.url!, type: plan.file.type, name: plan.file.name, ...(plan.file.voiceNote ? { voiceNote: true } : {}) } : null,
    replyToId: plan.replyToId,
    humanAgent: plan.humanAgent,
    template: plan.template ? { ...plan.template, ...(plan.headerMedia ? { headerMedia: { kind: plan.headerMedia.kind, url: plan.headerMediaUrl!, filename: plan.headerMedia.filename } } : {}) } : null,
    // La misma llave en los reintentos automáticos (no manda dos veces); otra tras un reintento a mano de algo que ya había aceptado y falló, o repetiría su respuesta sin enviar
    idempotencyKey,
  });
}
