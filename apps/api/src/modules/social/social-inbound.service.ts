import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { Database, socialAccounts, socialProfiles } from '../../db';
import { ForbiddenError, ServiceUnavailableError, ValidationError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { errorLabel, parseZernioMessage, readZernioEnvelope, verifyZernioSignature, WebhookEventsJob, WebhookEventsService, ZERNIO_DISCONNECT_EVENT, ZERNIO_MESSAGE_EVENTS, ZERNIO_STATUS_EVENTS, zernioDisconnectionIntentional, type ZernioEnvelope } from '../channels';
import { OrgDirectoryService, SocialRoutesService, type SocialRoute } from '../organizations';
import { PlatformCredentialsReader } from '../platform';
import { ensureSocialChannel, lockSocial } from './social-channels';
import { SOCIAL_SERVICE, SocialConnectionService } from './social-connection.service';

export type SocialInboundOutcome = 'stored' | 'duplicate' | 'disconnected' | 'ignored' | 'unknown_account' | 'mismatch' | 'test';

type Handled = { outcome: SocialInboundOutcome; drain: boolean };

/**
 * Entrada de los avisos de Zernio (ADR-82, 82.2). PÚBLICA y UNA para toda la plataforma: la credencial es la firma del cuerpo exacto con el secreto que el Súper Admin guarda en «Proveedores».
 * La empresa se decide SOLO por la ruta de la cuenta social (`social_routes`), nunca por lo que diga el aviso; el perfil que declara debe ser el de esa cuenta. Aquí solo se guarda: el mensaje lo
 * procesa el motor de avisos de Meta (`webhook_events`), con sus reintentos y su vaciado a los 30 días. De un aviso nada sale a los registros salvo su tipo y el resultado.
 */
@Injectable()
export class SocialInboundService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(SocialRoutesService) private readonly routes: SocialRoutesService,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(SocialConnectionService) private readonly connections: SocialConnectionService,
    @Inject(WebhookEventsService) private readonly events: WebhookEventsService,
    @Inject(WebhookEventsJob) private readonly drainer: WebhookEventsJob,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  async receive(rawBody: Buffer, signature: string | undefined, requestId?: string, now = new Date()): Promise<SocialInboundOutcome> {
    const secret = (await this.platform.active(SOCIAL_SERVICE))?.values['webhook_secret'];
    if (!secret) throw new ServiceUnavailableError('WEBHOOK_NOT_CONFIGURED', 'La entrada de mensajes aún no está configurada en la plataforma');
    if (!verifyZernioSignature(rawBody, signature, secret)) throw new ForbiddenError('WEBHOOK_REJECTED', 'No se pudo verificar el origen del aviso');
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ValidationError([{ path: 'body', code: 'invalid_json', message: 'El cuerpo no es JSON válido' }]);
    }
    const envelope = readZernioEnvelope(body);
    if (!envelope) return this.done('ignored', 'sin_cuenta');
    if (envelope.test) return this.done('test', envelope.event);
    const route = await this.routes.resolve(envelope.accountId);
    if (!route) return this.done('unknown_account', envelope.event);
    const context = { organizationId: route.organizationId, ...(requestId ? { requestId } : {}) };
    const handled = await TenantContext.run(context, () => this.handle(envelope, route, body, now));
    // Procesamiento inmediato, FUERA del contexto (`drain` abre el suyo). Una empresa que no opera guarda y no procesa (ADR-59); si algo falla, la tarea de cada 5 s lo recoge
    if (handled.drain && (await this.directory.isOperating(route.organizationId))) await this.drainNow(route.organizationId, now);
    TenantContext.run(context, () => this.log.info({ event: envelope.event.slice(0, 60), outcome: handled.outcome }, 'aviso de Zernio recibido'));
    return handled.outcome;
  }

  private async handle(envelope: ZernioEnvelope, route: SocialRoute, body: unknown, now: Date): Promise<Handled> {
    const isMessage = ZERNIO_MESSAGE_EVENTS.includes(envelope.event);
    const isStatus = Object.hasOwn(ZERNIO_STATUS_EVENTS, envelope.event);
    const parsed = isMessage || isStatus ? parseZernioMessage(body, now) : null;
    const found = await this.db.withTenant(async (tx) => {
      await lockSocial(tx);
      // La ficha se busca por la cuenta de Zernio dentro de la empresa de la ruta (única por empresa, bajo RLS): no depende del identificador de ficha que guarde la ruta
      const [row] = await tx.select().from(socialAccounts).where(eq(socialAccounts.externalAccountId, envelope.accountId)).limit(1);
      if (!row || row.status === 'disconnected') return 'unknown_account' as const;
      const [profile] = await tx.select().from(socialProfiles).where(eq(socialProfiles.id, row.profileId)).limit(1);
      // El aviso no puede declarar otro perfil que el de la cuenta: ni el de Zernio ni nuestro identificador
      if (!profile || envelope.profileIds.some((p) => p !== profile.zernioProfileId) || envelope.externalIds.some((x) => x !== profile.id)) return 'mismatch' as const;
      if (envelope.event === ZERNIO_DISCONNECT_EVENT) return { row, channelId: null };
      // Una cuenta conectada antes de que existiera la Bandeja social recibe su canal con el primer aviso
      const channelId = isMessage ? await ensureSocialChannel(tx, row) : row.channelAccountId;
      const ignored = parsed ? parsed.ignored : ('unsupported' as const);
      if (channelId && ignored) await this.events.countIgnored(tx, channelId, ignored, now);
      return { row, channelId };
    });
    if (typeof found === 'string') return { outcome: found, drain: false };
    if (envelope.event === ZERNIO_DISCONNECT_EVENT) {
      await this.connections.providerDisconnected(found.row.id, zernioDisconnectionIntentional(body));
      return { outcome: 'disconnected', drain: false };
    }
    if (!parsed || parsed.events.length === 0 || !found.channelId) return { outcome: 'ignored', drain: false };
    // La identidad del aviso es su `id`: un reintento de Zernio no se guarda dos veces (y el mensaje, además, es único por canal)
    const fresh = await this.events.store(found.channelId, envelope.accountId, { __zernio: 1, data: body }, now, `zernio:${envelope.eventId}`);
    return { outcome: fresh ? 'stored' : 'duplicate', drain: fresh };
  }

  private done(outcome: SocialInboundOutcome, event: string): SocialInboundOutcome {
    this.log.info({ event: event.slice(0, 60), outcome }, 'aviso de Zernio recibido');
    return outcome;
  }

  private async drainNow(organizationId: string, now: Date): Promise<void> {
    try {
      await this.drainer.drain(organizationId, now);
    } catch (e) {
      this.log.warn({ organization_id: organizationId, err: errorLabel(e) }, 'no se pudo procesar al instante un aviso de Zernio; lo hará la tarea periódica');
    }
  }
}
