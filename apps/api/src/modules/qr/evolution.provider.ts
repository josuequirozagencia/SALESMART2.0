import type { EvolutionConnectionState } from '../channels';
import { evolutionFile } from './evolution-file-name';
import { onWhiteBackground } from './evolution-image';
import { QrSessionError, type QrCodeResult, type QrCredentials, type QrQuoted, type QrRecentMessages, type QrSendMedia, type QrSessionProvider, type QrSent, type QrSentTarget } from './qr-session.port';

const TIMEOUT_MS = 20_000;
/** Registros por página y páginas como máximo al recuperar mensajes (v19 B3): acota la lectura aunque Evolution tenga miles. */
const FIND_PAGE_SIZE = 100;
const FIND_MAX_PAGES = 100;
/** Los eventos que Evolution debe mandar a nuestro webhook: los que lee `parseEvolutionWebhook`, más `PRESENCE_UPDATE` (v34, indicador de escribiendo), que `QrWebhookService` intercepta aparte. */
export const EVOLUTION_EVENTS = ['QRCODE_UPDATED', 'CONNECTION_UPDATE', 'MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'PRESENCE_UPDATE'] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * Adaptador de Evolution API v2 (M9.6). Las rutas y los cuerpos salen del spike del 2026-10-27 (Evolution v2.3.7): crear instancia, `connect` (QR), `connectionState`, `logout`, `delete`, `sendText`.
 * **Sin validar contra Evolution real** (ver el informe del spike): `sendMedia` y `sendWhatsAppAudio` —el spike solo envió una imagen por URL—, y el cuerpo de error de cada ruta. Los errores se traducen a
 * códigos nuestros y NUNCA incluyen la clave, el teléfono ni el texto. Un tiempo máximo de 20 s por llamada.
 */
export class EvolutionProvider implements QrSessionProvider {
  readonly name = 'evolution' as const;

  private async call(c: QrCredentials, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { apikey: c.apiKey, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new QrSessionError('unavailable', 'No se pudo conectar con el servidor de WhatsApp por QR');
    }
    const text = await res.text().catch(() => '');
    let json: unknown;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (res.ok) return json;
    const detail = JSON.stringify(json ?? text).toLowerCase();
    if (res.status === 401 || res.status === 403) throw new QrSessionError('not_configured', 'El servidor de WhatsApp por QR rechazó la clave de la plataforma');
    if (res.status === 404 && /instance/.test(detail)) throw new QrSessionError('not_found', 'La instancia de WhatsApp por QR no existe');
    if (res.status === 429) throw new QrSessionError('rate_limited', 'El servidor de WhatsApp por QR limitó las peticiones');
    if (/connection closed|not connected|disconnected|is not open|session/.test(detail)) throw new QrSessionError('session_down', 'La sesión de WhatsApp no está abierta: hay que escanear el QR de nuevo');
    if (/exists.*false|not.*whatsapp|invalid.*number|number.*invalid/.test(detail)) throw new QrSessionError('recipient_invalid', 'El número no puede recibir mensajes de WhatsApp');
    if (res.status >= 500) throw new QrSessionError('unavailable', 'El servidor de WhatsApp por QR falló');
    throw new QrSessionError('rejected', 'El servidor de WhatsApp por QR rechazó la solicitud');
  }

  async createInstance(c: QrCredentials, input: { instance: string; webhookUrl: string }): Promise<void> {
    await this.call(c, 'POST', '/instance/create', {
      instanceName: input.instance,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      rejectCall: false,
      groupsIgnore: true,
      alwaysOnline: false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
      webhook: { url: input.webhookUrl, byEvents: false, base64: true, events: [...EVOLUTION_EVENTS] },
    });
  }

  async requestQr(c: QrCredentials, instance: string): Promise<QrCodeResult> {
    const j = await this.call(c, 'GET', `/instance/connect/${encodeURIComponent(instance)}`);
    const o = isObj(j) ? j : {};
    const state = str(o['state']) === 'open' || (isObj(o['instance']) && str(o['instance']['state']) === 'open') ? 'open' : 'connecting';
    return { base64: str(o['base64']), state };
  }

  async state(c: QrCredentials, instance: string): Promise<EvolutionConnectionState> {
    const j = await this.call(c, 'GET', `/instance/connectionState/${encodeURIComponent(instance)}`);
    const raw = isObj(j) && isObj(j['instance']) ? str(j['instance']['state']) : null;
    return raw === 'open' ? 'open' : raw === 'connecting' ? 'connecting' : 'closed';
  }

  async logout(c: QrCredentials, instance: string): Promise<void> {
    await this.call(c, 'DELETE', `/instance/logout/${encodeURIComponent(instance)}`);
  }

  async deleteInstance(c: QrCredentials, instance: string): Promise<void> {
    try {
      await this.call(c, 'DELETE', `/instance/delete/${encodeURIComponent(instance)}`);
    } catch (e) {
      if (e instanceof QrSessionError && e.code === 'not_found') return; // ya no existía
      throw e;
    }
  }

  /** `POST /chat/sendPresence/{instance}` (v34). `delay` es cuánto dura el «escribiendo…» en el teléfono del cliente antes de apagarse solo; en `paused` no hace falta. */
  async setPresence(c: QrCredentials, instance: string, input: { to: string; state: 'composing' | 'paused' }): Promise<void> {
    await this.call(c, 'POST', `/chat/sendPresence/${encodeURIComponent(instance)}`, { number: input.to, presence: input.state, ...(input.state === 'composing' ? { delay: 8_000 } : {}) });
  }

  private idOf(j: unknown): QrSent {
    const key = isObj(j) && isObj(j['key']) ? j['key'] : null;
    const id = key ? str(key['id']) : null;
    if (!id) throw new QrSessionError('rejected', 'El servidor de WhatsApp por QR no devolvió el identificador del mensaje');
    return { externalId: id, remoteJid: key ? str(key['remoteJid']) : null };
  }

  /** `POST /chat/fetchProfilePictureUrl/{instancia}` → `{ wuid, profilePictureUrl }`. **Sin validar contra Evolution real** (la forma sale de la documentación). Sin foto o con privacidad → null. */
  async fetchProfilePicture(c: QrCredentials, instance: string, phone: string): Promise<string | null> {
    try {
      const j = await this.call(c, 'POST', `/chat/fetchProfilePictureUrl/${encodeURIComponent(instance)}`, { number: phone });
      return isObj(j) ? (str(j['profilePictureUrl']) ?? str(j['profilePicUrl'])) : null;
    } catch (e) {
      if (e instanceof QrSessionError && (e.code === 'rejected' || e.code === 'recipient_invalid')) return null;
      throw e;
    }
  }

  /**
   * `POST /chat/findMessages/{instancia}` con `{ where: { key: { fromMe } }, page, offset }` → `{ messages: { total, records } }`, los más nuevos primero (visto en Evolution v2.3.7 el 2026-11-17 contra la
   * sesión de una empresa real). Se piden por separado los entrantes y los escritos desde el teléfono, y se corta al pasar de `sinceMs`. Los grupos y los estados de WhatsApp (que la plataforma no usa y en
   * Evolution son la mayoría de los registros) no cuentan para el tope, y el tope vale por cada sentido: así una sesión con muchos grupos no deja fuera los chats 1:1 más viejos del periodo. Solo lectura.
   */
  async listRecentMessages(c: QrCredentials, instance: string, input: { sinceMs: number; maxRecords: number }): Promise<QrRecentMessages> {
    const sinceS = input.sinceMs / 1000;
    const out: Array<Record<string, unknown>> = [];
    let truncated = false;
    for (const fromMe of [false, true]) {
      let kept = 0;
      for (let page = 1; page <= FIND_MAX_PAGES; page++) {
        const j = await this.call(c, 'POST', `/chat/findMessages/${encodeURIComponent(instance)}`, { where: { key: { fromMe } }, page, offset: FIND_PAGE_SIZE });
        const messages = isObj(j) ? j['messages'] : null;
        const records = isObj(messages) && Array.isArray(messages['records']) ? (messages['records'] as unknown[]).filter(isObj) : [];
        if (records.length === 0) break;
        let older = 0;
        for (const r of records) {
          const ts = Number(r['messageTimestamp']);
          if (!Number.isFinite(ts) || ts < sinceS) {
            older += 1;
            continue;
          }
          const key = r['key'];
          const jid = isObj(key) && typeof key['remoteJid'] === 'string' ? key['remoteJid'] : '';
          if (jid.endsWith('@g.us') || jid === 'status@broadcast') continue; // no son chats con un cliente
          if (kept >= input.maxRecords) {
            truncated = true;
            continue;
          }
          kept += 1;
          out.push(r);
        }
        if (older === records.length || records.length < FIND_PAGE_SIZE) break; // la página entera ya es anterior al periodo (o era la última)
        if (page === FIND_MAX_PAGES) truncated = true;
      }
    }
    return { records: out, truncated };
  }

  /** `POST /chat/updateMessage/{instancia}`. Evolution exige que `number` sea el mismo chat donde quedó el mensaje. Forma leída del código 2.3.7; **sin validar contra un servidor real**. */
  async editText(c: QrCredentials, instance: string, input: QrSentTarget & { text: string }): Promise<void> {
    const key = { id: input.externalId, fromMe: true, remoteJid: input.remoteJid };
    await this.call(c, 'POST', `/chat/updateMessage/${encodeURIComponent(instance)}`, { number: input.remoteJid, key, text: input.text });
  }

  /** `DELETE /chat/deleteMessageForEveryone/{instancia}`. Forma leída del código 2.3.7; **sin validar contra un servidor real**. */
  async deleteForEveryone(c: QrCredentials, instance: string, input: QrSentTarget): Promise<void> {
    await this.call(c, 'DELETE', `/chat/deleteMessageForEveryone/${encodeURIComponent(instance)}`, { id: input.externalId, fromMe: true, remoteJid: input.remoteJid });
  }

  async sendText(c: QrCredentials, instance: string, input: { to: string; text: string; replyTo?: QrQuoted | undefined }): Promise<QrSent> {
    // Una respuesta citada lleva `quoted` con la clave del mensaje citado (v13 S3.3; forma de la API v2 de Evolution, sin validar contra un servidor real)
    const quoted = input.replyTo ? { quoted: { key: { id: input.replyTo.externalId, fromMe: input.replyTo.fromMe, remoteJid: `${input.to}@s.whatsapp.net` }, message: { conversation: input.replyTo.text ?? '' } } } : {};
    return this.idOf(await this.call(c, 'POST', `/message/sendText/${encodeURIComponent(instance)}`, { number: input.to, text: input.text, ...quoted }));
  }

  async sendMedia(c: QrCredentials, instance: string, input: QrSendMedia): Promise<QrSent> {
    if (input.kind === 'sticker') throw new QrSessionError('unsupported', 'Por WhatsApp por QR no se pueden enviar stickers');
    // Una imagen con transparencia sale sobre blanco (Evolution la convierte a JPEG); como documento sale intacta
    const b64 = (input.kind === 'image' ? await onWhiteBackground(input.bytes) : input.bytes).toString('base64');
    if (input.kind === 'audio') return this.idOf(await this.call(c, 'POST', `/message/sendWhatsAppAudio/${encodeURIComponent(instance)}`, { number: input.to, audio: b64 }));
    // El nombre sale con la extensión del contenido real: Evolution calcula el tipo a partir de él (ver `evolution-file-name`)
    const file = evolutionFile(input.kind, input.mimeType, input.filename);
    return this.idOf(
      await this.call(c, 'POST', `/message/sendMedia/${encodeURIComponent(instance)}`, {
        number: input.to,
        mediatype: input.kind,
        mimetype: file.mimeType,
        media: b64,
        fileName: file.fileName,
        caption: input.caption ?? undefined,
      }),
    );
  }
}
