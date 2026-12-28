import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ForbiddenError, UnauthorizedError } from '../errors';
import { AccessResolver, type Principal } from './access-resolver';
import { PERMISSION_KEY } from '../rbac';
import type { PermissionKey } from '../rbac';
import { ACCESS_KEY, ALLOW_PAUSED_KEY, ALLOW_VIEW_AS_KEY, type AccessKind } from './public.decorator';

export type AuthedRequest = Request & { requestId?: string; principal?: Principal };

/**
 * Guard global DENEGAR-POR-DEFECTO. Solo verifica y adjunta el principal; el contexto de organización lo
 * establece `ContextInterceptor`. Este archivo no lee ninguna organización de la petición (ADR-24 P5).
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AccessResolver) private readonly resolver: AccessResolver,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const kind = this.reflector.getAllAndOverride<AccessKind | undefined>(ACCESS_KEY, [ctx.getHandler(), ctx.getClass()]) ?? 'tenant';
    if (kind === 'public') return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const principal = await this.resolver.resolve(req);
    if (!principal) throw new UnauthorizedError();

    // 'self': cualquier principal verificado; el servicio solo usa principal.userId, nunca ids de la petición
    if (kind === 'platform' && principal.kind !== 'platform') throw new ForbiddenError();
    if (kind === 'tenant' && principal.kind !== 'tenant') throw new ForbiddenError('CONTEXT_REQUIRED', 'Selecciona una organización para continuar');
    // «Ver como» (M10.5): solo lectura. Lo que no es una lectura se rechaza ANTES de llegar al servicio, con su propio motivo (y ninguna acción queda «hecha como otro»)
    if (principal.kind === 'tenant' && principal.viewingAs && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()) && !this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_VIEW_AS_KEY, [ctx.getHandler(), ctx.getClass()])) {
      throw new ForbiddenError('VIEW_AS_READ_ONLY', 'Estás viendo la aplicación como otro rol: solo puedes mirar. Vuelve a tu vista para hacer cambios');
    }
    // RBAC central: TODOS los permisos exigidos deben estar en los que el resolvedor cargó para el rol verificado
    const required = this.reflector.getAllAndOverride<readonly PermissionKey[] | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (required && required.length > 0 && !required.every((k) => principal.permissions?.has(k))) throw new ForbiddenError();
    // Prueba vencida: la cuenta queda en pausa. Las rutas «self» (cambiar contraseña, ver el estado) y las @AllowWhenPaused siguen abiertas
    if (kind === 'tenant' && principal.kind === 'tenant' && principal.paused && !this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_PAUSED_KEY, [ctx.getHandler(), ctx.getClass()])) {
      if (principal.pausedReason === 'payment') throw new ForbiddenError('ACCOUNT_PAUSED', 'La cuenta está en pausa porque no se pudo cobrar el plan. Paga en Configuración › Plan y pagos para reactivarla');
      throw new ForbiddenError('TRIAL_EXPIRED', 'Tu período de prueba terminó. Elige un plan o solicita una extensión');
    }
    req.principal = principal;
    return true;
  }
}
