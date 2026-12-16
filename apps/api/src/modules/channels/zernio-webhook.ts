import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DeliveryState, InboundKind, NormalizedInboundEvent, NormalizedMessage, NormalizedReferral } from '../conversations';
import { bsuidOf } from './bsuid';
import type { IgnoredReason } from './evolution-webhook';
import { readLocation } from './location';
import { deepStripNul } from './meta-webhook';

/**
 * Formato de los avisos de Zernio (ADR-82, 82.2). Funciones PURAS: sin red ni base de datos. Escritas sobre su documentación pública y el spike de Messenger (`spikes/zernio/INFORME.md`);
 * de **WhatsApp** se probó con la forma real de los avisos de texto (V30); **Instagram no se ha validado con avisos reales**. Tolerante: lo que no tiene la forma mínima se descarta y se cuenta, nunca tumba el aviso. El núcleo solo ve tipos normalizados.
 */

export const ZERNIO_SIGNATURE_HEADER = 'x-zernio-signature';
/** Los avisos que traen un mensaje: lo que escribe el cliente y lo que sale de la cuenta (escrito en la app de Meta, en el teléfono o por la API). */
export const ZERNIO_MESSAGE_EVENTS: readonly string[] = ['message.received', 'message.sent'];
/** Los avisos del estado de un mensaje que salió de la cuenta (82.3). `failed` solo llega de WhatsApp. */
export const ZERNIO_STATUS_EVENTS: Readonly<Record<string, DeliveryState>> = { 'message.delivered': 'delivered', 'message.read': 'read', 'message.failed': 'failed' };
export const ZERNIO_DISCONNECT_EVENT = 'account.disconnected';
/** Avisos esperados que no traen nada que guardar: se aceptan sin contarlos como «no compatibles». */
export const ZERNIO_SILENT_EVENTS: readonly string[] = ['conversation.started', 'account.connected'];
/** Más archivos que esto en un mismo mensaje se ignoran. */
export const MAX_ZERNIO_ATTACHMENTS = 10;

const SIGNATURE_RE = /^[0-9a-f]{64}$/i;
/** Identificadores de Zernio: van en consultas y en la base. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Quién es la persona en Messenger o Instagram (el identificador de la conversación en esa página o cuenta). */
const SENDER_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const E164_RE = /^\+[1-9]\d{7,14}$/;
const MAX_MESSAGE_ID = 400;
const MAX_BODY = 8000;

/** Firma `X-Zernio-Signature`: HMAC-SHA256 en hexadecimal del cuerpo EXACTO con el secreto del webhook. Comparación en tiempo constante. */
export function verifyZernioSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  const given = header?.trim() ?? '';
  if (!SIGNATURE_RE.test(given) || secret === '') return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), createHmac('sha256', secret).update(rawBody).digest());
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max = 1000): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, max) : null);
const idOf = (v: unknown): string | null => (typeof v === 'string' && ID_RE.test(v) ? v : null);
const oneLine = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) || null : null);
const httpsUrl = (v: unknown, max = 2000): string | null => (typeof v === 'string' && v.length <= max && /^https:\/\//i.test(v) ? v : null);
const dateOf = (v: unknown, fallback: Date): Date => {
  const t = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) && t > 0 ? new Date(t) : fallback;
};

export interface ZernioEnvelope {
  readonly eventId: string;
  readonly event: string;
  /** La cuenta social a la que pertenece: con ella (y solo con ella) se decide la empresa. */
  readonly accountId: string;
  /** Los perfiles y sus identificadores nuestros que el aviso declara: deben coincidir con los de la cuenta. */
  readonly profileIds: readonly string[];
  readonly externalIds: readonly string[];
  /** Un aviso de prueba del proveedor: no se guarda. */
  readonly test: boolean;
}

/** Lo mínimo para enrutar un aviso. null si no tiene esa forma. */
export function readZernioEnvelope(body: unknown): ZernioEnvelope | null {
  if (!isObj(body)) return null;
  const eventId = str(body['id'], 200);
  const event = str(body['event'], 80);
  const account = obj(body['account']);
  const accountId = idOf(account['accountId']) ?? idOf(account['id']) ?? idOf(account['_id']);
  if (!eventId || !event || !accountId) return null;
  const profiles = arr(body['profiles']).filter(isObj);
  const profileIds = [idOf(account['profileId']), ...profiles.map((p) => idOf(p['id']) ?? idOf(p['_id']))].filter((v): v is string => v !== null);
  const externalIds = profiles.map((p) => str(p['externalId'], 200)).filter((v): v is string => v !== null);
  return { eventId, event, accountId, profileIds, externalIds, test: body['test'] === true };
}

/** `account.disconnected`: ¿lo pidió una persona (se da por desconectada) o se cayó la autorización (hay que reconectar)? */
export function zernioDisconnectionIntentional(body: unknown): boolean {
  return isObj(body) && obj(body['account'])['disconnectionType'] === 'intentional';
}

export interface ParsedZernio {
  readonly events: readonly NormalizedInboundEvent[];
  /** Por qué no salió ningún mensaje (para contarlo); null si salió. */
  readonly ignored: IgnoredReason | null;
}

const none = (ignored: IgnoredReason): ParsedZernio => ({ events: [], ignored });

type Network = 'facebook' | 'instagram' | 'whatsapp';
type Who = Pick<NormalizedMessage, 'from' | 'bsuid' | 'social'>;

const phoneOf = (v: unknown): string | null => {
  if (typeof v !== 'string' || !/^\+?\d{8,15}$/.test(v)) return null;
  const phone = v.startsWith('+') ? v : `+${v}`;
  return E164_RE.test(phone) ? phone : null;
};

/**
 * Quién es el CLIENTE. En lo que entra es el remitente; en lo que sale, la otra parte de la conversación: el remitente de un saliente es la cuenta de la empresa y nunca se usa (spike, hallazgo 2).
 * Messenger e Instagram no traen teléfono; WhatsApp puede traer teléfono, BSUID (ADR-81) o ambos.
 */
function customerOf(network: Network, incoming: boolean, message: Json, conversation: Json): Who | null {
  const sender = incoming ? obj(message['sender']) : {};
  const participant = str(conversation['participantId'], 200) ?? (incoming ? str(sender['id'], 200) : null);
  if (network !== 'whatsapp') {
    if (!participant || !SENDER_RE.test(participant)) return null;
    return { from: null, social: { kind: network === 'facebook' ? 'fb_sender' : 'ig_sender', value: participant } };
  }
  const phone = phoneOf(sender['phoneNumber']) ?? phoneOf(participant) ?? phoneOf(sender['id']);
  const bsuid = bsuidOf(sender['businessScopedUserId']) ?? bsuidOf(participant) ?? bsuidOf(sender['id']);
  return phone || bsuid ? { from: phone, ...(bsuid ? { bsuid } : {}) } : null;
}

/** El anuncio de donde viene el mensaje: `metadata.referral` (Messenger, Instagram, WhatsApp) y `metadata.ad`. */
function referralOfZernio(metadata: Json, network: Network): NormalizedReferral | null {
  const r = obj(metadata['referral']);
  const ad = obj(metadata['ad']);
  const context = obj(r['ads_context_data']);
  const sourceId = str(r['ad_id'], 100) ?? str(ad['adId'], 100) ?? str(r['source_id'], 100);
  const ctwaClid = str(r['ctwa_clid'], 500) ?? str(metadata['ctwa_clid'], 500);
  const fromAd = sourceId !== null || ctwaClid !== null || str(r['source'], 40)?.toUpperCase() === 'ADS';
  if (!fromAd) return null;
  return {
    sourceId,
    sourceType: str(r['source_type'], 20) ?? 'ad',
    sourceUrl: httpsUrl(r['source_url'], 1000) ?? httpsUrl(r['referer_uri'], 1000),
    headline: oneLine(context['ad_title'], 300) ?? oneLine(r['headline'], 300),
    body: oneLine(r['body'], 500),
    // Video: fotograma en `thumbnail_url`. Imagen (WhatsApp): solo `image_url`, o `ctwa_image_url` en los metadatos. `video_url` nunca: es el video, no una imagen
    thumbnailUrl: httpsUrl(context['photo_url'], 1000) ?? httpsUrl(r['thumbnail_url'], 1000) ?? httpsUrl(r['image_url'], 1000) ?? httpsUrl(metadata['ctwa_thumbnail_url'], 1000) ?? httpsUrl(metadata['ctwa_image_url'], 1000),
    ctwaClid,
    ...(network === 'facebook' || network === 'instagram' ? { platform: network } : {}),
  };
}

const ATTACHMENT_KIND: Readonly<Record<string, InboundKind>> = { image: 'image', video: 'video', audio: 'audio', sticker: 'sticker', file: 'document' };

type Content = Pick<NormalizedMessage, 'kind' | 'text' | 'media' | 'extra'>;

/** El contenido de un mensaje: uno por archivo (el texto va con el primero) o, sin archivos, el texto, la ubicación o los contactos. */
function contentsOf(baseId: string, message: Json, metadata: Json): Content[] {
  const text = str(message['text'], MAX_BODY);
  const files = arr(message['attachments']).filter(isObj).slice(0, MAX_ZERNIO_ATTACHMENTS);
  if (files.length > 0) {
    return files.map((a, i): Content => {
      const caption = i === 0 ? text : null;
      const kind = ATTACHMENT_KIND[str(a['type'], 20) ?? ''];
      const url = httpsUrl(a['url'], 4000);
      if (!kind) {
        return a['type'] === 'share' ? { kind: 'unsupported', text: caption ?? 'El cliente compartió una publicación. Ábrela en la app de Meta para verla.', media: null, extra: { notice: 'share' } } : { kind: 'unsupported', text: caption, media: null, extra: {} };
      }
      const voice = obj(a['payload'])['voice'] === true;
      return {
        kind,
        text: caption,
        media: url ? { id: `zernio:${baseId}:${i}`.slice(0, 200), mimeType: str(a['mimeType'], 127), filename: oneLine(a['filename'] ?? a['name'], 200), url } : null,
        extra: voice ? { voice_note: true } : {},
      };
    });
  }
  const loc = obj(metadata['location']);
  const where = readLocation(loc['latitude'], loc['longitude'], loc['name'], loc['address']);
  if (where) return [{ kind: 'location', text, media: null, extra: { location: where } }];
  const people = arr(metadata['contacts']).length;
  if (people > 0) return [{ kind: 'contacts', text, media: null, extra: { contacts_count: people } }];
  if (metadata['order'] !== undefined) return [{ kind: 'unsupported', text: text ?? 'Pedido del catálogo de WhatsApp. Ábrelo en WhatsApp para ver el detalle.', media: null, extra: { notice: 'order' } }];
  if (text !== null) return [{ kind: str(metadata['interactiveId'], 200) ? 'interactive' : 'text', text, media: null, extra: {} }];
  return [{ kind: 'unsupported', text: null, media: null, extra: {} }];
}

/** Un aviso de entregado, leído o fallido → el estado del mensaje nuestro con ese identificador de Meta. Del error solo se guarda su código: el texto del proveedor no se copia. */
function statusOf(data: Json, envelope: ZernioEnvelope, state: DeliveryState, receivedAt: Date): ParsedZernio {
  const message = obj(data['message']);
  if (str(message['direction'], 20) === 'incoming') return none('receipt');
  const externalId = str(message['platformMessageId'], MAX_MESSAGE_ID);
  if (!externalId) return none('malformed');
  const raw = obj(data['error'] ?? message['error'])['code'];
  const code = (typeof raw === 'string' || typeof raw === 'number') && /^[A-Za-z0-9_]{1,40}$/.test(String(raw)) ? String(raw) : 'sin_codigo';
  const status = { externalId, state, at: dateOf(data['statusAt'] ?? data['timestamp'], receivedAt), error: state === 'failed' ? { code, title: code === '131053' ? 'Meta no pudo procesar el archivo. Pulsa «Reintentar» o vuelve a grabarlo' : 'la red social no pudo entregar el mensaje' } : null };
  return { events: [{ phoneNumberId: envelope.accountId, messages: [], statuses: [status], reactions: [] }], ignored: null };
}

/**
 * Un aviso `message.received` o `message.sent` → tipos normalizados. El «número» del evento es la cuenta social. `message.sent` es de SALIDA y se marca `external` (se escribió fuera de la
 * plataforma): si es el eco de un envío nuestro, su identificador ya existirá y no se duplica. Con varios archivos salen varios mensajes (`…#2`, `…#3`).
 */
export function parseZernioMessage(body: unknown, receivedAt: Date): ParsedZernio {
  if (!isObj(body)) return none('malformed');
  const data = deepStripNul(body);
  const envelope = readZernioEnvelope(data);
  if (envelope && Object.hasOwn(ZERNIO_STATUS_EVENTS, envelope.event)) return statusOf(data, envelope, ZERNIO_STATUS_EVENTS[envelope.event]!, receivedAt);
  if (!envelope || !ZERNIO_MESSAGE_EVENTS.includes(envelope.event)) return none('unsupported');
  const message = obj(data['message']);
  const conversation = obj(data['conversation']);
  const account = obj(data['account']);
  const metadata = { ...obj(message['metadata']), ...obj(data['metadata']) };
  const platform = str(message['platform'], 40) ?? str(account['platform'], 40);
  if (platform !== 'facebook' && platform !== 'instagram' && platform !== 'whatsapp') return none('unsupported');
  const incoming = envelope.event === 'message.received';
  const direction = str(message['direction'], 20);
  if (direction !== null && direction !== (incoming ? 'incoming' : 'outgoing')) return none('malformed');
  if (conversation['isGroup'] === true || str(conversation['participantId'], 200)?.endsWith('@g.us')) return none('group');

  const zernioId = str(message['id'], MAX_MESSAGE_ID);
  const platformId = str(message['platformMessageId'], MAX_MESSAGE_ID);
  const baseId = platformId ?? (zernioId ? `zernio:${zernioId}` : null);
  const peer = str(message['conversationId'], 200) ?? str(conversation['id'], 200);
  if (!baseId || !peer) return none('malformed');
  const who = customerOf(platform, incoming, message, conversation);
  if (!who) return none(platform === 'whatsapp' ? 'no_phone' : 'malformed');

  const profileName = oneLine(incoming ? obj(message['sender'])['name'] : null, 200) ?? oneLine(conversation['participantName'], 200);
  const replyTo = str(metadata['quotedMessageId'], MAX_MESSAGE_ID);
  const sentAt = dateOf(message['sentAt'] ?? data['timestamp'], receivedAt);
  const referral = incoming ? referralOfZernio(metadata, platform) : null;

  const messages = contentsOf(zernioId ?? baseId, message, metadata).map((c, i): NormalizedMessage => ({
    externalId: i === 0 ? baseId : `${baseId}#${i + 1}`,
    ...who,
    // A quien se le responde en Zernio es la CONVERSACIÓN (82.3)
    fromRaw: peer,
    profileName,
    ...c,
    extra: { ...c.extra, ...(zernioId ? { zernio_message_id: zernioId } : {}) },
    sentAt,
    ...(i === 0 && referral ? { referral } : {}),
    ...(i === 0 && replyTo ? { replyToExternalId: replyTo } : {}),
    ...(incoming ? {} : { origin: 'external' as const }),
  }));
  return { events: [{ phoneNumberId: envelope.accountId, messages, statuses: [], reactions: [] }], ignored: null };
}
