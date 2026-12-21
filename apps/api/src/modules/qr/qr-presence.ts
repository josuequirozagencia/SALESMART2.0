/**
 * Lee el aviso `presence.update` de Evolution o WAHA (v34, indicador de escribiendo): solo 1 a 1 (un grupo o un estado no reconocido se ignora), y solo si trae una de las presencias que
 * nos interesan (`composing`/`recording` → está escribiendo; `paused`/`available`/`online`/`offline` → dejó de hacerlo). Puro, nunca lanza: lo que no se reconoce devuelve `null`.
 * **Sin validar contra Evolution ni WAHA real** (forma exacta del aviso): se construyó con la documentación publicada de cada uno, no con un servidor real.
 */

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const COMPOSING = new Set(['composing', 'recording', 'typing']);
const STOPPED = new Set(['paused', 'available', 'unavailable', 'online', 'offline']);

export interface QrPresenceParsed {
  /** El chat (igual que lo que trae un mensaje de esa misma sesión: `…@s.whatsapp.net`, `…@c.us`…), nunca un grupo. */
  readonly chatRaw: string;
  readonly composing: boolean;
}

function stateOf(raw: unknown): boolean | null {
  const s = str(raw)?.toLowerCase() ?? null;
  if (s && COMPOSING.has(s)) return true;
  if (s && STOPPED.has(s)) return false;
  return null;
}

/** Evolution API (Baileys): `{ event: 'presence.update', data: { id, presences: { [jid]: { lastKnownPresence } } } }`. */
function parseEvolution(body: Record<string, unknown>): QrPresenceParsed | null {
  const data = isObj(body['data']) ? body['data'] : null;
  const chatRaw = data ? str(data['id']) : null;
  if (!chatRaw || chatRaw.endsWith('@g.us') || chatRaw === 'status@broadcast') return null;
  const presences = data && isObj(data['presences']) ? data['presences'] : null;
  if (!presences) return null;
  const values = Object.values(presences);
  if (values.length !== 1 || !isObj(values[0])) return null; // más de una presencia: parece un grupo, no un chat 1 a 1
  const composing = stateOf(values[0]['lastKnownPresence']);
  return composing === null ? null : { chatRaw, composing };
}

/** WAHA: `{ event: 'presence.update', payload: { id, presences: [{ participant, lastKnownPresence }] } }` (docs de WAHA; el arreglo trae una entrada por 1 a 1). */
function parseWaha(body: Record<string, unknown>): QrPresenceParsed | null {
  const payload = isObj(body['payload']) ? body['payload'] : null;
  const chatRaw = payload ? str(payload['id']) : null;
  if (!chatRaw || chatRaw.endsWith('@g.us') || chatRaw === 'status@broadcast') return null;
  const presences = payload && Array.isArray(payload['presences']) ? (payload['presences'] as unknown[]) : null;
  if (!presences || presences.length !== 1 || !isObj(presences[0])) return null;
  const composing = stateOf(presences[0]['lastKnownPresence']);
  return composing === null ? null : { chatRaw, composing };
}

export function parsePresenceWebhook(provider: 'evolution' | 'waha', body: unknown): QrPresenceParsed | null {
  if (!isObj(body)) return null;
  if (str(body['event']) !== 'presence.update') return null;
  try {
    return provider === 'waha' ? parseWaha(body) : parseEvolution(body);
  } catch {
    return null;
  }
}
