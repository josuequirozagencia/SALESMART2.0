import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ForbiddenError, TooManyAttemptsError, ValidationError } from '../../errors';
import { Public, WindowLimiter, ZodValidationPipe } from '../../http';
import { RequirePermission } from '../../rbac';
import { SocialConnectionService } from './social-connection.service';
import { connectSocialSchema, socialCallbackSchema, type ConnectSocialDto, type SocialCallbackDto } from './social.dto';
import { SocialInboundService } from './social-inbound.service';
import { ZERNIO_SIGNATURE_HEADER } from '../channels';

const accountParam = z.string().uuid();

/** Cuentas de Facebook, Instagram y WhatsApp de la empresa conectadas por Zernio (ADR-82). Solo quien administra las conexiones (`channels.manage`). */
@Controller('social')
export class SocialController {
  constructor(@Inject(SocialConnectionService) private readonly social: SocialConnectionService) {}

  @RequirePermission('channels.manage')
  @Get('accounts')
  @Header('Cache-Control', 'no-store')
  accounts() {
    return this.social.overview();
  }

  /** Devuelve la dirección a la que la web manda a la persona para autorizar su cuenta. */
  @RequirePermission('channels.manage')
  @Post('connect')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  connect(@Body(new ZodValidationPipe(connectSocialSchema)) body: ConnectSocialDto) {
    return this.social.connect({ platform: body.platform, whatsappOnboarding: body.whatsapp_onboarding, accountId: body.account_id });
  }

  /** Pone al día el estado de las cuentas preguntando al proveedor. */
  @RequirePermission('channels.manage')
  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  refresh() {
    return this.social.refresh();
  }

  @RequirePermission('channels.manage')
  @Delete('accounts/:id')
  @Header('Cache-Control', 'no-store')
  disconnect(@Param('id', new ZodValidationPipe(accountParam)) id: string) {
    return this.social.disconnect(id);
  }
}

const CALLBACK_LIMIT = 60; // peticiones por minuto y por IP
const WINDOW_MS = 60_000;

/**
 * El regreso del navegador después de autorizar (ADR-82). PÚBLICA: la credencial es nuestro `state` firmado, que se valida antes de hacer nada. Siempre responde con una redirección a la
 * pantalla de Conexiones con un resultado (`?social=…`), nunca con detalles.
 */
@Public()
@Controller('integrations/zernio/connect')
export class SocialCallbackController {
  private readonly limiter = new WindowLimiter(CALLBACK_LIMIT, WINDOW_MS);

  constructor(@Inject(SocialConnectionService) private readonly social: SocialConnectionService) {}

  @Get('callback')
  async callback(@Query(new ZodValidationPipe(socialCallbackSchema)) q: SocialCallbackDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    const gate = this.limiter.take(req.ip ?? '?');
    if (!gate.ok) throw new TooManyAttemptsError(gate.retryAfterSeconds);
    const to = await this.social.callback(q);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer'); // el estado y los datos del regreso no deben salir en el encabezado Referer de la página siguiente
    res.redirect(302, to);
  }
}

/** Intentos con la firma equivocada por minuto y por IP antes de responder 429. Los avisos con firma válida no cuentan: Zernio puede enviar ráfagas. */
const SIGNATURE_FAILURE_LIMIT = 30;

/**
 * La entrada de los avisos de Zernio (ADR-82, 82.2). PÚBLICA: no hay sesión; la credencial es la firma `X-Zernio-Signature` sobre el cuerpo exacto (la ruta lo lee crudo en `configureApp`).
 * Responde 200 en cuanto guarda el aviso. También responde 200 a los de cuentas que no conocemos, sin guardarlos y sin decir nada.
 */
@Public()
@Controller('integrations/zernio')
export class SocialWebhookController {
  private readonly failures = new WindowLimiter(SIGNATURE_FAILURE_LIMIT, WINDOW_MS);

  constructor(@Inject(SocialInboundService) private readonly inbound: SocialInboundService) {}

  @Post('webhook')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async receive(@Req() req: Request & { requestId?: string }, @Headers(ZERNIO_SIGNATURE_HEADER) signature: string | undefined): Promise<{ ok: true }> {
    const ip = req.ip ?? '?';
    const blocked = this.failures.blocked(ip);
    if (blocked) throw new TooManyAttemptsError(blocked.retryAfterSeconds);
    const body: unknown = req.body;
    // Sin el cuerpo exacto no hay firma que comprobar
    if (!Buffer.isBuffer(body)) throw new ValidationError([{ path: 'body', code: 'invalid', message: 'El cuerpo no se pudo leer' }]);
    try {
      await this.inbound.receive(body, signature, req.requestId);
    } catch (e) {
      if (e instanceof ForbiddenError) this.failures.take(ip);
      throw e;
    }
    return { ok: true };
  }
}
