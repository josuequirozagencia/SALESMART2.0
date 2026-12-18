import { parseEvolutionWebhook, type ParsedEvolution } from '../channels';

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

/**
 * El teléfono real cuando WAHA avisa de un chat 1:1 solo por su `@lid` (identificador opaco de multidispositivo): no viene en los campos públicos
 * `from`/`to`, pero WAHA a veces ya lo conoce y lo guarda en su dato interno `_data` (distinto por motor, sin documentar formalmente por WAHA;
 * confirmado contra un reporte propio de WAHA — NOWEB en `_data.key.remoteJidAlt`, GOWS en `_data.Info.SenderAlt`). Sin ninguno, null (no se inventa).
 */
function altJidOf(payload: Record<string, unknown>): string | null {
  const data = isObj(payload['_data']) ? payload['_data'] : null;
  if (!data) return null;
  const key = isObj(data['key']) ? data['key'] : null;
  const fromNoweb = normalizedAltJid(key ? str(key['remoteJidAlt']) : null);
  if (fromNoweb) return fromNoweb;
  const info = isObj(data['Info']) ? data['Info'] : null;
  return normalizedAltJid(info ? str(info['SenderAlt']) : null);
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
    const status = ack === 3 ? 'READ' : ack === 2 ? 'DELIVERY_ACK' : ack === 1 ? 'SERVER_ACK' : null;
    return status ? parseEvolutionWebhook({ instance, event: 'messages.update', data: { keyId: payload['id'], fromMe: true, status } }, now) : parseEvolutionWebhook(null, now);
  }

  if (event === 'message.reaction') {
    const reaction = isObj(payload['reaction']) ? payload['reaction'] : {};
    const chat = str(payload['from']);
    return parseEvolutionWebhook({ instance, event: 'messages.upsert', data: {
      key: { id: payload['id'], remoteJid: chat?.replace(/@c\.us$/, '@s.whatsapp.net'), fromMe: payload['fromMe'] === true },
      messageTimestamp: payload['timestamp'], message: { reactionMessage: { key: { id: reaction['messageId'] }, text: reaction['text'] } },
    } }, now);
  }

  if (event !== 'message' && event !== 'message.any') return parseEvolutionWebhook(null, now);
  const chat = str(payload['fromMe'] === true ? payload['to'] : payload['from']);
  if (!chat) return parseEvolutionWebhook(null, now);
  const normalizedChat = chat.replace(/@c\.us$/, '@s.whatsapp.net');
  const media = isObj(payload['media']) ? payload['media'] : null;
  const mime = str(media?.['mimetype']);
  let message: Record<string, unknown>;
  if (mime?.startsWith('image/')) message = { imageMessage: { mimetype: mime, caption: payload['body'] } };
  else if (mime?.startsWith('video/')) message = { videoMessage: { mimetype: mime, caption: payload['body'] } };
  else if (mime?.startsWith('audio/')) message = { audioMessage: { mimetype: mime, ptt: true } };
  else if (mime) message = { documentMessage: { mimetype: mime, fileName: media?.['filename'], title: media?.['filename'], caption: payload['body'] } };
  else if (str(payload['body'])) message = { conversation: payload['body'] };
  else return parseEvolutionWebhook(null, now);
  if (typeof payload['__media_base64'] === 'string') message['base64'] = payload['__media_base64'];
  // Sin el teléfono en el campo público (chat por `@lid`), se busca en el dato interno del motor antes de rendirse a "sin teléfono" (ADR-73)
  const alt = normalizedChat.endsWith('@lid') ? altJidOf(payload) : null;
  return parseEvolutionWebhook({ instance, event: 'messages.upsert', data: {
    key: { id: payload['id'], remoteJid: normalizedChat, remoteJidAlt: alt ?? normalizedChat, fromMe: payload['fromMe'] === true },
    messageTimestamp: payload['timestamp'], pushName: payload['fromName'], message,
  } }, now);
}
