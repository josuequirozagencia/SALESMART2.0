import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { socialAccounts, type TenantTx } from '../../db';
import type { CreatedTemplate, NewTemplate, NormalizedTemplate } from '../channels';
import { PlatformCredentialsReader } from '../platform';
import { SOCIAL_SERVICE } from './social-connection.service';
import { SOCIAL_PROVIDER, SocialError, type SocialMessagingProvider, type SocialSendInput, type SocialSent, type SocialStartInput, type SocialStarted } from './social.ports';

/**
 * Lo que el despachador de la Bandeja necesita para escribir por una cuenta conectada con Zernio (ADR-82, 82.3): por qué cuenta sale (de la empresa, bajo su RLS) y el envío con la clave de la
 * PLATAFORMA, que se lee aquí y no sale de este módulo. No registra textos, enlaces ni identificadores del cliente.
 */
@Injectable()
export class SocialOutboundService {
  constructor(
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(SOCIAL_PROVIDER) private readonly provider: SocialMessagingProvider,
  ) {}

  /** La cuenta social de un canal de la Bandeja, solo si está conectada; null si se desconectó o pide volver a autorizar. */
  async accountOf(tx: TenantTx, channelAccountId: string): Promise<string | null> {
    const [row] = await tx.select({ externalAccountId: socialAccounts.externalAccountId, status: socialAccounts.status }).from(socialAccounts).where(eq(socialAccounts.channelAccountId, channelAccountId)).limit(1);
    return row && row.status === 'connected' ? row.externalAccountId : null;
  }

  /** Envía FUERA de toda transacción. Lanza `SocialError`. */
  async send(input: SocialSendInput): Promise<SocialSent> {
    return this.provider.sendMessage(await this.apiKey(), input);
  }

  /** Abre la conversación con una plantilla (ADR-85), FUERA de toda transacción. Lanza `SocialError`. */
  async start(input: SocialStartInput): Promise<SocialStarted> {
    return this.provider.startConversation(await this.apiKey(), input);
  }

  /** Las plantillas de una cuenta de WhatsApp (82.4a). Fuera de toda transacción. */
  async listTemplates(accountId: string): Promise<readonly NormalizedTemplate[]> {
    return this.provider.listTemplates(await this.apiKey(), accountId);
  }

  /** Crea una plantilla en esa cuenta (82.4a). Fuera de toda transacción. */
  async createTemplate(accountId: string, template: NewTemplate): Promise<CreatedTemplate> {
    return this.provider.createTemplate(await this.apiKey(), accountId, template);
  }

  private async apiKey(): Promise<string> {
    const apiKey = (await this.platform.active(SOCIAL_SERVICE))?.values['api_key'];
    if (!apiKey) throw new SocialError('not_configured');
    return apiKey;
  }
}
