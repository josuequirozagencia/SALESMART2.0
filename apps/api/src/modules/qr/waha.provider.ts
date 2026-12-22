import type { EvolutionConnectionState } from '../channels';
import { wahaBareId, wahaFullId } from './waha-id';
import { wahaMeOf, wahaMessageData } from './waha-webhook';
import { QrSessionError, type QrCodeResult, type QrCredentials, type QrQuoted, type QrRecentMessages, type QrSendMedia, type QrSessionProvider, type QrSent, type QrSentTarget } from './qr-session.port';

const TIMEOUT_MS = 20_000;
const HISTORY_PAGE = 200;
/** Los avisos que se piden a cada sesión: las correcciones y los borrados del cliente llegan en los suyos. */
/** WAHA nombra un chat por teléfono como `@c.us`; lo enviado antes por Evolution (conexión cambiada a WAHA) guardó `@s.whatsapp.net`. */
const wahaJid = (jid: string): string => jid.replace(/@s\.whatsapp\.net$/, '@c.us');
export const WAHA_EVENTS = ['message', 'message.any', 'message.ack', 'message.reaction', 'message.edited', 'message.revoked', 'session.status', 'presence.update'] as const;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;

/** Adaptador de WAHA (QR, canal no oficial). Traduce su API al puerto QR y no filtra claves, destinos ni contenido en errores. */
export class WahaProvider implements QrSessionProvider {
  readonly name = 'waha' as const;

  /** `pollMs`/`polls`: cuánto se espera a que una sesión recién reiniciada ofrezca su QR (solo las pruebas lo cambian). */
  constructor(private readonly pollMs = 1000, private readonly polls = 10) {}

  private async call(c: QrCredentials, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { 'X-Api-Key': c.apiKey, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new QrSessionError('unavailable', 'No se pudo conectar con el servidor de WhatsApp por QR');
    }
    const text = await res.text().catch(() => '');
    let json: unknown;
    try { json = text === '' ? null : JSON.parse(text); } catch { json = null; }
    if (res.ok) return json;
    const detail = JSON.stringify(json ?? text).toLowerCase();
    if (res.status === 401 || res.status === 403) throw new QrSessionError('not_configured', 'El servidor de WhatsApp por QR rechazó la clave de la plataforma');
    if (res.status === 404) throw new QrSessionError('not_found', 'La sesión de WhatsApp por QR no existe');
    if (res.status === 429) throw new QrSessionError('rate_limited', 'El servidor de WhatsApp por QR limitó las peticiones');
    if (/not connected|session.*(stopped|closed)|not.*working|needs.*scan/.test(detail)) throw new QrSessionError('session_down', 'La sesión de WhatsApp no está abierta: hay que escanear el QR de nuevo');
    if (/invalid.*(chat|number)|not.*whatsapp/.test(detail)) throw new QrSessionError('recipient_invalid', 'El número no puede recibir mensajes de WhatsApp');
    if (res.status >= 500) throw new QrSessionError('unavailable', 'El servidor de WhatsApp por QR falló');
    throw new QrSessionError('rejected', 'El servidor de WhatsApp por QR rechazó la solicitud');
  }

  async createInstance(c: QrCredentials, input: { instance: string; webhookUrl: string }): Promise<void> {
    await this.call(c, 'POST', '/api/sessions', { name: input.instance, config: { webhooks: [{ url: input.webhookUrl, events: [...WAHA_EVENTS] }] } });
    await this.call(c, 'POST', `/api/sessions/${encodeURIComponent(input.instance)}/start`, {});
  }

  async requestQr(c: QrCredentials, instance: string): Promise<QrCodeResult> {
    let status = await this.rawStatus(c, instance);
    // Si el QR no se escanea a tiempo (6 códigos, unos 2,5 minutos) WAHA deja la sesión en FAILED y ya no da más: hay que reiniciarla
    if (status === 'FAILED' || status === 'STOPPED') {
      await this.call(c, 'POST', `/api/sessions/${encodeURIComponent(instance)}/restart`, {});
      status = await this.settle(c, instance);
      if (status === 'FAILED') {
        // El reinicio no bastó: se borra la vinculación vieja y se arranca de cero (lo que recomienda WAHA)
        await this.logout(c, instance).catch(() => undefined);
        await this.call(c, 'POST', `/api/sessions/${encodeURIComponent(instance)}/start`, {});
        status = await this.settle(c, instance);
      }
    } else if (status === 'STARTING') status = await this.settle(c, instance);
    if (status === 'WORKING') return { base64: null, state: 'open' };
    if (status !== 'SCAN_QR_CODE') return { base64: null, state: 'connecting' };
    let j: unknown;
    try {
      j = await this.call(c, 'GET', `/api/${encodeURIComponent(instance)}/auth/qr?format=image`);
    } catch (e) {
      // El código venció entre mirar el estado y pedirlo: sin código por ahora, sin error
      if (e instanceof QrSessionError && (e.code === 'rejected' || e.code === 'session_down')) return { base64: null, state: 'connecting' };
      throw e;
    }
    const data = isObj(j) ? str(j['data']) : null;
    const mime = isObj(j) ? str(j['mimetype']) ?? 'image/png' : 'image/png';
    return { base64: data ? (data.startsWith('data:') ? data : `data:${mime};base64,${data}`) : null, state: 'connecting' };
  }

  private async rawStatus(c: QrCredentials, instance: string): Promise<string | null> {
    const j = await this.call(c, 'GET', `/api/sessions/${encodeURIComponent(instance)}`);
    return (isObj(j) ? str(j['status'])?.toUpperCase() : null) ?? null;
  }

  /** Espera a que una sesión que está arrancando llegue a un estado con el que se pueda hacer algo. */
  private async settle(c: QrCredentials, instance: string): Promise<string | null> {
    let status: string | null = null;
    for (let i = 0; i < this.polls; i++) {
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
      status = await this.rawStatus(c, instance);
      if (status !== 'STARTING' && status !== 'STOPPED') break;
    }
    return status;
  }

  async state(c: QrCredentials, instance: string): Promise<EvolutionConnectionState> {
    const raw = await this.rawStatus(c, instance);
    return raw === 'WORKING' ? 'open' : raw === 'STARTING' || raw === 'SCAN_QR_CODE' ? 'connecting' : 'closed';
  }

  /** Qué número y perfil tiene la sesión (WAHA los da en `me`). La sesión aún sin vincular no los tiene: null. */
  async identity(c: QrCredentials, instance: string): Promise<{ phone: string | null; profileName: string | null } | null> {
    const j = await this.call(c, 'GET', `/api/sessions/${encodeURIComponent(instance)}`);
    const me = isObj(j) ? wahaMeOf(j['me']) : null;
    return me && (me.phone || me.profileName) ? me : null;
  }

  async logout(c: QrCredentials, instance: string): Promise<void> {
    await this.call(c, 'POST', `/api/sessions/${encodeURIComponent(instance)}/logout`, {});
  }

  async deleteInstance(c: QrCredentials, instance: string): Promise<void> {
    try { await this.call(c, 'DELETE', `/api/sessions/${encodeURIComponent(instance)}`); }
    catch (e) { if (!(e instanceof QrSessionError) || e.code !== 'not_found') throw e; }
  }

  /**
   * Las sesiones creadas antes de que se pidiera un aviso nuevo no lo tienen: se añade a su propio webhook, sin tocar la dirección (lleva el token, que aquí solo se guarda como huella). WAHA reinicia la sesión al
   * guardar (sin volver a escanear). Devuelve si cambió algo.
   */
  async syncEvents(c: QrCredentials, instance: string): Promise<boolean> {
    const path = `/api/sessions/${encodeURIComponent(instance)}`;
    const j = await this.call(c, 'GET', path);
    const config = isObj(j) && isObj(j['config']) ? j['config'] : null;
    const hooks = config && Array.isArray(config['webhooks']) ? (config['webhooks'] as unknown[]) : [];
    const ours = hooks.filter(isObj).find((h) => {
      const url = str(h['url']);
      return url !== null && url.includes('/v1/integrations/qr/webhook/') && !url.includes('***');
    });
    if (!config || !ours) return false;
    const events = Array.isArray(ours['events']) ? ours['events'].filter((e): e is string => typeof e === 'string') : [];
    const missing = WAHA_EVENTS.filter((e) => !events.includes(e));
    if (events.includes('*') || missing.length === 0) return false;
    await this.call(c, 'PUT', path, { config: { ...config, webhooks: hooks.map((h) => (h === ours ? { ...ours, events: [...events, ...missing] } : h)) } });
    return true;
  }

  async fetchProfilePicture(c: QrCredentials, instance: string, phone: string): Promise<string | null> {
    const q = new URLSearchParams({ contactId: this.chatId(phone), session: instance });
    const j = await this.call(c, 'GET', `/api/contacts/profile-picture?${q.toString()}`);
    return isObj(j) ? str(j['profilePictureURL']) ?? str(j['url']) : null;
  }

  async downloadMedia(c: QrCredentials, url: string, maxBytes: number): Promise<{ base64: string; mimeType: string } | null> {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    let base: URL;
    try { base = new URL(c.baseUrl); } catch { return null; }
    if (parsed.username || parsed.password) return null;
    // Sin `WAHA_BASE_URL`, WAHA anuncia sus archivos como `http://localhost:3000`: se pide la MISMA ruta de archivos al servidor configurado. La clave nunca sale hacia otro host.
    if (parsed.origin !== base.origin) {
      if (!parsed.pathname.startsWith('/api/files/')) return null;
      parsed = new URL(`${c.baseUrl.replace(/\/+$/, '')}${parsed.pathname}${parsed.search}`);
    }
    let res: Response;
    try {
      res = await fetch(parsed, { headers: { 'X-Api-Key': c.apiKey }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch { throw new QrSessionError('unavailable', 'No se pudo descargar el archivo de WhatsApp'); }
    if (!res.ok) return null;
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) return null;
    if (!res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const contentType = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0] ?? 'application/octet-stream';
    return { base64: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('base64'), mimeType: contentType };
  }

  /** Lo que WAHA guardó desde `sinceMs`, de todos los chats, del más nuevo al más viejo, sin descargar archivos (el mensaje queda con su tipo). Los grupos y lo demás los descarta quien llama. */
  async listRecentMessages(c: QrCredentials, instance: string, input: { sinceMs: number; maxRecords: number }): Promise<QrRecentMessages> {
    const records: Array<Record<string, unknown>> = [];
    let read = 0;
    let truncated = false;
    for (let offset = 0; !truncated; offset += HISTORY_PAGE) {
      const q = new URLSearchParams({ limit: String(HISTORY_PAGE), offset: String(offset), sortOrder: 'desc', downloadMedia: 'false', 'filter.timestamp.gte': String(Math.floor(input.sinceMs / 1000)) });
      const page = await this.call(c, 'GET', `/api/${encodeURIComponent(instance)}/chats/all/messages?${q.toString()}`);
      if (!Array.isArray(page)) throw new QrSessionError('rejected', 'El servidor de WhatsApp por QR no devolvió el historial');
      for (const item of page) {
        if (read >= input.maxRecords) break;
        read += 1;
        const data = isObj(item) ? wahaMessageData(item) : null;
        if (data) records.push(data);
      }
      if (page.length < HISTORY_PAGE) { truncated = read < offset + page.length; break; }
      truncated = read >= input.maxRecords;
    }
    return { records, truncated };
  }

  private chatId(to: string): string { return `${to}@c.us`; }

  private sent(j: unknown, fallbackChatId: string): QrSent {
    const id = isObj(j) ? str(j['id']) : null;
    if (!id) throw new QrSessionError('rejected', 'El servidor de WhatsApp por QR no devolvió el identificador del mensaje');
    return { externalId: wahaBareId(id), remoteJid: (isObj(j) ? str(j['to']) : null) ?? fallbackChatId };
  }

  async sendText(c: QrCredentials, instance: string, input: { to: string; text: string; replyTo?: QrQuoted | undefined }): Promise<QrSent> {
    const chatId = this.chatId(input.to);
    const response = await this.call(c, 'POST', '/api/sendText', { session: instance, chatId, text: input.text, ...(input.replyTo ? { reply_to: wahaFullId(input.replyTo.fromMe, chatId, input.replyTo.externalId) } : {}) });
    return this.sent(response, chatId);
  }

  async sendMedia(c: QrCredentials, instance: string, input: QrSendMedia): Promise<QrSent> {
    if (input.kind === 'sticker') throw new QrSessionError('unsupported', 'Por WhatsApp por QR no se pueden enviar stickers');
    const chatId = this.chatId(input.to);
    // WhatsApp solo entrega una nota de voz OGG/Opus si el tipo dice su códec; a otro audio se le pide a WAHA que lo convierta
    const ogg = input.kind === 'audio' && input.mimeType.startsWith('audio/ogg');
    const file = { mimetype: ogg ? 'audio/ogg; codecs=opus' : input.mimeType, filename: input.filename ?? `archivo.${input.mimeType.split('/')[1] ?? 'bin'}`, data: input.bytes.toString('base64') };
    const endpoint = input.kind === 'image' ? '/api/sendImage' : input.kind === 'video' ? '/api/sendVideo' : input.kind === 'audio' ? '/api/sendVoice' : '/api/sendFile';
    const response = await this.call(c, 'POST', endpoint, { session: instance, chatId, file, ...(input.kind === 'audio' && !ogg ? { convert: true } : {}), ...(input.caption ? { caption: input.caption } : {}) });
    return this.sent(response, chatId);
  }

  async editText(c: QrCredentials, instance: string, input: QrSentTarget & { text: string }): Promise<void> {
    await this.call(c, 'PUT', `/api/${encodeURIComponent(instance)}/chats/${encodeURIComponent(wahaJid(input.remoteJid))}/messages/${encodeURIComponent(wahaFullId(true, wahaJid(input.remoteJid), input.externalId))}`, { text: input.text });
  }

  async deleteForEveryone(c: QrCredentials, instance: string, input: QrSentTarget): Promise<void> {
    await this.call(c, 'DELETE', `/api/${encodeURIComponent(instance)}/chats/${encodeURIComponent(wahaJid(input.remoteJid))}/messages/${encodeURIComponent(wahaFullId(true, wahaJid(input.remoteJid), input.externalId))}`);
  }

  /** `POST /api/{session}/presence` (v34): `presence` admite `typing`, `recording`, `paused`… por chat; aquí solo se usa `typing` (como «composing») y `paused`. */
  async setPresence(c: QrCredentials, instance: string, input: { to: string; state: 'composing' | 'paused' }): Promise<void> {
    await this.call(c, 'POST', `/api/${encodeURIComponent(instance)}/presence`, { chatId: this.chatId(input.to), presence: input.state === 'composing' ? 'typing' : 'paused' });
  }
}
