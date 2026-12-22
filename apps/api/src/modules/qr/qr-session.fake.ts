import { randomUUID } from 'node:crypto';
import type { EvolutionConnectionState } from '../channels';
import { QrSessionError, type QrCodeResult, type QrCredentials, type QrQuoted, type QrRecentMessages, type QrSendMedia, type QrSent, type QrSentTarget, type QrSessionProvider, type QrErrorCode } from './qr-session.port';

/** Clave que acepta el fake: cualquier otra se rechaza como `not_configured` (igual que Evolution con una clave equivocada). */
export const FAKE_QR_KEY = 'fake-qr-key';

export interface FakeInstance {
  state: EvolutionConnectionState;
  webhookUrl: string;
  qrCalls: number;
}
export interface FakeQrSent {
  readonly instance: string;
  readonly to: string;
  readonly text: string | null;
  readonly media: { kind: string; mimeType: string; bytes: number; filename: string | null } | null;
  readonly externalId: string;
  /** Si fue una respuesta citada (v13 S3.3): el mensaje citado. */
  readonly replyTo?: { readonly externalId: string; readonly fromMe: boolean; readonly text: string | null };
}

/**
 * Evolution de mentira (M9.6) para desarrollo y pruebas (`QR_PROVIDER=fake`; se rechaza en producción): guarda las instancias y los envíos en memoria, deja decidir el estado de la sesión
 * (`setState`) y hacer fallar el próximo envío (`failNext`). Cumple el mismo contract test que {@link EvolutionProvider}.
 */
export class FakeQrSession implements QrSessionProvider {
  readonly name = 'fake' as const;
  readonly instances = new Map<string, FakeInstance>();
  readonly sent: FakeQrSent[] = [];
  /** Ediciones y eliminaciones pedidas, en orden. */
  readonly changes: Array<{ readonly instance: string; readonly type: 'edit' | 'delete'; readonly externalId: string; readonly remoteJid: string; readonly text: string | null }> = [];
  /** Fotos de perfil por teléfono (dígitos): lo que «WhatsApp» devolvería. */
  readonly pictures = new Map<string, string>();
  /** Indicadores de escribiendo pedidos (v34), en orden. */
  readonly presences: Array<{ readonly instance: string; readonly to: string; readonly state: 'composing' | 'paused' }> = [];
  /** Lo que «Evolution» tiene guardado por instancia (forma de un `messages.upsert`): para probar «ponerse al día» (v19 B3). */
  readonly stored = new Map<string, Array<Record<string, unknown>>>();
  private failures: QrSessionError[] = [];

  reset(): void {
    this.instances.clear();
    this.sent.length = 0;
    this.changes.length = 0;
    this.pictures.clear();
    this.identities.clear();
    this.stored.clear();
    this.presences.length = 0;
    this.failures = [];
  }

  /** El próximo envío (o edición o eliminación) falla con este código. */
  failNext(code: QrErrorCode): void {
    this.failures.push(new QrSessionError(code, 'Fallo simulado'));
  }

  /** Número y perfil que «WAHA» diría tener la sesión (para probar que el latido los aprende). */
  readonly identities = new Map<string, { phone: string | null; profileName: string | null }>();
  identity(c: QrCredentials, instance: string): Promise<{ phone: string | null; profileName: string | null } | null> {
    try {
      this.check(c);
      return Promise.resolve(this.identities.get(instance) ?? null);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  setState(instance: string, state: EvolutionConnectionState): void {
    const i = this.instances.get(instance);
    if (i) i.state = state;
  }

  private check(c: QrCredentials): void {
    if (c.apiKey !== FAKE_QR_KEY) throw new QrSessionError('not_configured', 'El servidor de WhatsApp por QR rechazó la clave de la plataforma');
  }
  private get(instance: string): FakeInstance {
    // Para las pruebas en navegador (la API corre aparte): una instancia sembrada en la base con este prefijo, que la aplicación nunca genera, cuenta como una sesión ya abierta
    if (!this.instances.has(instance) && instance.startsWith('fake-open-')) this.instances.set(instance, { state: 'open', webhookUrl: '', qrCalls: 0 });
    const i = this.instances.get(instance);
    if (!i) throw new QrSessionError('not_found', 'La instancia de WhatsApp por QR no existe');
    return i;
  }

  createInstance(c: QrCredentials, input: { instance: string; webhookUrl: string }): Promise<void> {
    try {
      this.check(c);
      this.instances.set(input.instance, { state: 'connecting', webhookUrl: input.webhookUrl, qrCalls: 0 });
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  fetchProfilePicture(c: QrCredentials, instance: string, phone: string): Promise<string | null> {
    try {
      this.check(c);
      if (this.get(instance).state !== 'open') throw new QrSessionError('session_down', 'La sesión de WhatsApp no está abierta: hay que escanear el QR de nuevo');
      return Promise.resolve(this.pictures.get(phone) ?? null);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  requestQr(c: QrCredentials, instance: string): Promise<QrCodeResult> {
    try {
      this.check(c);
      const i = this.get(instance);
      i.qrCalls += 1;
      return Promise.resolve(i.state === 'open' ? { base64: null, state: 'open' } : { base64: `data:image/png;base64,FAKE-QR-${i.qrCalls}`, state: 'connecting' });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  state(c: QrCredentials, instance: string): Promise<EvolutionConnectionState> {
    try {
      this.check(c);
      return Promise.resolve(this.get(instance).state);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  logout(c: QrCredentials, instance: string): Promise<void> {
    try {
      this.check(c);
      this.get(instance).state = 'logged_out';
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  deleteInstance(c: QrCredentials, instance: string): Promise<void> {
    try {
      this.check(c);
      this.instances.delete(instance);
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  listRecentMessages(c: QrCredentials, instance: string, input: { sinceMs: number; maxRecords: number }): Promise<QrRecentMessages> {
    try {
      this.check(c);
      this.get(instance);
      // Igual que Evolution: sin grupos ni estados, más nuevos primero y el tope vale por cada sentido (entrante / escrito desde el teléfono)
      const jidOf = (r: Record<string, unknown>): string => String((r['key'] as { remoteJid?: unknown } | undefined)?.remoteJid ?? '');
      const fromMeOf = (r: Record<string, unknown>): boolean => (r['key'] as { fromMe?: unknown } | undefined)?.fromMe === true;
      const all = (this.stored.get(instance) ?? [])
        .filter((r) => Number(r['messageTimestamp']) * 1000 >= input.sinceMs && !jidOf(r).endsWith('@g.us') && jidOf(r) !== 'status@broadcast')
        .sort((a, b) => Number(b['messageTimestamp']) - Number(a['messageTimestamp']));
      const inb = all.filter((r) => !fromMeOf(r));
      const outb = all.filter((r) => fromMeOf(r));
      return Promise.resolve({ records: [...inb.slice(0, input.maxRecords), ...outb.slice(0, input.maxRecords)], truncated: inb.length > input.maxRecords || outb.length > input.maxRecords });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private send(c: QrCredentials, instance: string, to: string, text: string | null, media: FakeQrSent['media'], replyTo?: QrQuoted): Promise<QrSent> {
    try {
      this.check(c);
      const i = this.get(instance);
      const f = this.failures.shift();
      if (f) throw f;
      if (i.state !== 'open') throw new QrSessionError('session_down', 'La sesión de WhatsApp no está abierta: hay que escanear el QR de nuevo');
      const externalId = `FAKE${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
      this.sent.push({ instance, to, text, media, externalId, ...(replyTo ? { replyTo: { ...replyTo } } : {}) });
      return Promise.resolve({ externalId, remoteJid: `${to}@s.whatsapp.net` });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private change(c: QrCredentials, instance: string, type: 'edit' | 'delete', target: QrSentTarget, text: string | null): Promise<void> {
    try {
      this.check(c);
      const i = this.get(instance);
      const f = this.failures.shift();
      if (f) throw f;
      if (i.state !== 'open') throw new QrSessionError('session_down', 'La sesión de WhatsApp no está abierta: hay que escanear el QR de nuevo');
      this.changes.push({ instance, type, externalId: target.externalId, remoteJid: target.remoteJid, text });
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  editText(c: QrCredentials, instance: string, input: QrSentTarget & { text: string }): Promise<void> {
    return this.change(c, instance, 'edit', input, input.text);
  }

  deleteForEveryone(c: QrCredentials, instance: string, input: QrSentTarget): Promise<void> {
    return this.change(c, instance, 'delete', input, null);
  }

  sendText(c: QrCredentials, instance: string, input: { to: string; text: string; replyTo?: QrQuoted | undefined }): Promise<QrSent> {
    return this.send(c, instance, input.to, input.text, null, input.replyTo);
  }

  sendMedia(c: QrCredentials, instance: string, input: QrSendMedia): Promise<QrSent> {
    if (input.kind === 'sticker') return Promise.reject(new QrSessionError('unsupported', 'Por WhatsApp por QR no se pueden enviar stickers'));
    return this.send(c, instance, input.to, input.caption, { kind: input.kind, mimeType: input.mimeType, bytes: input.bytes.length, filename: input.filename });
  }

  setPresence(c: QrCredentials, instance: string, input: { to: string; state: 'composing' | 'paused' }): Promise<void> {
    try {
      this.check(c);
      this.get(instance);
      this.presences.push({ instance, to: input.to, state: input.state });
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }
}
