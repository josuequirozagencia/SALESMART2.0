import { GRAPH_VERSION } from '../../meta/graph-version';
import { BSUID_RE } from './bsuid';
import { createComponents, createdTemplate, normalizeMetaTemplate, providerReason, sendComponents } from './meta-templates';
import { parseMetaWebhook, verifyMetaSignature, wrapMetaValue } from './meta-webhook';
import { WhatsAppProviderError, type CreatedTemplate, type DownloadedMedia, type NewTemplate, type MetaAppCredentials, type MetaAppInfo, type NormalizedTemplate, type NumberInfo, type ParsedWebhook, type RequestContactInfoInput, type SendMediaInput, type SendReactionInput, type SendTemplateInput, type SendTextInput, type SentMessage, type WhatsAppCredentials, type WhatsAppProvider } from './whatsapp.port';

export interface MetaCloudOptions {
  /** Origen de la Graph API (se cambia en las pruebas por un servidor simulado). */
  readonly baseUrl?: string;
  /** Versión de la Graph API. */
  readonly version?: string;
  /** `fetch` inyectable (pruebas). */
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /** ¿Es de confianza el servidor desde el que se descarga un archivo? Por omisión, solo los dominios de Meta (se cambia en las pruebas). */
  readonly trustMediaUrl?: (url: URL) => boolean;
}

const ID_RE = /^[0-9]{5,25}$/;
/** Destino de un mensaje: E.164 sin «+» (8 a 15 dígitos). */
const TO_RE = /^[0-9]{8,15}$/;
/** Destino válido: teléfono en dígitos o BSUID (ADR-81). */
const validTo = (to: string): boolean => TO_RE.test(to) || BSUID_RE.test(to);
/** Un teléfono va en `to`; un BSUID, en `recipient` (ADR-81, 81.2; sin validar contra Meta real). */
const recipientOf = (to: string): { to: string } | { recipient: string } => (BSUID_RE.test(to) ? { recipient: to } : { to });
/** Largo máximo del texto de un mensaje de WhatsApp. */
const MAX_TEXT = 4096;
/** Códigos de error de la Cloud API que significan «ese destinatario no puede recibir»: número inválido o sin WhatsApp, fuera de la lista de prueba, no registrado. */
const RECIPIENT_CODES: ReadonlySet<number> = new Set([131026, 131030, 131021, 133010]);
/** Códigos de límite de envíos (por número, por par o general). */
const RATE_CODES: ReadonlySet<number> = new Set([130429, 131056, 80007, 4]);
/** Plantilla que ya no existe (132001), en pausa (132015) o deshabilitada (132016). */
const TEMPLATE_GONE_CODES: ReadonlySet<number> = new Set([132001, 132015, 132016]);
/** Variables que no coinciden con la plantilla: cantidad (132000), texto demasiado largo (132005), política de formato (132007), formato del parámetro (132012) o parámetro inválido (132018, desde la v23). */
const TEMPLATE_PARAM_CODES: ReadonlySet<number> = new Set([132000, 132005, 132007, 132012, 132018]);
/** Subir o descargar un archivo que Meta no aceptó o no pudo leer (131053 al subir, 131052 al descargar). */
const MEDIA_CODES: ReadonlySet<number> = new Set([131053, 131052]);
/** Tope de espera al subir o descargar un archivo. */
const MEDIA_TIMEOUT_MS = 60_000;
/** Dominios desde los que Meta entrega los archivos: el token solo se envía a ellos (nunca a una dirección arbitraria que venga en una respuesta). */
const MEDIA_HOSTS = ['fbsbx.com', 'facebook.com', 'facebook.net', 'fbcdn.net', 'whatsapp.net', 'whatsapp.com'];
const defaultTrustMediaUrl = (u: URL): boolean => u.protocol === 'https:' && !u.username && !u.password && MEDIA_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
/** Páginas de 100 plantillas que se leen como máximo por sincronización (2000 plantillas). */
const MAX_TEMPLATE_PAGES = 20;
/** Nombre de plantilla e idioma tal como los acepta la Cloud API. */
const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANG_RE = /^[a-z]{2,3}(_[A-Za-z]{2,4})?$/;
/** Cursor de paginación que devuelve Meta: se reenvía tal cual, pero solo si tiene forma de cursor (nunca se sigue una URL que venga en la respuesta). */
const CURSOR_RE = /^[A-Za-z0-9+/=_-]{1,500}$/;

/** Lee el cuerpo de una respuesta hasta `max` bytes; si pasa, corta la descarga. */
async function readLimited(res: Response, max: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new WhatsAppProviderError('media_rejected', 'El archivo pesa más de lo permitido');
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/**
 * Adaptador de WhatsApp Cloud API de Meta (ADR-02/50). Habla con la Graph API por `fetch` y traduce sus respuestas a los códigos de nuestro puerto.
 * Nunca incluye el token en un error ni en un registro. **Probado solo contra respuestas simuladas** hasta que haya credenciales reales de Meta.
 */
export class MetaCloudProvider implements WhatsAppProvider {
  readonly name = 'meta_cloud' as const;
  private readonly base: string;
  private readonly version: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly trustMediaUrl: (url: URL) => boolean;

  constructor(opts: MetaCloudOptions = {}) {
    this.base = (opts.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '');
    this.version = opts.version ?? GRAPH_VERSION;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.trustMediaUrl = opts.trustMediaUrl ?? defaultTrustMediaUrl;
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
    return verifyMetaSignature(rawBody, signature, appSecret);
  }

  parseWebhook(body: unknown, now?: Date): ParsedWebhook {
    return parseMetaWebhook(body, now);
  }

  parseStored(raw: Record<string, unknown>, now?: Date): ParsedWebhook {
    return parseMetaWebhook(wrapMetaValue(raw), now);
  }

  /**
   * Comprueba que el App ID y el App Secret sean pareja: consulta la app con su token de aplicación (`<id>|<secreto>`), que solo Meta acepta si el secreto es el vigente.
   * El token va en la cabecera, nunca en la dirección. **Sin validar contra Meta real.**
   */
  async describeApp(app: MetaAppCredentials): Promise<MetaAppInfo> {
    const refused = (): WhatsAppProviderError => new WhatsAppProviderError('invalid_token', 'Meta no aceptó el App ID con ese App Secret');
    // El id va en la ruta (solo dígitos) y el secreto en una cabecera: sin espacios ni caracteres de control
    if (!ID_RE.test(app.appId) || !/^[!-~]{8,200}$/.test(app.appSecret)) throw refused();
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${app.appId}?fields=id,name`, {
        method: 'GET',
        headers: { authorization: `Bearer ${app.appId}|${app.appSecret}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    const body = (await res.json().catch(() => null)) as { id?: unknown; name?: unknown; error?: { code?: unknown } } | null;
    if (res.ok) {
      if (typeof body?.id !== 'string') throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
      if (body.id !== app.appId) throw refused();
      return { name: typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 120) : null };
    }
    const code = typeof body?.error?.code === 'number' ? body.error.code : null;
    // 190/101 = token o secreto rechazado; 100/803 y 404 = ese objeto no existe para esa credencial
    if (res.status === 401 || res.status === 404 || (code !== null && [100, 101, 190, 803].includes(code))) throw refused();
    throw new WhatsAppProviderError('unavailable', 'Meta no pudo atender la consulta');
  }

  async describeNumber(credentials: WhatsAppCredentials, phoneNumberId: string): Promise<NumberInfo> {
    // El id va en la ruta: solo dígitos, nunca algo que cambie la URL
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}?fields=display_phone_number,verified_name`, {
        method: 'GET',
        headers: { authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    const body = (await res.json().catch(() => null)) as { display_phone_number?: unknown; verified_name?: unknown; error?: { code?: unknown } } | null;
    if (res.ok) {
      const display = body?.display_phone_number;
      if (typeof display !== 'string' || display === '') throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
      return { displayPhone: display, verifiedName: typeof body?.verified_name === 'string' && body.verified_name !== '' ? body.verified_name : null };
    }
    const code = typeof body?.error?.code === 'number' ? body.error.code : null;
    // 190 = token inválido o vencido; 401 sin código también es credencial rechazada
    if (res.status === 401 || code === 190) throw new WhatsAppProviderError('invalid_token', 'Meta rechazó el token');
    // 100 = el objeto no existe o el token no tiene permiso sobre él; 404 también
    if (res.status === 404 || code === 100) throw new WhatsAppProviderError('number_not_found', 'Meta no encontró ese número con este token');
    throw new WhatsAppProviderError('unavailable', 'Meta no pudo atender la consulta');
  }

  async sendText(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTextInput): Promise<SentMessage> {
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    // El destino va en el cuerpo: solo dígitos (E.164 sin «+»). Un texto vacío o más largo que el máximo de WhatsApp ni siquiera sale a la red
    if (!validTo(input.to)) throw new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido');
    if (input.text === '' || input.text.length > MAX_TEXT) throw new WhatsAppProviderError('rejected', 'El texto no es válido para WhatsApp');
    // Una respuesta citada lleva `context.message_id` con el id del mensaje citado (v13 S3.3; sin validar contra Meta real)
    if (input.replyTo && (input.replyTo.externalId === '' || input.replyTo.externalId.length > 256)) throw new WhatsAppProviderError('rejected', 'El mensaje citado no es válido para WhatsApp');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipientOf(input.to), ...(input.replyTo ? { context: { message_id: input.replyTo.externalId } } : {}), type: 'text', text: { preview_url: false, body: input.text } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    return this.sentOrThrow(res);
  }

  /** Pide el teléfono con el botón nativo «Compartir contacto». Sin validar contra Meta real. */
  async requestContactInfo(credentials: WhatsAppCredentials, phoneNumberId: string, input: RequestContactInfoInput): Promise<SentMessage> {
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    if (!validTo(input.to)) throw new WhatsAppProviderError('recipient_invalid', 'El destino no es válido');
    if (input.text.trim() === '' || input.text.length > 1024) throw new WhatsAppProviderError('rejected', 'El texto no es válido para WhatsApp');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipientOf(input.to), type: 'interactive', interactive: { type: 'request_contact_info', body: { text: input.text }, action: { name: 'request_contact_info' } } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    return this.sentOrThrow(res);
  }

  /** Reacciona a un mensaje del cliente: `type: reaction` con el id del mensaje y el emoji (vacío = quitar la reacción). Sin validar contra Meta real. */
  async sendReaction(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendReactionInput): Promise<SentMessage> {
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    if (!validTo(input.to)) throw new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido');
    if (input.targetExternalId === '' || input.targetExternalId.length > 256 || input.emoji.length > 16) throw new WhatsAppProviderError('rejected', 'La reacción no es válida para WhatsApp');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipientOf(input.to), type: 'reaction', reaction: { message_id: input.targetExternalId, emoji: input.emoji } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    return this.sentOrThrow(res);
  }

  /**
   * Todas las plantillas de la cuenta de WhatsApp Business, de cualquier estado. Se pagina con el cursor `after` de Meta (nunca se sigue una URL de la respuesta) hasta
   * `MAX_TEMPLATE_PAGES`; una entrada que no se entiende se descarta.
   */
  async listTemplates(credentials: WhatsAppCredentials, wabaId: string): Promise<readonly NormalizedTemplate[]> {
    if (!ID_RE.test(wabaId)) throw new WhatsAppProviderError('number_not_found', 'El identificador de la cuenta de WhatsApp Business no es válido');
    const out: NormalizedTemplate[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_TEMPLATE_PAGES; page++) {
      const qs = new URLSearchParams({ fields: 'id,name,language,status,category,parameter_format,components,rejected_reason', limit: '100' });
      if (after) qs.set('after', after);
      let res: Response;
      try {
        res = await this.fetchFn(`${this.base}/${this.version}/${wabaId}/message_templates?${qs.toString()}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch {
        throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
      }
      const body = (await res.json().catch(() => null)) as { data?: unknown; paging?: { cursors?: { after?: unknown }; next?: unknown }; error?: { code?: unknown } } | null;
      if (!res.ok) {
        const code = typeof body?.error?.code === 'number' ? body.error.code : null;
        if (res.status === 401 || code === 190) throw new WhatsAppProviderError('invalid_token', 'Meta rechazó el token');
        if (res.status === 404 || code === 100) throw new WhatsAppProviderError('number_not_found', 'Meta no encontró la cuenta de WhatsApp Business con este token');
        if (res.status === 429 || (code !== null && RATE_CODES.has(code))) throw new WhatsAppProviderError('rate_limited', 'Meta limitó las consultas por ahora');
        if (res.status >= 500) throw new WhatsAppProviderError('unavailable', 'Meta no pudo atender la consulta');
        throw new WhatsAppProviderError('rejected', code === null ? 'Meta rechazó la consulta' : `Meta rechazó la consulta (código ${code})`);
      }
      if (!Array.isArray(body?.data)) throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
      for (const raw of body.data) {
        const t = normalizeMetaTemplate(raw);
        if (t) out.push(t);
      }
      const next = body.paging?.cursors?.after;
      if (!body.paging?.next || typeof next !== 'string' || !CURSOR_RE.test(next)) break;
      after = next;
    }
    return out;
  }

  async createTemplate(credentials: WhatsAppCredentials, wabaId: string, template: NewTemplate): Promise<CreatedTemplate> {
    if (!ID_RE.test(wabaId)) throw new WhatsAppProviderError('number_not_found', 'El identificador de la cuenta de WhatsApp Business no es válido');
    if (!TEMPLATE_NAME_RE.test(template.name) || !TEMPLATE_LANG_RE.test(template.language)) throw new WhatsAppProviderError('rejected', 'El nombre o el idioma de la plantilla no son válidos');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${wabaId}/message_templates`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ name: template.name, language: template.language, category: template.category.toUpperCase(), components: createComponents(template, 'upper') }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    const body = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
    if (!res.ok) {
      const code = typeof body?.error?.code === 'number' ? body.error.code : null;
      if (res.status === 401 || code === 190) throw new WhatsAppProviderError('invalid_token', 'Meta rechazó el token');
      if (res.status === 429 || (code !== null && RATE_CODES.has(code))) throw new WhatsAppProviderError('rate_limited', 'Meta limitó las consultas por ahora');
      if (res.status >= 500) throw new WhatsAppProviderError('unavailable', 'Meta no pudo atender la solicitud');
      if (res.status === 404) throw new WhatsAppProviderError('number_not_found', 'Meta no encontró la cuenta de WhatsApp Business con este token');
      throw new WhatsAppProviderError('rejected', 'Meta no aceptó la plantilla', providerReason(body?.error) ?? undefined);
    }
    const created = createdTemplate(body, template.category);
    if (!created) throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
    return created;
  }

  async sendTemplate(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTemplateInput): Promise<SentMessage> {
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    if (!validTo(input.to)) throw new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido');
    if (!TEMPLATE_NAME_RE.test(input.name) || !TEMPLATE_LANG_RE.test(input.language)) throw new WhatsAppProviderError('template_unavailable', 'El nombre o el idioma de la plantilla no son válidos');
    const components = sendComponents(input.components);
    // Plantilla con archivo en el encabezado (ADR-86): primero se SUBE a Meta (igual que un adjunto) y el encabezado lo referencia por su identificador
    if (input.headerMedia) {
      const h = input.headerMedia;
      const mediaId = await this.uploadMedia(credentials, phoneNumberId, h.bytes, h.mimeType);
      const media = { id: mediaId, ...(h.kind === 'document' && h.filename ? { filename: h.filename.slice(0, 200) } : {}) };
      components.unshift({ type: 'header', parameters: [{ type: h.kind, [h.kind]: media }] });
    }
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipientOf(input.to), type: 'template', template: { name: input.name, language: { code: input.language }, ...(components.length > 0 ? { components } : {}) } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    return this.sentOrThrow(res);
  }

  /** Sube un archivo a Meta (`POST /{número}/media`, multipart) y devuelve su identificador; debe tener forma de número antes de usarse. */
  private async uploadMedia(credentials: WhatsAppCredentials, phoneNumberId: string, bytes: Buffer, mimeType: string): Promise<string> {
    if (bytes.length === 0 || !/^[a-z]+\/[a-z0-9.+-]+$/.test(mimeType)) throw new WhatsAppProviderError('media_rejected', 'El archivo no es válido para WhatsApp');
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', mimeType);
    form.set('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), 'archivo');
    let up: Response;
    try {
      up = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/media`, { method: 'POST', headers: { authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json' }, body: form, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    const upBody = (await up.json().catch(() => null)) as { id?: unknown; error?: { code?: unknown } } | null;
    if (!up.ok) throw this.failure(up.status, typeof upBody?.error?.code === 'number' ? upBody.error.code : null);
    const mediaId = typeof upBody?.id === 'string' && ID_RE.test(upBody.id) ? upBody.id : null;
    if (mediaId === null) throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
    return mediaId;
  }

  /**
   * Envía un archivo: lo SUBE a Meta (`POST /{número}/media`, multipart) y manda el mensaje que lo referencia por su identificador. El identificador que devuelve Meta
   * debe tener forma de número antes de usarse. Imagen, video y documento admiten pie; el documento, además, nombre; el audio y el sticker no llevan texto.
   */
  async sendMedia(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendMediaInput): Promise<SentMessage> {
    if (!ID_RE.test(phoneNumberId)) throw new WhatsAppProviderError('number_not_found', 'El identificador del número no es válido');
    if (!validTo(input.to)) throw new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido');
    const mediaId = await this.uploadMedia(credentials, phoneNumberId, input.bytes, input.mimeType);
    const caption = input.caption !== null && input.caption !== '' && (input.kind === 'image' || input.kind === 'video' || input.kind === 'document') ? input.caption.slice(0, 1024) : null;
    const media = { id: mediaId, ...(caption !== null ? { caption } : {}), ...(input.kind === 'document' && input.filename ? { filename: input.filename.slice(0, 200) } : {}) };
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/${this.version}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipientOf(input.to), type: input.kind, [input.kind]: media }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    return this.sentOrThrow(res);
  }

  /** Descarga de una dirección ya confirmada de confianza, con el token; no sigue redirecciones y corta si pesa más que `maxBytes`. */
  private async fetchTrustedMedia(credentials: WhatsAppCredentials, url: URL, maxBytes: number): Promise<DownloadedMedia> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { method: 'GET', headers: { authorization: `Bearer ${credentials.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos descargar el archivo de Meta');
    }
    if (!res.ok) {
      if (res.status === 404 || res.status === 410) throw new WhatsAppProviderError('media_unavailable', 'El archivo ya no está disponible en Meta');
      throw this.failure(res.status, null);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new WhatsAppProviderError('media_rejected', 'El archivo pesa más de lo permitido');
    const bytes = await readLimited(res, maxBytes);
    return { bytes, mimeType: res.headers.get('content-type') ?? null };
  }

  /**
   * Descarga un archivo del cliente: primero pregunta a Meta por su dirección (`GET /{id}`) y luego lo lee de ahí con el token. La dirección debe ser https de un dominio de
   * Meta (si no, el token no se envía); no se sigue ninguna redirección; y se corta si pesa más que `maxBytes`.
   */
  async downloadMedia(credentials: WhatsAppCredentials, mediaId: string, maxBytes: number): Promise<DownloadedMedia> {
    if (!ID_RE.test(mediaId)) throw new WhatsAppProviderError('media_unavailable', 'El identificador del archivo no es válido');
    let info: Response;
    try {
      info = await this.fetchFn(`${this.base}/${this.version}/${mediaId}`, { method: 'GET', headers: { authorization: `Bearer ${credentials.accessToken}`, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new WhatsAppProviderError('unavailable', 'No pudimos conectar con Meta');
    }
    const meta = (await info.json().catch(() => null)) as { url?: unknown; mime_type?: unknown; file_size?: unknown; error?: { code?: unknown } } | null;
    if (!info.ok) {
      const code = typeof meta?.error?.code === 'number' ? meta.error.code : null;
      if (info.status === 404 || info.status === 410 || code === 100) throw new WhatsAppProviderError('media_unavailable', 'El archivo ya no está disponible en Meta');
      throw this.failure(info.status, code);
    }
    let url: URL;
    try {
      url = new URL(typeof meta?.url === 'string' ? meta.url : '');
    } catch {
      throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
    }
    if (!this.trustMediaUrl(url)) throw new WhatsAppProviderError('unavailable', 'Meta indicó una dirección de descarga que no es de confianza');
    if (typeof meta?.file_size === 'number' && meta.file_size > maxBytes) throw new WhatsAppProviderError('media_rejected', 'El archivo pesa más de lo permitido');
    const got = await this.fetchTrustedMedia(credentials, url, maxBytes);
    return { bytes: got.bytes, mimeType: typeof meta?.mime_type === 'string' ? meta.mime_type : got.mimeType };
  }

  /**
   * Descarga el archivo de ejemplo del encabezado de una plantilla (enmienda ADR-86, Tres mejoras · Parte 3): la dirección ya viene dada (`header.mediaExampleUrl`), así que no hay
   * búsqueda previa como en `downloadMedia`; mismas reglas de confianza y tope.
   */
  async downloadTemplateHeaderExample(credentials: WhatsAppCredentials, url: string, maxBytes: number): Promise<DownloadedMedia> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new WhatsAppProviderError('media_unavailable', 'Meta no dio una dirección válida para el archivo de ejemplo');
    }
    if (!this.trustMediaUrl(u)) throw new WhatsAppProviderError('unavailable', 'Meta indicó una dirección de descarga que no es de confianza');
    return this.fetchTrustedMedia(credentials, u, maxBytes);
  }

  /** Un error HTTP de Meta traducido a un código nuestro (mensajes seguros: nunca el texto enviado, el teléfono ni el token). */
  private failure(status: number, code: number | null): WhatsAppProviderError {
    if (status === 401 || code === 190) return new WhatsAppProviderError('invalid_token', 'Meta rechazó el token');
    if (code === 131047) return new WhatsAppProviderError('window_closed', 'Pasaron más de 24 horas desde el último mensaje del cliente: Meta solo admite una plantilla aprobada');
    if (code !== null && RECIPIENT_CODES.has(code)) return new WhatsAppProviderError('recipient_invalid', `Meta no pudo entregar el mensaje a ese número (código ${code})`);
    if (code !== null && MEDIA_CODES.has(code)) return new WhatsAppProviderError('media_rejected', `Meta no aceptó el archivo (código ${code})`);
    if (code !== null && TEMPLATE_GONE_CODES.has(code)) return new WhatsAppProviderError('template_unavailable', `La plantilla ya no está disponible en Meta (código ${code})`);
    if (code !== null && TEMPLATE_PARAM_CODES.has(code)) return new WhatsAppProviderError('template_params', `Meta no aceptó los datos de la plantilla (código ${code})`);
    if (status === 429 || (code !== null && RATE_CODES.has(code))) return new WhatsAppProviderError('rate_limited', 'Meta limitó los envíos de este número por ahora');
    if (status === 404 || code === 100) return new WhatsAppProviderError('number_not_found', 'Meta no encontró el número de la conexión con este token');
    if (status >= 500) return new WhatsAppProviderError('unavailable', 'Meta no pudo atender el envío');
    return new WhatsAppProviderError('rejected', code === null ? 'Meta rechazó la solicitud' : `Meta rechazó la solicitud (código ${code})`);
  }

  /** La respuesta de un envío (texto o plantilla): el identificador del mensaje, o el error traducido a un código nuestro. */
  private async sentOrThrow(res: Response): Promise<SentMessage> {
    const body = (await res.json().catch(() => null)) as { messages?: Array<{ id?: unknown }>; error?: { code?: unknown } } | null;
    if (res.ok) {
      const id = body?.messages?.[0]?.id;
      if (typeof id !== 'string' || id === '') throw new WhatsAppProviderError('unavailable', 'Meta respondió con un formato inesperado');
      return { externalId: id };
    }
    // Los mensajes de error NUNCA llevan el texto enviado ni el teléfono: solo nuestra explicación y, si acaso, el código numérico de Meta
    throw this.failure(res.status, typeof body?.error?.code === 'number' ? body.error.code : null);
  }
}
