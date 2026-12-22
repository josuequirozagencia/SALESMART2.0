import { adThumbnailOf, parseEvolutionWebhook, phoneFromJid, type ParsedEvolution } from '../channels';
import { wahaBareId } from './waha-id';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;
const obj = (v: unknown): Record<string, unknown> | null => (isObj(v) ? v : null);

/** Lee un campo sin distinguir mayúsculas: el dato del motor no está documentado y escribe `sourceID`, `sourceURL`, `stanzaID`, `Message` o `message` según cuál sea. */
function field(o: Record<string, unknown> | null, name: string): unknown {
  if (!o) return undefined;
  if (o[name] !== undefined) return o[name];
  const want = name.toLowerCase();
  return Object.entries(o).find(([k]) => k.toLowerCase() === want)?.[1];
}

/** Un teléfono (con o sin sufijo de dispositivo) en `@c.us`/`@s.whatsapp.net`, o solo dígitos → siempre `@s.whatsapp.net`; cualquier otra cosa (otro `@lid`, vacío) → null. */
function normalizedAltJid(v: string | null): string | null {
  const s = v?.trim();
  if (!s) return null;
  if (/^\d{6,20}(:\d+)?@s\.whatsapp\.net$/.test(s)) return s;
  if (/^\d{6,20}(:\d+)?@c\.us$/.test(s)) return s.replace(/@c\.us$/, '@s.whatsapp.net');
  if (/^\d{6,20}$/.test(s)) return `${s}@s.whatsapp.net`;
  return null;
}

/** Lo que el motor de WAHA guarda en `_data` (sin documentar; distinto por motor): NOWEB en `_data.key` y `_data.message`, GOWS en `_data.Info` y `_data.Message`. */
function engineData(payload: Record<string, unknown>): { key: Record<string, unknown> | null; info: Record<string, unknown> | null; message: Record<string, unknown> | null; pushName: string | null } {
  const data = obj(payload['_data']);
  const info = obj(data?.['Info']);
  return { key: obj(data?.['key']), info, message: obj(field(data, 'message')), pushName: str(info?.['PushName']) ?? str(data?.['pushName']) };
}

/**
 * El teléfono real del OTRO lado cuando el chat llega solo por su `@lid` (ADR-73); sin ninguno, null (no se inventa). En GOWS, `SenderAlt` es quien envía: en lo que escribe la propia línea
 * sería SU número, así que ahí solo vale `RecipientAlt`.
 */
function altJidOf(payload: Record<string, unknown>, fromMe: boolean): string | null {
  const { key, info } = engineData(payload);
  return normalizedAltJid(str(key?.['remoteJidAlt'])) ?? normalizedAltJid(str(info?.[fromMe ? 'RecipientAlt' : 'SenderAlt']));
}

/** La ubicación que comparte WhatsApp, del campo público de WAHA o del dato del motor; las coordenadas pueden llegar como texto. */
function locationOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  const raw = obj(payload['location']);
  if (raw) return { degreesLatitude: Number(raw['latitude']), degreesLongitude: Number(raw['longitude']), name: raw['name'] ?? raw['description'], address: raw['address'] };
  return obj(field(engineData(payload).message, 'locationMessage'));
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'] as const;

/** El archivo según el dato del motor, para cuando WAHA no lo entrega (historial sin descargas o descarga fallida): así el mensaje queda con su tipo en vez de perderse. */
function engineMediaOf(message: Record<string, unknown> | null): { mime: string; filename: unknown; caption: unknown } | null {
  if (!message) return null;
  const inner = obj(field(obj(field(message, 'documentWithCaptionMessage')), 'message')) ?? message;
  for (const k of MEDIA_KEYS) {
    const m = obj(field(inner, k));
    const mime = str(field(m, 'mimetype'));
    if (m && mime) return { mime, filename: field(m, 'fileName'), caption: field(m, 'caption') };
  }
  return null;
}

/** El bloque del anuncio de Meta, donde sea que el motor lo deje: en el `contextInfo` del contenido, también si viene envuelto (mensaje temporal o de una sola vista). */
function findAd(message: Record<string, unknown> | null, depth = 0): Record<string, unknown> | null {
  if (!message || depth > 3) return null;
  for (const v of Object.values(message)) {
    const content = obj(v);
    if (!content) continue;
    const ad = obj(field(obj(field(content, 'contextInfo')), 'externalAdReply'));
    if (ad) return ad;
    const wrapped = findAd(obj(field(content, 'message')), depth + 1);
    if (wrapped) return wrapped;
  }
  return null;
}

/** El anuncio con los mismos nombres que entrega Evolution, para que lo lea la misma regla (V20, ADR-55). */
function adOf(message: Record<string, unknown> | null): Record<string, unknown> | null {
  const ad = findAd(message);
  if (!ad) return null;
  const text = (k: string): string | undefined => str(field(ad, k)) ?? undefined;
  const raw = field(ad, 'thumbnail') ?? field(ad, 'jpegThumbnail');
  const thumbnail = typeof raw === 'string' || Array.isArray(raw) ? raw : Array.isArray(obj(raw)?.['data']) ? obj(raw)!['data'] : raw ?? undefined;
  return {
    sourceId: text('sourceId'), sourceUrl: text('sourceUrl'), title: text('title'), body: text('body'), ctwaClid: text('ctwaClid'), sourceApp: text('sourceApp'),
    ...(thumbnail !== undefined ? { thumbnail } : { fallbackThumbnailUrl: text('thumbnailUrl') }),
  };
}

/** El chat del mensaje y la otra forma de nombrar al cliente. El chat es el del motor: en lo que se escribe desde el teléfono, `to` viene vacío en un chat 1:1 (y en un grupo trae el identificador propio, no el grupo). */
function chatOf(payload: Record<string, unknown>, fromMe: boolean): { chat: string; alt: string | null } | null {
  const engine = engineData(payload);
  const chat = str(engine.info?.['Chat']) ?? str(engine.key?.['remoteJid']) ?? (fromMe ? str(payload['to']) ?? str(payload['from']) : str(payload['from']));
  if (!chat) return null;
  const normalized = chat.replace(/@c\.us$/, '@s.whatsapp.net');
  if (normalized.endsWith('@lid')) return { chat: normalized, alt: altJidOf(payload, fromMe) };
  // Chat por teléfono: si el motor sabe además el `@lid` del cliente, se conserva (una edición puede llegar al chat nombrado de la otra forma)
  const lid = fromMe ? null : [str(engine.info?.['Sender']), str(engine.info?.['SenderAlt'])].find((v) => v?.endsWith('@lid')) ?? null;
  return { chat: normalized, alt: lid };
}

/**
 * Un mensaje de WAHA (del webhook o del historial) con la forma del `data` de un aviso de Evolution, o null si no es un mensaje que se muestre. Lo usan el webhook y «Recuperar mensajes».
 * El sobre original y el dato del motor no pasan de aquí.
 */
export function wahaMessageData(payload: Record<string, unknown>): Record<string, unknown> | null {
  const fromMe = payload['fromMe'] === true;
  const where = chatOf(payload, fromMe);
  if (!where) return null;
  const engine = engineData(payload);
  // Las correcciones y los borrados llegan por sus propios avisos: aquí no son un mensaje nuevo
  if (field(engine.message, 'protocolMessage') || field(engine.message, 'editedMessage')) return null;
  const own = isObj(payload['media']) ? payload['media'] : null;
  const fromEngine = str(own?.['mimetype']) ? null : engineMediaOf(engine.message);
  const mime = str(own?.['mimetype']) ?? fromEngine?.mime ?? null;
  const filename = own?.['filename'] ?? fromEngine?.filename;
  const caption = str(payload['body']) ?? str(fromEngine?.caption) ?? undefined;
  const quoted = str(obj(payload['replyTo'])?.['id']);
  const contextInfo = quoted ? { contextInfo: { stanzaId: wahaBareId(quoted) } } : {};
  const place = locationOf(payload);
  const cards = Array.isArray(payload['vCards']) ? payload['vCards'].length : 0;
  let message: Record<string, unknown>;
  // La ubicación y los contactos van antes que el texto: algunos motores ponen en `body` la miniatura del mapa o la tarjeta en crudo
  if (place) message = { locationMessage: { ...place, ...contextInfo } };
  else if (cards > 0) message = cards === 1 ? { contactMessage: { ...contextInfo } } : { contactsArrayMessage: { contacts: payload['vCards'], ...contextInfo } };
  else if (mime?.startsWith('image/')) message = { imageMessage: { mimetype: mime, caption, ...contextInfo } };
  else if (mime?.startsWith('video/')) message = { videoMessage: { mimetype: mime, caption, ...contextInfo } };
  else if (mime?.startsWith('audio/')) message = { audioMessage: { mimetype: mime, ptt: true, ...contextInfo } };
  else if (mime) message = { documentMessage: { mimetype: mime, fileName: filename, title: filename, caption, ...contextInfo } };
  else if (str(payload['body'])) message = quoted ? { extendedTextMessage: { text: payload['body'], ...contextInfo } } : { conversation: payload['body'] };
  else return null;
  if (typeof payload['__media_base64'] === 'string') message['base64'] = payload['__media_base64'];
  const ad = fromMe ? null : adOf(engine.message);
  return {
    key: { id: wahaBareId(str(payload['id']) ?? ''), remoteJid: where.chat, remoteJidAlt: where.alt ?? where.chat, fromMe },
    messageTimestamp: payload['timestamp'], pushName: str(payload['fromName']) ?? engine.pushName, message,
    ...(ad ? { contextInfo: { externalAdReply: ad } } : {}),
  };
}

/** Quién es la sesión: WAHA la nombra `me` (`{ id: '593…@c.us', pushName }`), en el sobre del aviso o en la respuesta de la sesión. Sin un teléfono reconocible, null (el `@lid` no es un número). */
export function wahaMeOf(me: unknown): { phone: string | null; profileName: string | null } {
  const m = obj(me);
  const jid = normalizedAltJid(str(m?.['id']) ?? str(m?.['jid']));
  return { phone: jid ? phoneFromJid(jid) : null, profileName: str(m?.['pushName']) };
}

export type ParsedWaha = ParsedEvolution & { readonly adThumbnail: ReturnType<typeof adThumbnailOf> };

/** Adapta el sobre público de WAHA a los tipos normalizados ya cubiertos por el lector QR. No guarda el sobre original ni datos de configuración del proveedor. */
export function parseWahaWebhook(body: unknown, now = new Date()): ParsedWaha {
  const plain = (parsed: ParsedEvolution): ParsedWaha => ({ ...parsed, adThumbnail: null });
  const none = (): ParsedWaha => plain(parseEvolutionWebhook(null, now));
  if (!isObj(body)) return none();
  const instance = str(body['session']);
  const event = str(body['event']);
  const payload = isObj(body['payload']) ? body['payload'] : null;
  if (!instance || !event || !payload) return none();
  const upsert = (data: Record<string, unknown>): ParsedWaha => plain(parseEvolutionWebhook({ instance, event: 'messages.upsert', data }, now));

  if (event === 'session.status') {
    const status = str(payload['status'])?.toUpperCase();
    const state = status === 'WORKING' ? 'open' : status === 'STARTING' || status === 'SCAN_QR_CODE' ? 'connecting' : 'close';
    const me = wahaMeOf(body['me'] ?? payload['me']);
    return plain(parseEvolutionWebhook({ instance, event: 'connection.update', data: { state, statusReason: null, wuid: me.phone ? `${me.phone.slice(1)}@s.whatsapp.net` : null, profileName: me.profileName } }, now));
  }

  if (event === 'message.ack') {
    const ack = payload['ack'];
    // 4 = escuchado (nota de voz): sin él un audio escuchado nunca se ponía azul
    const status = ack === 4 ? 'PLAYED' : ack === 3 ? 'READ' : ack === 2 ? 'DELIVERY_ACK' : ack === 1 ? 'SERVER_ACK' : null;
    return status ? plain(parseEvolutionWebhook({ instance, event: 'messages.update', data: { keyId: wahaBareId(str(payload['id']) ?? ''), fromMe: true, status } }, now)) : none();
  }

  if (event === 'message.reaction') {
    const reaction = isObj(payload['reaction']) ? payload['reaction'] : {};
    const chat = str(payload['from']);
    return upsert({
      key: { id: wahaBareId(str(payload['id']) ?? ''), remoteJid: chat?.replace(/@c\.us$/, '@s.whatsapp.net'), fromMe: payload['fromMe'] === true },
      messageTimestamp: payload['timestamp'], message: { reactionMessage: { key: { id: wahaBareId(str(reaction['messageId']) ?? '') }, text: reaction['text'] } },
    });
  }

  if (event === 'message.edited' || event === 'message.revoked') {
    // El borrado trae el aviso en `after`; la corrección, en el propio contenido
    const after = obj(payload['after']);
    const base: Record<string, unknown> = after ? { ...after, _data: after['_data'] ?? payload['_data'] } : payload;
    const info = engineData(base).info;
    const fromMe = base['fromMe'] === true || info?.['IsFromMe'] === true;
    const where = chatOf(base, fromMe);
    const target = str(payload[event === 'message.edited' ? 'editedMessageId' : 'revokedMessageId']);
    if (!where || !target) return none();
    const key = { id: wahaBareId(target) };
    const text = str(payload['body']);
    return upsert({
      key: { id: wahaBareId(str(base['id']) ?? '') || key.id, remoteJid: where.chat, remoteJidAlt: where.alt ?? where.chat, fromMe },
      messageTimestamp: base['timestamp'],
      message: { protocolMessage: event === 'message.edited' ? { type: 14, key, editedMessage: text ? { conversation: text } : {} } : { type: 0, key } },
    });
  }

  if (event !== 'message' && event !== 'message.any') return none();
  const data = wahaMessageData(payload);
  if (!data) return chatOf(payload, payload['fromMe'] === true) ? plain(parseEvolutionWebhook({ instance, event: 'waha.notice', data: {} }, now)) : none();
  return { ...parseEvolutionWebhook({ instance, event: 'messages.upsert', data }, now), adThumbnail: adThumbnailOf(data) };
}
