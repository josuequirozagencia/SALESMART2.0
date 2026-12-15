import { createComponents, createdTemplate, keysInTemplate, normalizeMetaTemplate, providerReason, sendComponents, type CreatedTemplate, type NewTemplate, type NormalizedTemplate } from '../channels';
import { downloadSocialMedia, type DownloadedFile } from './media-download';
import { SOCIAL_CONVERSATION_SHAPE, SOCIAL_ID_SHAPE, SocialError, type SocialAccountInfo, type SocialMessagingProvider, type SocialPlatform, type SocialSendInput, type SocialSent, type WhatsappOnboarding, type SocialStartInput, type SocialStarted } from './social.ports';

const BASE_URL = 'https://zernio.com/api/v1';
/** API v2 de Zernio (la v1 no tiene campo de archivo en el encabezado): solo se usa para una plantilla CON archivo en el encabezado. Misma clave que la v1. */
const V2_BASE_URL = 'https://api.zernio.com/v2';
const TIMEOUT_MS = 15_000;
/** Enviar puede tardar más: el proveedor baja el archivo y Meta lo procesa. Debe quedar por debajo de la reserva del despachador. */
const SEND_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_ID = 400;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const id = (v: unknown): string | null => (typeof v === 'string' && SOCIAL_ID_SHAPE.test(v) ? v : null);

/**
 * Adaptador de Zernio (ADR-82). Escrito sobre su documentación pública (leída el 2026-12-03) y probado solo contra un servidor simulado: SIN VALIDAR contra la cuenta real. La clave viaja
 * únicamente en la cabecera `Authorization`; no sigue redirecciones, y de un error solo se queda el código (nunca el texto del proveedor).
 */
export class ZernioProvider implements SocialMessagingProvider {
  readonly name = 'zernio';
  private readonly baseUrl: string;
  private readonly v2BaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: { baseUrl?: string; v2BaseUrl?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.baseUrl = opts.baseUrl ?? BASE_URL;
    this.v2BaseUrl = opts.v2BaseUrl ?? V2_BASE_URL;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  }

  async createProfile(apiKey: string, input: { externalId: string; name: string }): Promise<{ profileId: string }> {
    const res = await this.send(apiKey, 'POST', '/profiles', { body: { name: input.name, externalId: input.externalId }, headers: { 'Idempotency-Key': input.externalId } });
    if (res.status === 409) {
      // El nombre y el externalId salen de NUESTRO identificador: si ya existen es que un intento anterior sí lo creó
      const existing = id(obj(obj(res.body)['details'])['existingProfileId']);
      if (existing) return { profileId: existing };
    }
    this.expectOk(res);
    const profileId = id(obj(obj(res.body)['profile'])['_id']);
    if (!profileId) throw new SocialError('unavailable');
    return { profileId };
  }

  async connectUrl(apiKey: string, input: { platform: SocialPlatform; profileId: string; redirectUrl: string; whatsappOnboarding?: WhatsappOnboarding | undefined; reconnectAccountId?: string | undefined }): Promise<{ url: string }> {
    const query = new URLSearchParams({ profileId: input.profileId, redirect_url: input.redirectUrl });
    // Solo mensajería: no se piden permisos de publicar, comentarios ni anuncios. WhatsApp no admite recortar permisos
    if (input.platform === 'whatsapp') query.set('onboarding', input.whatsappOnboarding === 'api' ? 'api' : 'business_app');
    else query.set('scopes', 'messaging');
    if (input.reconnectAccountId) query.set('reconnectAccountId', input.reconnectAccountId);
    const res = await this.send(apiKey, 'GET', `/connect/${input.platform}?${query.toString()}`);
    this.expectOk(res);
    const url = str(obj(res.body)['authUrl'], 4000);
    if (!url || !isHttps(url)) throw new SocialError('unavailable');
    return { url };
  }

  async listAccounts(apiKey: string, profileId: string): Promise<readonly SocialAccountInfo[]> {
    const res = await this.send(apiKey, 'GET', `/accounts?${new URLSearchParams({ profileId }).toString()}`);
    this.expectOk(res);
    const list = obj(res.body)['accounts'];
    if (!Array.isArray(list)) throw new SocialError('unavailable'); // una forma inesperada no debe leerse como «no hay cuentas» (desconectaría todo)
    const out: SocialAccountInfo[] = [];
    for (const item of list) {
      const a = obj(item);
      const accountId = id(a['_id']) ?? id(a['accountId']);
      const owner = id(a['profileId']) ?? id(obj(a['profileId'])['_id']);
      const platform = str(a['platform'], 40);
      if (!accountId || !platform || owner !== profileId) continue; // una cuenta de otro perfil jamás se acepta
      out.push({
        accountId,
        profileId: owner,
        platform,
        platformUserId: str(a['platformUserId'], 128),
        username: str(a['username']),
        displayName: str(a['displayName']),
        active: a['isActive'] !== false && a['enabled'] !== false,
        needsReconnect: a['needsReconnection'] === true,
      });
    }
    return out;
  }

  async disconnectAccount(apiKey: string, accountId: string): Promise<void> {
    if (!SOCIAL_ID_SHAPE.test(accountId)) throw new SocialError('rejected');
    const res = await this.send(apiKey, 'DELETE', `/accounts/${accountId}`);
    if (res.status === 404) return; // ya no existe o ya estaba desconectada
    this.expectOk(res);
  }

  downloadMedia(apiKey: string, url: string, maxBytes: number): Promise<DownloadedFile> {
    return downloadSocialMedia(apiKey, url, maxBytes, this.fetchImpl);
  }

  async sendMessage(apiKey: string, input: SocialSendInput): Promise<SocialSent> {
    if (!SOCIAL_ID_SHAPE.test(input.accountId) || !SOCIAL_CONVERSATION_SHAPE.test(input.conversationId)) throw new SocialError('rejected');
    if (input.template && (input.text !== null || input.attachment)) throw new SocialError('rejected'); // una plantilla va sola
    if (input.template?.headerMedia) return this.sendTemplateWithHeaderMedia(apiKey, input.accountId, input.conversationId, input.template, input.template.headerMedia, input.idempotencyKey);
    const template = input.template ? { elements: [{ name: input.template.name, language: input.template.language, ...(input.template.components.length > 0 ? { components: sendComponents(input.template.components) } : {}) }] } : null;
    const body = {
      accountId: input.accountId,
      ...(template ? { template } : {}),
      ...(input.text !== null ? { message: input.text } : {}),
      ...(input.attachment ? { attachmentUrl: input.attachment.url, attachmentType: input.attachment.type, ...(input.attachment.name ? { attachmentName: input.attachment.name } : {}), ...(input.attachment.voiceNote ? { voiceNote: true } : {}) } : {}),
      ...(input.replyToId ? { replyTo: input.replyToId } : {}),
      ...(input.humanAgent ? { messagingType: 'MESSAGE_TAG', messageTag: 'HUMAN_AGENT' } : {}),
    };
    const res = await this.send(apiKey, 'POST', `/inbox/conversations/${encodeURIComponent(input.conversationId)}/messages`, { body, headers: { 'Idempotency-Key': input.idempotencyKey }, timeoutMs: SEND_TIMEOUT_MS });
    this.expectSent(res);
    const data = obj(obj(res.body)['data']);
    const ids = [data['messageId'], ...(Array.isArray(data['messageIds']) ? (data['messageIds'] as unknown[]) : [])].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_MESSAGE_ID);
    const [first, ...rest] = [...new Set(ids)];
    // Sin identificador no se puede reconocer el eco: se reintenta con la misma llave, que devuelve la misma respuesta sin enviar otra vez
    if (!first) throw new SocialError('unavailable');
    return { messageIds: [first, ...rest], textFailed: Boolean(data['partialFailure']) };
  }

  /**
   * Plantilla CON archivo en el encabezado: la v1 de Zernio no tiene ese campo, así que este caso —y SOLO este— usa `POST {v2Base}/messages` (API v2; misma clave). El archivo va por un
   * enlace firmado que Zernio descarga él mismo (sin subida previa), igual que un adjunto suelto de la v1. Forma reconstruida de la documentación (confirmada que existe un único objeto
   * `template` con `{name, language, components}`, también al abrir conversación; SIN VALIDAR contra la cuenta real): `{accountId, conversationId, template}`, con el encabezado como un
   * componente más, igual que en la API de Meta (`{type:'header', parameters:[{type:kind, [kind]:{link, filename?}}]}`).
   */
  private async sendTemplateWithHeaderMedia(
    apiKey: string,
    accountId: string,
    conversationId: string,
    template: { readonly name: string; readonly language: string; readonly components: readonly import('../channels').TemplateSendComponent[] },
    headerMedia: { readonly kind: 'image' | 'video' | 'document'; readonly url: string; readonly filename: string | null },
    idempotencyKey: string,
  ): Promise<SocialSent> {
    const components = sendComponents(template.components);
    const media = { link: headerMedia.url, ...(headerMedia.kind === 'document' && headerMedia.filename ? { filename: headerMedia.filename.slice(0, 200) } : {}) };
    components.unshift({ type: 'header', parameters: [{ type: headerMedia.kind, [headerMedia.kind]: media }] });
    const body = { accountId, conversationId, template: { name: template.name, language: template.language, components } };
    const res = await this.send(apiKey, 'POST', '/messages', { body, headers: { 'Idempotency-Key': idempotencyKey }, timeoutMs: SEND_TIMEOUT_MS, base: this.v2BaseUrl });
    this.expectSentV2(res);
    const data = obj(obj(res.body)['data']);
    const rawId = data['messageId'] ?? obj(res.body)['messageId'];
    const first = typeof rawId === 'string' && rawId.length > 0 && rawId.length <= MAX_MESSAGE_ID ? rawId : null;
    // Sin identificador no se puede reconocer el eco: se reintenta con la misma llave, que devuelve la misma respuesta sin enviar otra vez
    if (!first) throw new SocialError('unavailable');
    return { messageIds: [first], textFailed: false };
  }

  /**
   * `POST /inbox/conversations` (ADR-85). Las variables van en UNA lista plana en el orden de la plantilla: encabezado, cuerpo y botones de enlace (el mismo orden en que `prepare` arma los
   * componentes). Una respuesta sin identificador de conversación no sirve para seguir hablando: se trata como resultado dudoso.
   */
  async startConversation(apiKey: string, input: SocialStartInput): Promise<SocialStarted> {
    if (!SOCIAL_ID_SHAPE.test(input.accountId) || !/^\d{6,15}$/.test(input.participantId)) throw new SocialError('rejected');
    const params = input.template.components.flatMap((c) => c.parameters.map((p) => p.text));
    const body = {
      accountId: input.accountId,
      participantId: input.participantId,
      templateName: input.template.name,
      templateLanguage: input.template.language,
      ...(params.length > 0 ? { templateParams: params } : {}),
    };
    const res = await this.send(apiKey, 'POST', '/inbox/conversations', { body, headers: { 'Idempotency-Key': input.idempotencyKey }, timeoutMs: SEND_TIMEOUT_MS });
    this.expectSent(res);
    const data = obj(obj(res.body)['data']);
    const conversationId = data['conversationId'];
    if (typeof conversationId !== 'string' || !SOCIAL_CONVERSATION_SHAPE.test(conversationId)) throw new SocialError('unavailable');
    const messageId = data['messageId'];
    return { conversationId, messageId: typeof messageId === 'string' && messageId.length > 0 && messageId.length <= MAX_MESSAGE_ID ? messageId : null };
  }

  async listTemplates(apiKey: string, accountId: string): Promise<readonly NormalizedTemplate[]> {
    if (!SOCIAL_ID_SHAPE.test(accountId)) throw new SocialError('rejected');
    const res = await this.send(apiKey, 'GET', `/whatsapp/templates?${new URLSearchParams({ accountId }).toString()}`);
    this.expectOk(res);
    const list = obj(res.body)['templates'];
    if (!Array.isArray(list)) throw new SocialError('unavailable'); // una forma inesperada no debe leerse como «no hay plantillas» (las borraría)
    return list.map((raw) => normalizeMetaTemplate(withFormat(raw))).filter((t): t is NormalizedTemplate => t !== null);
  }

  async createTemplate(apiKey: string, accountId: string, template: NewTemplate): Promise<CreatedTemplate> {
    if (!SOCIAL_ID_SHAPE.test(accountId)) throw new SocialError('rejected');
    const body = { accountId, name: template.name, language: template.language, category: template.category.toUpperCase(), components: createComponents(template, 'lower') };
    const res = await this.send(apiKey, 'POST', '/whatsapp/templates', { body, timeoutMs: SEND_TIMEOUT_MS });
    if (res.status < 200 || res.status >= 300) {
      // Meta puede llegar como 4xx reenviado o como 502 con su explicación; sin ella, un 5xx es una caída
      const platformError = obj(res.body)['platformError'];
      const reason = providerReason(platformError) ?? (res.status === 400 ? providerReason({ message: obj(res.body)['error'] }) : null);
      if (reason && ![401, 402, 429].includes(res.status)) throw new SocialError('rejected', undefined, undefined, reason);
      this.expectOk(res);
    }
    const created = createdTemplate(obj(res.body)['template'], template.category);
    if (!created) throw new SocialError('unavailable');
    return created;
  }

  private expectSent(res: { status: number; body: unknown; retryAfter: number | undefined }): void {
    if (res.status >= 200 && res.status < 300) return;
    const raw = obj(res.body)['code'];
    const code = typeof raw === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(raw) ? raw : undefined;
    if (res.status === 409) throw new SocialError(code === 'not_thread_owner' ? 'thread_not_owned' : 'in_progress', undefined, code);
    if (res.status === 422 && code === 'attachment_fetch_failed') throw new SocialError('attachment_fetch', undefined, code);
    try {
      this.expectOk(res);
    } catch (e) {
      throw e instanceof SocialError ? new SocialError(e.code, e.retryAfterSeconds, code) : e;
    }
  }

  /** La API v2 lleva el error anidado en `{error:{code,type,message,retryable}}` (en vez del `code` plano de la v1): solo se usa para la plantilla con archivo en el encabezado. */
  private expectSentV2(res: { status: number; body: unknown; retryAfter: number | undefined }): void {
    if (res.status >= 200 && res.status < 300) return;
    const err = obj(obj(res.body)['error']);
    const raw = err['code'];
    const code = typeof raw === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(raw) ? raw : undefined;
    if (res.status === 409) throw new SocialError('in_progress', undefined, code);
    const s = res.status;
    if (s === 401) throw new SocialError('unauthorized', undefined, code);
    if (s === 402 || code === 'payment_required') throw new SocialError('payment_required', undefined, code);
    if (s === 429) throw new SocialError('rate_limited', res.retryAfter, code);
    if (s === 404) throw new SocialError('not_found', undefined, code);
    if (s >= 500) throw new SocialError('unavailable', undefined, code);
    throw new SocialError('rejected', undefined, code);
  }

  private async send(apiKey: string, method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; timeoutMs?: number; base?: string } = {}): Promise<{ status: number; body: unknown; retryAfter: number | undefined }> {
    let r: Response;
    try {
      r = await this.fetchImpl(`${opts.base ?? this.baseUrl}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
        headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch {
      throw new SocialError('unavailable');
    }
    const body: unknown = await r.json().catch(() => null);
    const header = Number(r.headers.get('retry-after'));
    const detail = Number(obj(obj(body)['details'])['retryAfterSeconds']);
    const retryAfter = header > 0 ? Math.ceil(header) : detail > 0 ? Math.ceil(detail) : undefined;
    return { status: r.status, body, retryAfter };
  }

  private expectOk(res: { status: number; body: unknown; retryAfter: number | undefined }): void {
    const s = res.status;
    if (s >= 200 && s < 300) return;
    const code = obj(res.body)['code'];
    if (s === 401) throw new SocialError('unauthorized');
    if (s === 402 || code === 'PAYMENT_REQUIRED' || code === 'platform_account_limit') throw new SocialError('payment_required');
    if (s === 429) throw new SocialError('rate_limited', res.retryAfter);
    if (s === 404) throw new SocialError('not_found');
    if (s >= 500) throw new SocialError('unavailable');
    throw new SocialError('rejected');
  }
}

/** Zernio no informa `parameter_format` al listar: si alguna variable lleva nombre en vez de número, la plantilla es de variables con nombre. */
function withFormat(raw: unknown): unknown {
  const t = obj(raw);
  if (typeof t['parameter_format'] === 'string' || !Array.isArray(t['components'])) return raw;
  const named = (t['components'] as unknown[]).some((c) => keysInTemplate(obj(c)['text']).some((k) => !/^[0-9]+$/.test(k)));
  return named ? { ...t, parameter_format: 'NAMED' } : raw;
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}
