import { Controller, Get, Header, Headers, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ForbiddenError, NotFoundError, TooManyAttemptsError, ValidationError } from '../../errors';
import { Public, WindowLimiter } from '../../http';
import { MetaWebhookService } from './meta-webhook.service';

/** Intentos FALLIDOS (firma o token equivocados) por minuto y por IP antes de responder 429. Los avisos con firma válida no cuentan: Meta puede enviar muchos. */
const FAILURE_LIMIT = 30;
const WINDOW_MS = 60_000;

const one = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

type RawRequest = Request & { requestId?: string };

/**
 * Webhooks de WhatsApp oficial (M5.2, ADR-50 #2; ADR-80). PÚBLICOS: no hay sesión; la credencial es la firma del aviso. Un cuerpo que no llegó como `Buffer` (la ruta lo lee crudo en `configureApp`)
 * no se puede verificar y se rechaza. En la ruta de la plataforma los fallos de firma o de token cuentan contra la IP. En la dirección propia de cada empresa cuentan contra esa dirección E IP, y las
 * direcciones que no existen van a un cubo aparte: un secreto mal pegado por una empresa no puede dejar sin avisos a las demás (los de Meta llegan desde las mismas direcciones para todas).
 */
@Public()
@Controller('channels/meta')
export class MetaWebhookController {
  private readonly failures = new WindowLimiter(FAILURE_LIMIT, WINDOW_MS);
  private readonly ownFailures = new WindowLimiter(FAILURE_LIMIT, WINDOW_MS);
  private readonly unknownRoutes = new WindowLimiter(FAILURE_LIMIT, WINDOW_MS);

  constructor(@Inject(MetaWebhookService) private readonly webhook: MetaWebhookService) {}

  /** Verificación al suscribir el webhook en el panel de Meta: devuelve el desafío tal cual, como texto plano. */
  @Get('webhook')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async verify(@Query() query: Record<string, unknown>, @Req() req: Request): Promise<string> {
    const ip = req.ip ?? '?';
    this.guard(ip);
    try {
      return await this.webhook.challenge(one(query['hub.mode']), one(query['hub.verify_token']), one(query['hub.challenge']));
    } catch (e) {
      throw this.count(e, ip);
    }
  }

  @Post('webhook')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async receive(@Req() req: Request, @Headers('x-hub-signature-256') signature: string | undefined): Promise<{ ok: true }> {
    const ip = req.ip ?? '?';
    this.guard(ip);
    // Sin el cuerpo exacto no hay firma que comprobar (p. ej. una ruta con barra final que no pasó por el lector crudo)
    if (!Buffer.isBuffer(req.body)) throw new ValidationError([{ path: 'body', code: 'invalid', message: 'El cuerpo no se pudo leer' }]);
    try {
      await this.webhook.receive(req.body, signature);
    } catch (e) {
      throw this.count(e, ip);
    }
    return { ok: true };
  }

  /** Verificación de la dirección propia de una empresa (ADR-80). */
  @Get('webhook/:routeId')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async verifyOwn(@Param('routeId') routeId: string, @Query() query: Record<string, unknown>, @Req() req: RawRequest): Promise<string> {
    return this.own(routeId, req, () => this.webhook.ownChallenge(routeId, req.requestId, one(query['hub.mode']), one(query['hub.verify_token']), one(query['hub.challenge'])));
  }

  /** Avisos en la dirección propia de una empresa. */
  @Post('webhook/:routeId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async receiveOwn(@Param('routeId') routeId: string, @Req() req: RawRequest, @Headers('x-hub-signature-256') signature: string | undefined): Promise<{ ok: true }> {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body)) throw new ValidationError([{ path: 'body', code: 'invalid', message: 'El cuerpo no se pudo leer' }]);
    await this.own(routeId, req, () => this.webhook.ownReceive(routeId, req.requestId, body, signature));
    return { ok: true };
  }

  private async own<T>(routeId: string, req: Request, run: () => Promise<T>): Promise<T> {
    const ip = req.ip ?? '?';
    const key = `${routeId.toLowerCase()}|${ip}`;
    this.guard(key, this.ownFailures);
    try {
      return await run();
    } catch (e) {
      if (e instanceof ForbiddenError) this.ownFailures.take(key);
      if (e instanceof NotFoundError) {
        const t = this.unknownRoutes.take(ip);
        if (!t.ok) throw new TooManyAttemptsError(t.retryAfterSeconds);
      }
      throw e;
    }
  }

  private guard(key: string, limiter: WindowLimiter = this.failures): void {
    const b = limiter.blocked(key);
    if (b) throw new TooManyAttemptsError(b.retryAfterSeconds);
  }

  /** Cuenta un fallo de autenticación contra la IP y devuelve el mismo error. */
  private count(e: unknown, ip: string): unknown {
    if (e instanceof ForbiddenError) this.failures.take(ip);
    return e;
  }
}
