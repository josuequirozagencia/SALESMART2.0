import { timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_LOGGER } from '../../tokens';
import { ChannelRoutesService, MetaAppRoutesService, type ChannelRoute } from '../organizations';
import { PlatformCredentialsReader } from '../platform';
import { MetaAppService, type OwnAppSecrets } from './meta-app.service';
import { WebhookEventsService } from './webhook-events.service';
import { WHATSAPP_PROVIDER, type WhatsAppProvider } from './whatsapp.port';

/** Servicio de la plataforma donde el Súper Admin guarda la aplicación de Meta (catálogo de proveedores). */
export const WHATSAPP_SERVICE = 'whatsapp_official';
const WHATSAPP_META = 'meta_cloud';

export interface ReceiveResult {
  /** Avisos nuevos guardados para procesar. */
  stored: number;
  /** Avisos que ya teníamos (Meta reintentó la misma entrega). */
  duplicates: number;
  /** Avisos de un número que no está conectado en ninguna empresa (se ignoran sin revelar nada). */
  unknownNumbers: number;
  /** Mensajes o estados que no se pudieron leer o que no usamos. */
  ignored: number;
}

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const rejected = (): ForbiddenError => new ForbiddenError('WEBHOOK_REJECTED', 'No se pudo verificar el origen del aviso');

/**
 * Entrada de los avisos de WhatsApp oficial (M5.2, ADR-50 #2; ADR-80). Dos puertas, el mismo motor:
 *  - la **de la plataforma** (una para todas): la firma se comprueba con el secreto de la app de la plataforma («Proveedores › WhatsApp oficial») y la empresa sale del `phone_number_id` de cada aviso;
 *  - la **propia de cada empresa** (`…/webhook/<id>`): la empresa sale de la dirección, la firma y el token son los de SU app, y solo se aceptan avisos de números conectados en ESA empresa.
 * Un número desconocido (o de otra empresa) se cuenta y se ignora: 200 sin efecto.
 */
@Injectable()
export class MetaWebhookService {
  constructor(
    @Inject(PlatformCredentialsReader) private readonly credentials: PlatformCredentialsReader,
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(ChannelRoutesService) private readonly routes: ChannelRoutesService,
    @Inject(WebhookEventsService) private readonly events: WebhookEventsService,
    @Inject(MetaAppRoutesService) private readonly ownRoutes: MetaAppRoutesService,
    @Inject(MetaAppService) private readonly ownApps: MetaAppService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /** Verificación inicial de Meta (GET): devuelve el desafío SOLO si el modo es `subscribe` y el token coincide. */
  async challenge(mode: string | undefined, token: string | undefined, challenge: string | undefined): Promise<string> {
    const app = await this.platformApp();
    return this.answer(app.verifyToken, mode, token, challenge);
  }

  /** Aviso entrante (POST). `rawBody` es el cuerpo EXACTO recibido: la firma se calcula sobre esos bytes. */
  async receive(rawBody: Buffer, signature: string | undefined): Promise<ReceiveResult> {
    const app = await this.platformApp();
    if (!this.provider.verifyWebhook(rawBody, signature, app.appSecret)) throw rejected();
    return this.ingest(rawBody, null);
  }

  /** Verificación inicial en la dirección propia de una empresa, con SU token. */
  async ownChallenge(routeId: string, requestId: string | undefined, mode: string | undefined, token: string | undefined, challenge: string | undefined): Promise<string> {
    return this.inOwnApp(routeId, requestId, async (app) => {
      const reply = this.answer(app.verifyToken, mode, token, challenge);
      await this.ownApps.markVerified(app);
      await this.ownRoutes.touch(routeId);
      return reply;
    });
  }

  /** Aviso entrante en la dirección propia de una empresa: firma con SU secreto antes de mirar el contenido, y solo SUS números. */
  async ownReceive(routeId: string, requestId: string | undefined, rawBody: Buffer, signature: string | undefined): Promise<ReceiveResult> {
    // La firma se comprueba dentro del contexto de la empresa; guardar cada aviso abre el suyo (los contextos no se anidan)
    const organizationId = await this.inOwnApp(routeId, requestId, async (app, org) => {
      if (!this.provider.verifyWebhook(rawBody, signature, app.appSecret)) throw rejected();
      await this.ownRoutes.touch(routeId);
      return org;
    });
    return this.ingest(rawBody, { organizationId, requestId });
  }

  /** Lee el cuerpo ya autenticado y guarda cada aviso en la empresa de su número. Con `only`, los números que no son de esa empresa no existen. */
  private async ingest(rawBody: Buffer, only: { organizationId: string; requestId: string | undefined } | null): Promise<ReceiveResult> {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ValidationError([{ path: 'body', code: 'invalid_json', message: 'El cuerpo no es JSON válido' }]);
    }
    const parsed = this.provider.parseWebhook(body);
    const result: ReceiveResult = { stored: 0, duplicates: 0, unknownNumbers: 0, ignored: parsed.ignored };
    for (const { event, raw } of parsed.events) {
      const route: ChannelRoute | null = await this.routes.resolve(event.phoneNumberId);
      if (!route || (only && route.organizationId !== only.organizationId)) {
        result.unknownNumbers += 1;
        continue;
      }
      const isNew = await TenantContext.run({ organizationId: route.organizationId, ...(only?.requestId ? { requestId: only.requestId } : {}) }, () => this.events.store(route.channelAccountId, event.phoneNumberId, raw));
      if (isNew) result.stored += 1;
      else result.duplicates += 1;
    }
    // Solo cuentas: ni teléfonos ni texto de los mensajes llegan al registro
    const counts = { stored: result.stored, duplicates: result.duplicates, unknown_numbers: result.unknownNumbers, ignored: result.ignored };
    if (only) TenantContext.run({ organizationId: only.organizationId, ...(only.requestId ? { requestId: only.requestId } : {}) }, () => this.log.info({ ...counts, own_app: true }, 'webhook de WhatsApp recibido'));
    else this.log.info(counts, 'webhook de WhatsApp recibido');
    return result;
  }

  private answer(expected: string, mode: string | undefined, token: string | undefined, challenge: string | undefined): string {
    if (mode !== 'subscribe' || !token || !challenge || !safeEqual(token, expected)) throw rejected();
    return challenge;
  }

  /** Corre `fn` en el contexto de la empresa dueña de la dirección, con los secretos de su app. Sin app vigente, el mismo 404 que una dirección inventada. */
  private async inOwnApp<T>(routeId: string, requestId: string | undefined, fn: (app: OwnAppSecrets, organizationId: string) => Promise<T>): Promise<T> {
    const organizationId = await this.ownRoutes.resolve(routeId);
    if (!organizationId) throw new NotFoundError();
    return TenantContext.run({ organizationId, ...(requestId ? { requestId } : {}) }, async () => {
      const app = await this.ownApps.webhookSecrets();
      if (!app) throw new NotFoundError();
      if (app === 'unreadable') {
        this.log.error('no se pueden leer las credenciales de la app de Meta de la empresa: sus avisos se rechazan hasta volver a pegar el App Secret');
        throw new ServiceUnavailableError('WEBHOOK_NOT_CONFIGURED', 'El webhook de WhatsApp de esta empresa no está disponible');
      }
      try {
        return await fn(app, organizationId);
      } catch (e) {
        // Para soporte: queda constancia de qué empresa recibió un aviso con el token o la firma equivocados (el límite de fallos acota cuántas líneas son)
        if (e instanceof ForbiddenError) this.log.warn('aviso rechazado en la dirección propia de la empresa: el token o la firma no coinciden con su app');
        throw e;
      }
    });
  }

  /** Secreto de la aplicación y token de verificación del proveedor EN USO; 503 si la plataforma no los tiene cargados. */
  private async platformApp(): Promise<{ appSecret: string; verifyToken: string }> {
    const c = await this.credentials.active(WHATSAPP_SERVICE);
    const appSecret = c?.provider === WHATSAPP_META ? c.values['app_secret'] : undefined;
    const verifyToken = c?.provider === WHATSAPP_META ? c.values['verify_token'] : undefined;
    if (!appSecret || !verifyToken) throw new ServiceUnavailableError('WEBHOOK_NOT_CONFIGURED', 'El webhook de WhatsApp aún no está configurado en la plataforma');
    return { appSecret, verifyToken };
  }
}
