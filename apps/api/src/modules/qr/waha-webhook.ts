import { parseEvolutionWebhook, type ParsedEvolution } from '../channels';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;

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
  return parseEvolutionWebhook({ instance, event: 'messages.upsert', data: {
    key: { id: payload['id'], remoteJid: normalizedChat, remoteJidAlt: normalizedChat, fromMe: payload['fromMe'] === true },
    messageTimestamp: payload['timestamp'], pushName: payload['fromName'], message,
  } }, now);
}
