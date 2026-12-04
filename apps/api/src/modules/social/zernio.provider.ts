import { downloadSocialMedia, type DownloadedFile } from './media-download';
import { SOCIAL_ID_SHAPE, SocialError, type SocialAccountInfo, type SocialMessagingProvider, type SocialPlatform, type WhatsappOnboarding } from './social.ports';

const BASE_URL = 'https://zernio.com/api/v1';
const TIMEOUT_MS = 15_000;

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
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: { baseUrl?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.baseUrl = opts.baseUrl ?? BASE_URL;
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

  private async send(apiKey: string, method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: unknown; retryAfter: number | undefined }> {
    let r: Response;
    try {
      r = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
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

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}
