import { readLocation } from './location';
import { timingSafeEqual } from 'node:crypto';
import type { DeliveryState, InboundKind, NormalizedEdit, NormalizedInboundEvent, NormalizedMedia, NormalizedMessage, NormalizedReaction, NormalizedReferral, NormalizedStatus } from '../conversations';
import { stripNul } from './meta-webhook';

/**
 * Lector del webhook de Evolution API v2 — WhatsApp por QR, canal NO OFICIAL (M9.6a, ADR-54/ADR-31). Funciones PURAS: sin red ni base de datos. Se escribió contra los eventos REALES que capturó
 * el spike del 2026-10-27 (`spikes/whatsapp-qr/INFORME.md`, Evolution v2.3.7), no contra la documentación. Tolerante: un evento mal formado se descarta y se cuenta, nunca tumba el aviso.
 *
 * Lo aprendido que este lector aplica:
 *  - Evolution manda en CADA evento su `apikey` y la dirección del webhook con su token: aquí se IGNORAN y {@link redactEvolutionPayload} los quita antes de guardar nada.
 *  - Los archivos llegan DENTRO del aviso (`message.base64`): se separan del evento ({@link ParsedEvolution.inlineMedia}) para no guardar megabytes en el registro de avisos.
 *  - Los estados y las reacciones traen un identificador `@lid`, no el teléfono: se correlacionan por el id del mensaje. Un mensaje entrante sin teléfono resoluble se descarta.
 *  - Los estados llegan fuera de orden (el consumidor no los deja retroceder) y `date_time` NO es confiable (viene en hora local etiquetada como UTC): se usa la hora de recepción.
 *  - Los grupos (`@g.us`) y los estados de WhatsApp (`status@broadcast`) NO son una conversación con un cliente: se ignoran. Lo que escribe la persona desde su TELÉFONO (`fromMe`, v9) SÍ entra, como mensaje de
 *    salida con `origin: 'device'` (el destinatario es el cliente); sus reacciones siguen ignoradas. El eco de lo que envía la plataforma también llega así: lo resuelve el consumidor por el id del mensaje.
 */

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const clean = stripNul(v);
  return clean !== '' ? clean : null;
};
const E164_RE = /^\+[1-9]\d{7,14}$/;

/** Claves que Evolution repite en los eventos y que son secretos (o que llevan uno): nunca se guardan ni se registran. */
const SECRET_KEYS = new Set(['apikey', 'destination', 'token', 'jwt', 'secret']);
/** El archivo en base64 que viaja dentro del aviso. */
const INLINE_KEYS = new Set(['base64']);
/** Miniaturas (la del anuncio de Meta y la de los medios): bytes que no se guardan en cada aviso. La del anuncio se guarda UNA vez por anuncio (v20). */
const THUMB_KEYS = new Set(['thumbnail', 'jpegThumbnail']);

/** Copia del aviso apta para guardarse: sin claves secretas y sin los archivos en base64 (que se guardan aparte). */
export function redactEvolutionPayload<T>(value: T): T {
  if (Array.isArray(value)) return value.map((x: unknown) => redactEvolutionPayload(x)) as T;
  if (isObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k.toLowerCase())) continue;
      out[k] = INLINE_KEYS.has(k) && typeof v === 'string' ? `[archivo: ${v.length} caracteres]` : THUMB_KEYS.has(k) && v !== null && typeof v === 'object' ? '[miniatura]' : THUMB_KEYS.has(k) && typeof v === 'string' ? '[miniatura]' : redactEvolutionPayload(v);
    }
    return out as T;
  }
  return value;
}

/** Tamaño máximo de la miniatura de un anuncio que se guarda (las de Evolution pesan 1 a 3 KB). */
export const MAX_AD_THUMBNAIL_BYTES = 100_000;

/**
 * La miniatura del anuncio de Meta que trae el aviso (v20): `externalAdReply.thumbnail`, que Evolution manda como lista de números (los bytes de un JPEG) o como texto en base64. Devuelve el id del anuncio
 * y los bytes, solo si hay `sourceId` y los bytes son realmente una imagen (JPEG, PNG o WebP, por su contenido) de hasta 100 KB. Pura.
 */
export function adThumbnailOf(data: Record<string, unknown>): { sourceId: string; bytes: Buffer; mime: string } | null {
  const holders: unknown[] = [data['contextInfo']];
  const message = isObj(data['message']) ? data['message'] : {};
  for (const v of Object.values(message)) holders.push(isObj(v) ? v['contextInfo'] : null);
  const ad = holders.map((h) => (isObj(h) && isObj(h['externalAdReply']) ? h['externalAdReply'] : null)).find((x) => x !== null);
  if (!ad) return null;
  const sourceId = str(ad['sourceId']);
  const raw = ad['thumbnail'];
  if (!sourceId || sourceId.length > 100 || raw === null || raw === undefined) return null;
  let bytes: Buffer | null = null;
  if (typeof raw === 'string') {
    if (/^[A-Za-z0-9+/=\s]+$/.test(raw) && raw.length <= MAX_AD_THUMBNAIL_BYTES * 2) bytes = Buffer.from(raw, 'base64');
  } else if (Array.isArray(raw) || isObj(raw)) {
    const values = Array.isArray(raw) ? raw : Object.keys(raw).sort((a, b) => Number(a) - Number(b)).map((k) => (raw)[k]);
    if (values.length > 0 && values.length <= MAX_AD_THUMBNAIL_BYTES && values.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 255)) bytes = Buffer.from(values as number[]);
  }
  if (!bytes || bytes.length < 4 || bytes.length > MAX_AD_THUMBNAIL_BYTES) return null;
  const mime = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : bytes.subarray(0, 4).toString('latin1') === '\x89PNG' ? 'image/png' : bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
  return mime ? { sourceId, bytes, mime } : null;
}

/** Token del webhook (`?token=`) comparado en tiempo constante. Un token vacío nunca autentica. */
export function verifyEvolutionToken(given: string | null | undefined, expected: string): boolean {
  if (!given || expected === '') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Estado de la sesión de WhatsApp según Evolution. `logged_out`: el teléfono cerró la sesión (401) y hay que escanear un QR nuevo; `closed`: se cayó por otra razón; `connecting` NO es una caída. */
export type EvolutionConnectionState = 'open' | 'connecting' | 'logged_out' | 'closed';

export interface EvolutionConnection {
  readonly state: EvolutionConnectionState;
  /** Código que informó Evolution (`statusReason`): 401 = sesión cerrada desde el teléfono, 428 = QR agotado, 200 = normal. */
  readonly reason: number | null;
  /** Teléfono de la sesión en E.164, cuando Evolution lo informa (al abrirse). */
  readonly phone: string | null;
  /** Nombre del perfil de WhatsApp de la sesión. */
  readonly profileName: string | null;
}

/** Por qué se ignoró un aviso (v19 B1): se cuenta por conexión y hora para «Salud de la conexión». */
export type IgnoredReason = 'group' | 'status' | 'from_me' | 'no_phone' | 'malformed' | 'receipt' | 'unsupported';

export interface ParsedEvolution {
  /** Nombre de la instancia de Evolution (identifica la conexión; hace de «número» del evento normalizado). */
  readonly instance: string | null;
  /** Mensajes, estados y reacciones del aviso (como mucho UN evento: Evolution manda un aviso por evento). */
  readonly events: ReadonlyArray<{ readonly event: NormalizedInboundEvent; readonly raw: Record<string, unknown> }>;
  /** Cambio del estado de la sesión, si el aviso era de conexión. */
  readonly connection: EvolutionConnection | null;
  /** El aviso era un QR nuevo (su contenido NO se conserva) o, si `qrLimit`, Evolution dejó de generar QR y hay que pedir otro. */
  readonly qr: { readonly updated: boolean; readonly limitReached: boolean } | null;
  /** Archivos que llegaron dentro del aviso, por id de mensaje (base64). */
  readonly inlineMedia: ReadonlyMap<string, string>;
  /** Mensajes o estados descartados (grupos, propios del chip, sin teléfono, tipo que no usamos, formato roto). */
  readonly ignored: number;
  /** El motivo, cuando el aviso se ignoró (o era un evento que no usamos); null si se procesó. */
  readonly ignoredReason: IgnoredReason | null;
}

const EMPTY: Omit<ParsedEvolution, 'instance'> = { events: [], connection: null, qr: null, inlineMedia: new Map(), ignored: 0, ignoredReason: null };

/** «123456789012345@lid» → el código `@lid` de WhatsApp (ADR-73); cualquier otro identificador → null. De 5 a 30 dígitos; el sufijo de dispositivo (`:12`) se quita. */
export function lidFromJid(jid: unknown): string | null {
  const s = str(jid);
  const m = s ? /^(\d{5,30})(?::\d+)?@lid$/.exec(s) : null;
  return m ? `${m[1]}@lid` : null;
}

/** «593999999999@s.whatsapp.net» (o con sufijo de dispositivo `:12`) → teléfono E.164; cualquier otro identificador (`@lid`, `@g.us`…) → null. */
export function phoneFromJid(jid: unknown): string | null {
  const s = str(jid);
  const m = s ? /^(\d{6,20})(?::\d+)?@s\.whatsapp\.net$/.exec(s) : null;
  if (!m) return null;
  const phone = `+${m[1]}`;
  return E164_RE.test(phone) ? phone : null;
}

/** Segundos o milisegundos desde 1970 (número, texto o `{low}` de protobuf) → fecha; si no es válida, `fallback`. */
function toDate(v: unknown, fallback: Date): Date {
  const raw = isObj(v) && typeof v['low'] === 'number' ? v['low'] : v;
  const n = typeof raw === 'string' && /^\d{1,14}$/.test(raw) ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const d = new Date(n < 1e11 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

const MEDIA_MESSAGES = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker' } as const satisfies Record<string, InboundKind>;

interface Content {
  kind: InboundKind;
  text: string | null;
  media: NormalizedMedia | null;
  extra: Record<string, unknown>;
  /** El archivo en base64, si vino en el aviso. */
  inline: string | null;
}

/**
 * Avisos internos de WhatsApp que NO son un mensaje (ADR-54, enmienda): la cabecera de un álbum (sus fotos y videos llegan aparte), fijar un mensaje y una mención en un estado. Lista CERRADA: lo que no esté
 * aquí se sigue mostrando como «no compatible», para no esconder nunca algo que no conocemos.
 */
const NOTICE_ONLY = ['albumMessage', 'pinInChatMessage', 'statusMentionMessage'] as const;
/** `protocolMessage.type` de WhatsApp que son señales técnicas: 3 = mensajes temporales activados o quitados; 18 = «el cliente abrió el chat» (aviso de bienvenida). */
const TECHNICAL_PROTOCOL: ReadonlySet<number> = new Set([3, 18]);
const PROTOCOL_EDIT = 14;
/** `protocolMessage.type` 0 = «eliminar para todos». Solo se ignora el NUESTRO (el que pidió Sales Smart o el teléfono de la línea): no es un mensaje nuevo. */
const isRevoke = (message: Record<string, unknown>): boolean => {
  const p = message['protocolMessage'];
  return isObj(p) && (p['type'] === 0 || p['type'] === 'REVOKE') && isObj(p['key']);
};
/** `secretEncType` 2 = la corrección de un mensaje, cifrada. */
const SECRET_EDIT = 2;
/** `pairedMediaType` de una COPIA de algo que ya llega aparte: video HD (2), foto HD (4), clip de una foto en movimiento (6) y video HEVC (8). */
const PAIRED_COPY: ReadonlySet<number> = new Set([2, 4, 6, 8]);
/** Lo mismo en `messageAssociation.associationType`: video HD (5), foto HD (10), foto en movimiento (12) y video HEVC (19). */
const ASSOCIATED_COPY: ReadonlySet<number> = new Set([5, 10, 12, 19]);
/** Largo máximo de un texto guardado (el de la columna). */
const MAX_BODY = 8000;

const num = (v: unknown): number | null => (typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : null);
const at = (o: Record<string, unknown>, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);

/** Una corrección de un mensaje anterior, antes de saber de quién es (eso lo da la clave del aviso). */
interface EditContent {
  readonly edit: { readonly targetId: string; readonly text: string | null; readonly deleted?: true };
}
type Classified = Content | 'reaction' | 'ignore' | EditContent;

/** El texto nuevo de una corrección con el texto visible: el mensaje o el pie del archivo. */
function editedText(edited: Record<string, unknown>): string | null {
  const t =
    str(edited['conversation']) ??
    str(at(edited, 'extendedTextMessage', 'text')) ??
    str(at(edited, 'imageMessage', 'caption')) ??
    str(at(edited, 'videoMessage', 'caption')) ??
    str(at(edited, 'documentMessage', 'caption')) ??
    str(at(edited, 'documentWithCaptionMessage', 'message', 'documentMessage', 'caption'));
  return t === null ? null : t.slice(0, MAX_BODY);
}

/** Lo que WhatsApp manda y no es contenido del cliente: avisos que se ignoran, correcciones y copias. `null`: no es ninguno de estos. */
function noticeOf(id: string, message: Record<string, unknown>): Classified | null {
  const only = (key: string): boolean => isObj(message[key]) && Object.keys(message).every((k) => k === key || k === 'messageContextInfo');
  if (NOTICE_ONLY.some(only)) return 'ignore';
  const protocol = isObj(message['protocolMessage']) ? message['protocolMessage'] : null;
  if (protocol) {
    const type = num(protocol['type']);
    if (type !== null && TECHNICAL_PROTOCOL.has(type)) return 'ignore';
    const targetId = str(at(protocol, 'key', 'id'));
    const edited = isObj(protocol['editedMessage']) ? protocol['editedMessage'] : null;
    if (type === PROTOCOL_EDIT && targetId && edited) return { edit: { targetId, text: editedText(edited) } };
    // El cliente borró para todos un mensaje suyo (el borrado NUESTRO se ignora antes, en `upsert`): no es un mensaje nuevo, se marca el original
    if (targetId && isRevoke(message)) return { edit: { targetId, text: null, deleted: true } };
  }
  const secret = isObj(message['secretEncryptedMessage']) ? message['secretEncryptedMessage'] : null;
  if (secret && num(secret['secretEncType']) === SECRET_EDIT) {
    const targetId = str(at(secret, 'targetMessageKey', 'id'));
    if (targetId) return { edit: { targetId, text: null } };
  }
  // Un «hijo» de otro mensaje: si es una copia (HD, o el clip de una foto en movimiento) se ignora; si no, es contenido real y se lee lo de dentro
  const child = at(message, 'associatedChildMessage', 'message');
  if (isObj(child) && !isObj(child['associatedChildMessage'])) {
    const paired = Object.values(child).some((v) => isObj(v) && PAIRED_COPY.has(num(at(v, 'contextInfo', 'pairedMediaType')) ?? -1));
    const associated = [message, child].some((m) => ASSOCIATED_COPY.has(num(at(m, 'messageContextInfo', 'messageAssociation', 'associationType')) ?? -1));
    if (paired || associated) return 'ignore';
    return contentOf(id, { ...child, ...(message['base64'] !== undefined ? { base64: message['base64'] } : {}) });
  }
  return null;
}

/** Tipos que no se pueden mostrar como son, con el texto que sí se puede decir. `extra.notice` le da su rótulo en la pantalla. */
function explainedOf(message: Record<string, unknown>): Content | null {
  const base = { media: null, inline: null };
  const joined = (parts: Array<string | null>): string | null => {
    const t = parts.filter((x): x is string => x !== null).join('\n');
    return t !== '' ? t.slice(0, MAX_BODY) : null;
  };
  const order = isObj(message['orderMessage']) ? message['orderMessage'] : null;
  if (order) {
    const n = num(order['itemCount']);
    const count = n !== null && n > 0 ? ` (${n} ${n === 1 ? 'producto' : 'productos'})` : '';
    return { ...base, kind: 'unsupported', text: joined([`Pedido del catálogo de WhatsApp${count}. Ábrelo en WhatsApp para ver el detalle.`, str(order['message'])]), extra: { notice: 'order' } };
  }
  if (num(at(message, 'placeholderMessage', 'type')) === 0) {
    return { ...base, kind: 'unsupported', text: 'Este mensaje solo se puede ver en el teléfono: WhatsApp no lo envía a los equipos vinculados.', extra: { notice: 'view_on_phone' } };
  }
  // Una plantilla que manda otro negocio: se muestra el texto que ve quien la recibe
  const tpl = isObj(message['templateMessage']) ? message['templateMessage'] : null;
  if (tpl) {
    const h = ['hydratedTemplate', 'hydratedFourRowTemplate'].map((k) => tpl[k]).find(isObj);
    const i = isObj(tpl['interactiveMessageTemplate']) ? tpl['interactiveMessageTemplate'] : null;
    const text = h
      ? joined([str(h['hydratedTitleText']), str(h['hydratedContentText']), str(h['hydratedFooterText'])])
      : i
        ? joined([str(at(i, 'header', 'title')), str(at(i, 'body', 'text')), str(at(i, 'footer', 'text'))])
        : null;
    if (text !== null) return { ...base, kind: 'interactive', text, extra: {} };
  }
  return null;
}

function contentOf(id: string, message: Record<string, unknown>): Classified {
  if (isObj(message['reactionMessage'])) return 'reaction';
  const inline = str(message['base64']);
  if (str(message['conversation'])) return { kind: 'text', text: str(message['conversation']), media: null, extra: {}, inline: null };
  const ext = isObj(message['extendedTextMessage']) ? message['extendedTextMessage'] : null;
  if (ext && str(ext['text'])) return { kind: 'text', text: str(ext['text']), media: null, extra: {}, inline: null };
  for (const [key, kind] of Object.entries(MEDIA_MESSAGES)) {
    const body = isObj(message[key]) ? message[key] : null;
    if (!body) continue;
    const extra: Record<string, unknown> = {};
    if (typeof body['seconds'] === 'number') extra['seconds'] = body['seconds'];
    if (body['ptt'] === true) extra['voice_note'] = true;
    if (typeof body['pageCount'] === 'number') extra['pages'] = body['pageCount'];
    if (body['isAnimated'] === true) extra['animated'] = true;
    const filename = kind === 'document' ? (str(body['fileName']) ?? str(body['title'])) : null;
    return { kind, text: str(body['caption']), media: { id, mimeType: str(body['mimetype']), filename }, extra, inline };
  }
  const loc = isObj(message['locationMessage']) ? message['locationMessage'] : null;
  if (loc) {
    const where = readLocation(loc['degreesLatitude'], loc['degreesLongitude'], loc['name'], loc['address']);
    return { kind: 'location', text: null, media: null, extra: where ? { location: where } : {}, inline: null };
  }
  if (isObj(message['contactMessage']) || isObj(message['contactsArrayMessage'])) {
    const many = isObj(message['contactsArrayMessage']) && Array.isArray(message['contactsArrayMessage']['contacts']) ? message['contactsArrayMessage']['contacts'].length : 1;
    return { kind: 'contacts', text: null, media: null, extra: { contacts_count: many }, inline: null };
  }
  const reply = isObj(message['buttonsResponseMessage']) ? message['buttonsResponseMessage'] : isObj(message['listResponseMessage']) ? message['listResponseMessage'] : null;
  if (reply) return { kind: 'interactive', text: str(reply['selectedDisplayText']) ?? str(reply['title']), media: null, extra: {}, inline: null };
  // El cliente pulsó un botón de una plantilla: lo que dice el botón
  const tplReply = isObj(message['templateButtonReplyMessage']) ? message['templateButtonReplyMessage'] : null;
  if (tplReply) return { kind: 'interactive', text: str(tplReply['selectedDisplayText']), media: null, extra: {}, inline: null };
  // Mensaje con botones o lista (lo manda otra herramienta o la app de la línea): se muestra el texto que ve el cliente
  const inter = isObj(message['interactiveMessage']) ? message['interactiveMessage'] : null;
  if (inter) {
    const part = (k: string, f: string): string | null => (isObj(inter[k]) ? str(inter[k][f]) : null);
    const text = [part('header', 'title'), part('body', 'text'), part('footer', 'text')].filter((x): x is string => x !== null).join('\n');
    return { kind: 'interactive', text: text !== '' ? text : null, media: null, extra: {}, inline: null };
  }
  return noticeOf(id, message) ?? explainedOf(message) ?? { kind: 'unsupported', text: null, media: null, extra: {}, inline: null };
}

/** Los estados de Evolution (los de Baileys) → los nuestros. `PENDING` no es un estado de entrega: se ignora. */
const STATUS_MAP: Readonly<Record<string, DeliveryState>> = { SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' };

/** El mensaje que este cita (v13 S3.3): Evolution lo informa en `contextInfo.stanzaId` del contenido (texto extendido, imagen, audio…). */
function quotedIdOf(message: Record<string, unknown>): string | null {
  for (const v of Object.values(message)) {
    if (isObj(v) && isObj(v['contextInfo'])) {
      const id = str(v['contextInfo']['stanzaId']);
      if (id) return id;
    }
  }
  return null;
}

/**
 * El anuncio de Meta de donde vino el cliente (v20, ADR-55): Evolution lo trae en `contextInfo.externalAdReply` del aviso (o dentro del contenido del mensaje) con `ctwaClid` (el identificador que Meta pide para
 * atribuir), `sourceId` (el id del ANUNCIO; no trae campaña ni conjunto), `title`, `body`, `sourceUrl` y `sourceApp` (facebook o instagram). Visto en Evolution v2.3.7 contra una empresa real: 199 de 203 avisos
 * con anuncio traían `ctwaClid` y todos `sourceId`. La miniatura NO se lee aquí. Sin `ctwaClid` ni `sourceId` no hay referencia. Función pura.
 */
export function adReferralOf(data: Record<string, unknown>, message: Record<string, unknown>): NormalizedReferral | null {
  const holders: unknown[] = [data['contextInfo'], ...Object.values(message).map((v) => (isObj(v) ? v['contextInfo'] : null))];
  const ad = holders.map((h) => (isObj(h) && isObj(h['externalAdReply']) ? h['externalAdReply'] : null)).find((x) => x !== null);
  if (!ad) return null;
  const s = (k: string, n: number): string | null => {
    const v = ad[k];
    return typeof v === 'string' && v !== '' ? stripNul(v).replace(/\p{Cc}/gu, ' ').trim().slice(0, n) || null : null;
  };
  const app = s('sourceApp', 20)?.toLowerCase() ?? null;
  const ref: NormalizedReferral = { sourceId: s('sourceId', 100), sourceType: 'ad', sourceUrl: s('sourceUrl', 1000), headline: s('title', 300), body: s('body', 500), thumbnailUrl: s('fallbackThumbnailUrl', 1000), ctwaClid: s('ctwaClid', 500), platform: app === 'facebook' || app === 'instagram' ? app : null };
  return ref.ctwaClid !== null || ref.sourceId !== null ? ref : null;
}

function upsert(instance: string, data: Record<string, unknown>, now: Date): Omit<ParsedEvolution, 'instance'> {
  const key = isObj(data['key']) ? data['key'] : null;
  const message = isObj(data['message']) ? data['message'] : null;
  const id = key ? str(key['id']) : null;
  const remote = key ? str(key['remoteJid']) : null;
  if (!key || !message || !id || !remote) return { ...EMPTY, ignored: 1, ignoredReason: 'malformed' };
  // Los grupos y los estados de WhatsApp no son una conversación con un cliente
  if (remote === 'status@broadcast') return { ...EMPTY, ignored: 1, ignoredReason: 'status' };
  if (remote.endsWith('@g.us')) return { ...EMPTY, ignored: 1, ignoredReason: 'group' };
  const fromMe = key['fromMe'] === true;
  if (fromMe && isRevoke(message)) return { ...EMPTY, ignored: 1, ignoredReason: 'from_me' };
  const content = contentOf(id, message);
  if (content === 'reaction') {
    // La reacción que pone el teléfono a un mensaje no se trae (v9, fuera de alcance)
    if (fromMe) return { ...EMPTY, ignored: 1, ignoredReason: 'from_me' };
    const r = message['reactionMessage'] as Record<string, unknown>;
    const target = isObj(r['key']) ? str(r['key']['id']) : null;
    const emoji = typeof r['text'] === 'string' ? stripNul(r['text']).trim() : '';
    if (!target || emoji.length > 32 || /\p{Cc}/u.test(emoji)) return { ...EMPTY, ignored: 1, ignoredReason: 'malformed' };
    const reaction: NormalizedReaction = { targetExternalId: target, emoji: emoji === '' ? null : emoji, at: toDate(data['messageTimestamp'], now) };
    return { ...EMPTY, events: [{ event: { phoneNumberId: instance, messages: [], statuses: [], reactions: [reaction] }, raw: redactEvolutionPayload(data) }] };
  }
  if (content === 'ignore') return { ...EMPTY, ignored: 1, ignoredReason: 'unsupported' };
  if ('edit' in content) {
    const alt = str(key['remoteJidAlt']);
    const edit: NormalizedEdit = { targetExternalId: content.edit.targetId, text: content.edit.text, fromMe, chatIds: alt ? [remote, alt] : [remote], at: toDate(data['messageTimestamp'], now), ...(content.edit.deleted ? { deleted: true } : {}) };
    return { ...EMPTY, events: [{ event: { phoneNumberId: instance, messages: [], statuses: [], reactions: [], edits: [edit] }, raw: redactEvolutionPayload(data) }] };
  }
  // El teléfono sale del identificador de teléfono; si solo hay un `@lid`, se usa la variante `remoteJidAlt` que Evolution da en los chats 1:1
  const from = phoneFromJid(remote) ?? phoneFromJid(key['remoteJidAlt']);
  // Sin teléfono pero con el código `@lid` (ADR-73): el contacto se reconoce por ese código; sin ninguno de los dos no hay a quién atribuir el mensaje
  const lid = lidFromJid(remote) ?? lidFromJid(key['remoteJidAlt']);
  if (!from && !lid) return { ...EMPTY, ignored: 1, ignoredReason: 'no_phone' };
  const quotedId = quotedIdOf(message);
  const msg: NormalizedMessage = {
    externalId: id,
    from,
    ...(lid ? { lid } : {}),
    fromRaw: remote,
    // En un mensaje del teléfono el `pushName` es el de la persona dueña de la línea, no el del cliente
    profileName: fromMe ? null : str(data['pushName']),
    kind: content.kind,
    text: content.text,
    media: content.media,
    extra: content.extra,
    sentAt: toDate(data['messageTimestamp'], now),
    ...(fromMe ? { origin: 'device' as const } : {}),
    ...(!fromMe && adReferralOf(data, message) ? { referral: adReferralOf(data, message) } : {}),
    ...(quotedId ? { replyToExternalId: quotedId } : {}),
  };
  const inline = new Map<string, string>();
  if (content.inline && content.media) inline.set(id, content.inline);
  return { ...EMPTY, inlineMedia: inline, events: [{ event: { phoneNumberId: instance, messages: [msg], statuses: [], reactions: [] }, raw: redactEvolutionPayload(data) }] };
}

function update(instance: string, data: Record<string, unknown>, now: Date): Omit<ParsedEvolution, 'instance'> {
  const id = str(data['keyId']) ?? (isObj(data['key']) ? str(data['key']['id']) : null);
  const status = str(data['status']);
  if (!id || !status) return { ...EMPTY, ignored: 1, ignoredReason: 'malformed' };
  // Solo importan los estados de lo que NOSOTROS enviamos; el «leído» de los mensajes del cliente (fromMe: false) no es un estado de entrega
  if (data['fromMe'] !== true) return { ...EMPTY, ignored: 1, ignoredReason: 'receipt' };
  const state = STATUS_MAP[status.toUpperCase()];
  if (!state) return status.toUpperCase() === 'PENDING' ? { ...EMPTY } : { ...EMPTY, ignored: 1, ignoredReason: 'unsupported' };
  const s: NormalizedStatus = { externalId: id, state, at: now, error: state === 'failed' ? { code: 'unknown', title: 'El envío falló en WhatsApp' } : null };
  return { ...EMPTY, events: [{ event: { phoneNumberId: instance, messages: [], statuses: [s], reactions: [] }, raw: redactEvolutionPayload(data) }] };
}

function connectionOf(data: Record<string, unknown>): EvolutionConnection | null {
  const raw = str(data['state']);
  if (!raw) return null;
  const reason = typeof data['statusReason'] === 'number' ? data['statusReason'] : null;
  const state: EvolutionConnectionState = raw === 'open' ? 'open' : raw === 'connecting' ? 'connecting' : raw === 'close' || raw === 'closed' || raw === 'refused' ? (reason === 401 ? 'logged_out' : 'closed') : 'closed';
  return { state, reason, phone: phoneFromJid(data['wuid']), profileName: str(data['profileName']) };
}

/**
 * Traduce UN aviso de Evolution (su cuerpo JSON ya autenticado con {@link verifyEvolutionToken}) a lo que entiende el núcleo. Los eventos que no usamos
 * (`send.message`, grupos, contactos, chats…) se ignoran sin error; nunca lanza por un contenido mal formado.
 */
export function parseEvolutionWebhook(body: unknown, now = new Date()): ParsedEvolution {
  if (!isObj(body)) return { instance: null, ...EMPTY, ignored: 1, ignoredReason: 'malformed' };
  const instance = str(body['instance']);
  const event = str(body['event'])?.toLowerCase().replaceAll('_', '.') ?? null;
  const data = isObj(body['data']) ? body['data'] : null;
  if (!instance || !event || !data) return { instance, ...EMPTY, ignored: 1, ignoredReason: 'malformed' };
  switch (event) {
    case 'messages.upsert':
      return { instance, ...upsert(instance, data, now) };
    case 'messages.update':
      return { instance, ...update(instance, data, now) };
    case 'connection.update':
      return { instance, ...EMPTY, connection: connectionOf(data) };
    case 'qrcode.updated': {
      const limit = typeof data['statusCode'] === 'number' && data['statusCode'] === 500;
      return { instance, ...EMPTY, qr: { updated: isObj(data['qrcode']), limitReached: limit } };
    }
    default:
      return { instance, ...EMPTY, ignoredReason: 'unsupported' }; // send.message, groups.*, contacts.*, chats.*…: no los usamos (se cuentan aparte, no son «ignorados» con error)
  }
}

/** Vuelve a leer un aviso guardado (ya sin secretos ni archivos). */
export const parseStoredEvolution = (raw: Record<string, unknown>, instance: string, event: string, now = new Date()): ParsedEvolution => parseEvolutionWebhook({ instance, event, data: raw }, now);
