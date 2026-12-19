import { parseEvolutionWebhook, type ParsedEvolution } from '../channels';
import { wahaBareId } from './waha-id';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;

/** Un teléfono (con o sin sufijo de dispositivo) en `@c.us`/`@s.whatsapp.net`, o solo dígitos → siempre `@s.whatsapp.net`; cualquier otra cosa (otro `@lid`, vacío) → null. */
function normalizedAltJid(v: string | null): string | null {
  const s = v?.trim();
  if (!s) return null;
  if (/^\d{6,20}(:\d+)?@s\.whatsapp\.net$/.test(s)) return s;
  if (/^\d{6,20}(:\d+)?@c\.us$/.test(s)) return s.replace(/@c\.us$/, '@s.whatsapp.net');
  if (/^\d{6,20}$/.test(s)) return `${s}@s.whatsapp.net`;
  return null;
}

const obj = (v: unknown): Record<string, unknown> | null => (isObj(v) ? v : null);

/** Lo que el motor de WAHA guarda en `_data` (sin documentar; distinto por motor): NOWEB en `_data.key`, GOWS en `_data.Info`. */
function engineData(payload: Record<string, unknown>): { key: Record<string, unknown> | null; info: Record<string, unknown> | null; pushName: string | null } {
  const data = obj(payload['_data']);
  const info = obj(data?.['Info']);
  return { key: obj(data?.['key']), info, pushName: str(info?.['PushName']) ?? str(data?.['pushName']) };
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
  return obj(obj(obj(payload['_data'])?.['Message'])?.['locationMessage']);
}

/** Adapta el sobre público de WAHA a los tipos normalizados ya cubiertos por el lector QR. No guarda el sobre original ni datos de configuración del proveedor. */
export function parseWahaWebhook(body: unknown, now = new Date()): ParsedEvolution {
  if (!isObj(body)) return parseEvolutionWebhook(null, now);
  const instance = str(body['session']);
  const event = str(body['event']);
  const payload = isObj(body['payload']) ? body['payload'] : null;
  if (!instance || !event || !payload) return parseEvolutionWebhook(null, now);

  if (event === 'session.status') {
    const status = str(payload['status'])?.toUpperCase();
    const state = status === 'WORKING' ? 'open' : status === 'STARTING' || status === 'SCAN_QR_CODE' ? 'connecting' : 'close';
    return parseEvolutionWebhook({ instance, event: 'connection.update', data: { state, statusReason: null, wuid: payload['me'] } }, now);
  }

  if (event === 'message.ack') {
    const ack = payload['ack'];
    // 4 = escuchado (nota de voz): sin él un audio escuchado nunca se ponía azul
    const status = ack === 4 ? 'PLAYED' : ack === 3 ? 'READ' : ack === 2 ? 'DELIVERY_ACK' : ack === 1 ? 'SERVER_ACK' : null;
    return status ? parseEvolutionWebhook({ instance, event: 'messages.update', data: { keyId: wahaBareId(str(payload['id']) ?? ''), fromMe: true, status } }, now) : parseEvolutionWebhook(null, now);
  }

  if (event === 'message.reaction') {
    const reaction = isObj(payload['reaction']) ? payload['reaction'] : {};
    const chat = str(payload['from']);
    return parseEvolutionWebhook({ instance, event: 'messages.upsert', data: {
      key: { id: wahaBareId(str(payload['id']) ?? ''), remoteJid: chat?.replace(/@c\.us$/, '@s.whatsapp.net'), fromMe: payload['fromMe'] === true },
      messageTimestamp: payload['timestamp'], message: { reactionMessage: { key: { id: wahaBareId(str(reaction['messageId']) ?? '') }, text: reaction['text'] } },
    } }, now);
  }

  if (event !== 'message' && event !== 'message.any') return parseEvolutionWebhook(null, now);
  // El chat es el del motor: en lo que se escribe desde el teléfono, `to` viene vacío en un chat 1:1 (y en un grupo trae el identificador propio, no el grupo)
  const fromMe = payload['fromMe'] === true;
  const engine = engineData(payload);
  const chat = str(engine.info?.['Chat']) ?? str(engine.key?.['remoteJid']) ?? (fromMe ? str(payload['to']) ?? str(payload['from']) : str(payload['from']));
  if (!chat) return parseEvolutionWebhook(null, now);
  const normalizedChat = chat.replace(/@c\.us$/, '@s.whatsapp.net');
  const media = isObj(payload['media']) ? payload['media'] : null;
  const mime = str(media?.['mimetype']);
  let message: Record<string, unknown>;
  const place = locationOf(payload);
  const cards = Array.isArray(payload['vCards']) ? payload['vCards'].length : 0;
  // La ubicación y los contactos van antes que el texto: algunos motores ponen en `body` la miniatura del mapa o la tarjeta en crudo
  if (place) message = { locationMessage: place };
  else if (cards > 0) message = cards === 1 ? { contactMessage: {} } : { contactsArrayMessage: { contacts: payload['vCards'] } };
  else if (mime?.startsWith('image/')) message = { imageMessage: { mimetype: mime, caption: payload['body'] } };
  else if (mime?.startsWith('video/')) message = { videoMessage: { mimetype: mime, caption: payload['body'] } };
  else if (mime?.startsWith('audio/')) message = { audioMessage: { mimetype: mime, ptt: true } };
  else if (mime) message = { documentMessage: { mimetype: mime, fileName: media?.['filename'], title: media?.['filename'], caption: payload['body'] } };
  else if (str(payload['body'])) message = { conversation: payload['body'] };
  else return parseEvolutionWebhook(null, now);
  if (typeof payload['__media_base64'] === 'string') message['base64'] = payload['__media_base64'];
  // Sin el teléfono en el campo público (chat por `@lid`), se busca en el dato interno del motor antes de rendirse a "sin teléfono" (ADR-73)
  const alt = normalizedChat.endsWith('@lid') ? altJidOf(payload, fromMe) : null;
  return parseEvolutionWebhook({ instance, event: 'messages.upsert', data: {
    key: { id: wahaBareId(str(payload['id']) ?? ''), remoteJid: normalizedChat, remoteJidAlt: alt ?? normalizedChat, fromMe },
    messageTimestamp: payload['timestamp'], pushName: str(payload['fromName']) ?? engine.pushName, message,
  } }, now);
}
