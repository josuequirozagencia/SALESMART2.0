import { createHash } from 'node:crypto';
import { FAKE_TEMPLATES, fakeCreated, fakeRefusal, type CreatedTemplate, type NewTemplate, type NormalizedTemplate } from '../channels';
import { allowedMediaUrl, type DownloadedFile } from './media-download';
import { SOCIAL_CONVERSATION_SHAPE, SocialError, type SocialAccountInfo, type SocialErrorCode, type SocialMessagingProvider, type SocialPlatform, type SocialSendInput, type SocialSent, type WhatsappOnboarding, type SocialStartInput, type SocialStarted } from './social.ports';

const FAKE_ORIGIN = 'https://fake.zernio.test';
const hex = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 24);

interface FakeAccount extends SocialAccountInfo {
  readonly platform: SocialPlatform;
}

/**
 * Proveedor social SIMULADO (desarrollo y pruebas; `fake` se rechaza en producción). Guarda perfiles y cuentas en memoria; `authorize` hace de «la persona autorizó en la pantalla de Meta»
 * y devuelve la dirección a la que volvería su navegador.
 */
export class FakeSocialProvider implements SocialMessagingProvider {
  readonly name = 'fake';
  readonly profiles = new Map<string, { externalId: string; name: string }>();
  accounts: FakeAccount[] = [];
  /** Los archivos que «existen» en el proveedor, por su enlace. */
  readonly files = new Map<string, DownloadedFile>();
  /** Lo que se le pidió, para comprobarlo en las pruebas. */
  readonly calls: Array<{ op: string; apiKey: string; detail: Record<string, string | undefined> }> = [];
  /** Si se pone, la SIGUIENTE llamada falla con ese motivo. */
  failNext: SocialErrorCode | null = null;
  /** Lo «enviado», en orden: una llave repetida no vuelve a enviar y devuelve lo mismo. */
  sent: Array<SocialSendInput & { messageIds: readonly string[] }> = [];
  /** Las conversaciones abiertas con plantilla (ADR-85). */
  started: Array<SocialStartInput & SocialStarted> = [];
  /** Las plantillas que «tiene» cada cuenta de WhatsApp; la primera vez, las de ejemplo. */
  readonly templatesByAccount = new Map<string, NormalizedTemplate[]>();
  /** Si es true, el siguiente envío de archivo con texto dice que el texto no salió. */
  textFailsNext = false;
  private seq = 0;

  reset(): void {
    this.profiles.clear();
    this.accounts = [];
    this.files.clear();
    this.calls.length = 0;
    this.failNext = null;
    this.sent = [];
    this.started = [];
    this.textFailsNext = false;
    this.templatesByAccount.clear();
    this.seq = 0;
  }

  templatesOf(accountId: string): NormalizedTemplate[] {
    let list = this.templatesByAccount.get(accountId);
    if (!list) this.templatesByAccount.set(accountId, (list = [...FAKE_TEMPLATES]));
    return list;
  }

  listTemplates(apiKey: string, accountId: string): Promise<readonly NormalizedTemplate[]> {
    return this.run('listTemplates', apiKey, { accountId }, () => this.templatesOf(accountId).map((t) => ({ ...t })));
  }

  createTemplate(apiKey: string, accountId: string, template: NewTemplate): Promise<CreatedTemplate> {
    return this.run('createTemplate', apiKey, { accountId }, () => {
      const list = this.templatesOf(accountId);
      const refused = fakeRefusal(list, template);
      if (refused) throw new SocialError('rejected', undefined, undefined, refused);
      this.seq += 1;
      const externalId = `tpl-zernio-${this.seq}`;
      list.push(fakeCreated(externalId, template));
      return { externalId, status: 'pending', category: template.category };
    });
  }

  private run<T>(op: string, apiKey: string, detail: Record<string, string | undefined>, fn: () => T): Promise<T> {
    return Promise.resolve().then(() => {
      this.calls.push({ op, apiKey, detail });
      if (this.failNext) {
        const code = this.failNext;
        this.failNext = null;
        throw new SocialError(code, code === 'rate_limited' ? 30 : undefined);
      }
      return fn();
    });
  }

  createProfile(apiKey: string, input: { externalId: string; name: string }): Promise<{ profileId: string }> {
    return this.run('createProfile', apiKey, { externalId: input.externalId, name: input.name }, () => {
      const profileId = hex(`profile:${input.externalId}`);
      this.profiles.set(profileId, { externalId: input.externalId, name: input.name });
      return { profileId };
    });
  }

  connectUrl(apiKey: string, input: { platform: SocialPlatform; profileId: string; redirectUrl: string; whatsappOnboarding?: WhatsappOnboarding | undefined; reconnectAccountId?: string | undefined }): Promise<{ url: string }> {
    return this.run('connectUrl', apiKey, { platform: input.platform, profileId: input.profileId, whatsappOnboarding: input.whatsappOnboarding, reconnectAccountId: input.reconnectAccountId }, () => {
      if (!this.profiles.has(input.profileId)) throw new SocialError('not_found');
      const q = new URLSearchParams({ profileId: input.profileId, redirect_url: input.redirectUrl, ...(input.reconnectAccountId ? { reconnectAccountId: input.reconnectAccountId } : {}) });
      return { url: `${FAKE_ORIGIN}/connect/${input.platform}?${q.toString()}` };
    });
  }

  listAccounts(apiKey: string, profileId: string): Promise<readonly SocialAccountInfo[]> {
    return this.run('listAccounts', apiKey, { profileId }, () => this.accounts.filter((a) => a.profileId === profileId));
  }

  disconnectAccount(apiKey: string, accountId: string): Promise<void> {
    return this.run('disconnectAccount', apiKey, { accountId }, () => {
      this.accounts = this.accounts.filter((a) => a.accountId !== accountId);
    });
  }

  downloadMedia(apiKey: string, url: string, maxBytes: number): Promise<DownloadedFile> {
    // El enlace no se anota: es el de un archivo de un cliente
    return this.run('downloadMedia', apiKey, {}, () => {
      if (!allowedMediaUrl(url)) throw new SocialError('media_blocked');
      const file = this.files.get(url);
      if (!file) throw new SocialError('media_unavailable');
      if (file.bytes.length > maxBytes) throw new SocialError('media_too_large');
      return file;
    });
  }

  startConversation(apiKey: string, input: SocialStartInput): Promise<SocialStarted> {
    return this.run('startConversation', apiKey, { accountId: input.accountId }, () => {
      if (!/^\d{6,15}$/.test(input.participantId)) throw new SocialError('rejected');
      const t = this.templatesOf(input.accountId).find((x) => x.name === input.template.name && x.language === input.template.language);
      if (!t || t.status !== 'approved') throw new SocialError('rejected');
      this.seq += 1;
      // Como el proveedor: la conversación es la misma para el mismo número en la misma cuenta
      const started = { conversationId: hex(`conversation:${input.accountId}:${input.participantId}`), messageId: `mid.fake.${hex(`${input.idempotencyKey}:${this.seq}`)}` };
      this.started.push({ ...input, ...started });
      return started;
    });
  }

  sendMessage(apiKey: string, input: SocialSendInput): Promise<SocialSent> {
    // Del envío no se anota ni el texto ni el enlace en `calls`
    return this.run('sendMessage', apiKey, { accountId: input.accountId }, () => {
      if (!SOCIAL_CONVERSATION_SHAPE.test(input.conversationId) || (input.text === null && !input.attachment && !input.template)) throw new SocialError('rejected');
      if (input.template) {
        const t = this.templatesOf(input.accountId).find((x) => x.name === input.template!.name && x.language === input.template!.language);
        if (!t || t.status !== 'approved') throw new SocialError('rejected');
      }
      const before = this.sent.find((m) => m.idempotencyKey === input.idempotencyKey);
      if (before) return { messageIds: before.messageIds as [string, ...string[]], textFailed: false };
      this.seq += 1;
      const first = `mid.fake.${hex(`${input.idempotencyKey}:${this.seq}`)}`;
      // Como en Messenger e Instagram: archivo y texto salen como dos mensajes
      const twice = input.attachment !== null && input.text !== null;
      const textFailed = twice && this.textFailsNext;
      if (textFailed) this.textFailsNext = false;
      const messageIds: [string, ...string[]] = twice && !textFailed ? [first, `${first}.t`] : [first];
      this.sent.push({ ...input, messageIds });
      return { messageIds, textFailed };
    });
  }

  /** La persona autoriza: aparece la cuenta en el perfil (o se renueva la que se reconecta) y se arma el regreso del navegador. */
  authorize(authUrl: string, who: { username?: string; displayName?: string; platformUserId?: string; accountId?: string } = {}): { accountId: string; redirect: URL } {
    const url = new URL(authUrl);
    const platform = url.pathname.split('/').pop() as SocialPlatform;
    const profileId = url.searchParams.get('profileId')!;
    const reconnect = url.searchParams.get('reconnectAccountId');
    this.seq += 1;
    const accountId = who.accountId ?? reconnect ?? hex(`account:${profileId}:${platform}:${this.seq}`);
    const username = who.username ?? `cuenta-${this.seq}`;
    const account: FakeAccount = { accountId, profileId, platform, platformUserId: who.platformUserId ?? `pu-${accountId}`, username, displayName: who.displayName ?? username, active: true, needsReconnect: false };
    this.accounts = [...this.accounts.filter((a) => a.accountId !== accountId), account];
    const redirect = new URL(url.searchParams.get('redirect_url')!);
    redirect.searchParams.set('connected', platform);
    redirect.searchParams.set('profileId', profileId);
    redirect.searchParams.set('accountId', accountId);
    redirect.searchParams.set('username', username);
    return { accountId, redirect };
  }

  /** La persona cancela en la pantalla de Meta. */
  deny(authUrl: string, error = 'oauth_denied'): URL {
    const url = new URL(authUrl);
    const redirect = new URL(url.searchParams.get('redirect_url')!);
    redirect.searchParams.set('error', error);
    redirect.searchParams.set('platform', url.pathname.split('/').pop()!);
    return redirect;
  }
}
