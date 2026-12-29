import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import type { AppConfig } from '../../config';
import { channelAccounts, Database, socialAccounts, socialProfiles, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ServiceUnavailableError, TooManyAttemptsError } from '../../errors';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { OrgDirectoryService, PlanLimitsService, planLimitError, SocialRoutesService } from '../organizations';
import { PlatformCredentialsReader } from '../platform';
import { CONNECT_TTL_MS, connectStateKey, signConnectState, verifyConnectState } from './connect-state';
import { disableSocialChannel, ensureSocialChannel, lockSocial } from './social-channels';
import { SOCIAL_PROVIDER, SocialError, type SocialAccountInfo, type SocialMessagingProvider, type SocialPlatform, type WhatsappOnboarding } from './social.ports';

/** El servicio de la plataforma donde el Súper Admin carga la clave de Zernio (Proveedores). */
export const SOCIAL_SERVICE = 'social_messaging';
/** Ruta pública a la que vuelve el navegador después de autorizar. */
export const SOCIAL_CALLBACK_PATH = '/v1/integrations/zernio/connect/callback';
/** Pantalla de la web a la que se regresa (Configuración › Conexiones). */
const RETURN_PATH = '/settings/connections';

export type SocialOutcome = 'connected' | 'denied' | 'invalid' | 'mismatch' | 'in_use' | 'limit' | 'payment' | 'unavailable' | 'error';
export type SocialUnavailable = 'provider' | 'encryption' | 'base_url' | 'platform_credentials';
export type SocialStatus = 'connected' | 'needs_reconnect' | 'disconnected';

export interface SocialAccountView {
  id: string;
  platform: SocialPlatform;
  username: string | null;
  display_name: string | null;
  status: SocialStatus;
  connected_at: string;
  last_check_at: string | null;
  /** La conexión de la bandeja de esta cuenta (82.2), para ponerle departamento; null hasta que se crea. */
  channel: { id: string; queue_id: string | null } | null;
}

export interface SocialOverview {
  /** ¿Se puede conectar ahora? Si no, `unavailable_reason` dice qué falta (lo resuelve el administrador de la plataforma). */
  available: boolean;
  unavailable_reason: SocialUnavailable | null;
  limit: number;
  used: number;
  accounts: SocialAccountView[];
}

export interface SocialCallbackQuery {
  ss_state?: string | undefined;
  profileId?: string | undefined;
  accountId?: string | undefined;
  error?: string | undefined;
}

type AccountRow = typeof socialAccounts.$inferSelect;
type ProfileRow = typeof socialProfiles.$inferSelect;

/**
 * Conectar y desconectar las cuentas de Facebook, Instagram y WhatsApp de cada empresa a través de Zernio (ADR-82, 82.1). La clave de Zernio es de la PLATAFORMA; cada empresa tiene sus
 * perfiles en Zernio (con identificador y nombre opacos) y solo se acepta una cuenta si Zernio la lista en un perfil de ESA empresa: lo que vuelve en la dirección del navegador no está
 * firmado y no se cree. Cada cuenta tiene su canal en la Bandeja (82.2); los mensajes entran por `SocialInboundService`. La empresa sale SIEMPRE de TenantContext, salvo en el regreso del navegador, donde sale del `state` firmado.
 */
@Injectable()
export class SocialConnectionService {
  private readonly stateKey: Buffer | null;
  private readonly redirectBase: string | null;
  private readonly returnBase: string | null;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(APP_CONFIG) cfg: AppConfig,
    @Inject(SOCIAL_PROVIDER) private readonly provider: SocialMessagingProvider,
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(OrgDirectoryService) private readonly directory: OrgDirectoryService,
    @Inject(SocialRoutesService) private readonly routes: SocialRoutesService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(PlanLimitsService) private readonly planLimits: PlanLimitsService,
  ) {
    const master = cfg.providers.credentialsKeys?.current.key;
    this.stateKey = master ? connectStateKey(master) : null;
    const base = cfg.frontend.baseUrl;
    this.redirectBase = base ? `${new URL(base).origin}${SOCIAL_CALLBACK_PATH}` : null;
    this.returnBase = base ? `${base}${RETURN_PATH}` : null;
  }

  // ------------------------------------------------------------------ lectura

  async overview(): Promise<SocialOverview> {
    const [reason, limit, rows] = [await this.unavailableReason(), await this.directory.socialAccountLimit(), await this.accountRows()];
    const live = rows.filter(isLive);
    const ids = live.flatMap((r) => (r.channelAccountId ? [r.channelAccountId] : []));
    const channels = ids.length === 0 ? [] : await this.db.withTenant((tx) => tx.select({ id: channelAccounts.id, queueId: channelAccounts.queueId }).from(channelAccounts).where(and(inArray(channelAccounts.id, ids), isNull(channelAccounts.deletedAt))));
    const channelById = new Map(channels.map((c) => [c.id, { id: c.id, queue_id: c.queueId }]));
    return { available: reason === null, unavailable_reason: reason, limit, used: live.length, accounts: live.map((r) => view(r, (r.channelAccountId && channelById.get(r.channelAccountId)) || null)) };
  }

  // ------------------------------------------------------------------ conectar

  /** Arma la dirección a la que hay que mandar el navegador para autorizar. Con `accountId` reconecta esa cuenta. */
  async connect(input: { platform: SocialPlatform; whatsappOnboarding?: WhatsappOnboarding | undefined; accountId?: string | undefined }): Promise<{ url: string }> {
    const apiKey = await this.requireKey();
    const { organizationId, userId } = TenantContext.current();
    if (!userId) throw new NotFoundError();
    const limit = await this.directory.socialAccountLimit();
    const planLimits = await this.planLimits.limits();
    const { rows, profiles, room } = await this.db.withTenant(async (tx) => ({ room: await this.planLimits.socialRoom(tx, planLimits), rows: await tx.select().from(socialAccounts), profiles: await tx.select().from(socialProfiles).orderBy(asc(socialProfiles.createdAt), asc(socialProfiles.id)) }));
    const live = rows.filter(isLive);

    let profile: Pick<ProfileRow, 'id' | 'zernioProfileId'>;
    let reconnectAccountId: string | undefined;
    if (input.accountId) {
      const row = live.find((r) => r.id === input.accountId && r.platform === input.platform);
      const own = row && profiles.find((p) => p.id === row.profileId);
      if (!row || !own) throw new NotFoundError();
      profile = own;
      reconnectAccountId = row.externalAccountId;
    } else {
      if (live.length >= limit) throw limitReached(limit);
      if (room !== null && live.length >= room) throw planLimitError('connections', planLimits.connections!);
      // Una cuenta de cada red por perfil (Zernio sustituiría la que hubiera): se usa un perfil libre o se crea otro para la misma empresa
      const busy = new Set(live.filter((r) => r.platform === input.platform).map((r) => r.profileId));
      profile = profiles.find((p) => !busy.has(p.id)) ?? (await this.newProfile(apiKey));
    }

    const state = signConnectState(this.stateKey!, { o: organizationId, u: userId, p: profile.id, f: input.platform, e: Date.now() + CONNECT_TTL_MS });
    const redirectUrl = `${this.redirectBase!}?${new URLSearchParams({ ss_state: state }).toString()}`;
    return this.call(() => this.provider.connectUrl(apiKey, { platform: input.platform, profileId: profile.zernioProfileId, redirectUrl, whatsappOnboarding: input.whatsappOnboarding, reconnectAccountId }));
  }

  private async newProfile(apiKey: string): Promise<Pick<ProfileRow, 'id' | 'zernioProfileId'>> {
    const id = uuidv7();
    // Nombre e identificador opacos: Zernio no recibe el nombre de la empresa ni de sus clientes
    const { profileId } = await this.call(() => this.provider.createProfile(apiKey, { externalId: id, name: `ss-${id}` }));
    await this.db.withTenant((tx) => tx.insert(socialProfiles).values({ id, zernioProfileId: profileId }));
    return { id, zernioProfileId: profileId };
  }

  /**
   * El regreso del navegador (ruta PÚBLICA). Valida el `state` ANTES de hacer nada y NUNCA lanza: siempre dice a dónde mandar a la persona (la pantalla de Conexiones con un resultado, sin
   * detalles). La cuenta solo se acepta si el proveedor la lista en el perfil de esa empresa.
   */
  async callback(q: SocialCallbackQuery): Promise<string> {
    const { outcome, platform } = await this.handleCallback(q).catch((e: unknown) => {
      this.log.error({ err: e instanceof Error ? e.name : 'desconocido' }, 'falló el regreso de una conexión por Zernio');
      return { outcome: 'error' as SocialOutcome, platform: undefined as SocialPlatform | undefined };
    });
    const query = new URLSearchParams({ social: outcome, ...(platform ? { platform } : {}) }).toString();
    return this.returnBase ? `${this.returnBase}?${query}` : `${RETURN_PATH}?${query}`;
  }

  private async handleCallback(q: SocialCallbackQuery): Promise<{ outcome: SocialOutcome; platform?: SocialPlatform }> {
    if (!this.stateKey) return { outcome: 'unavailable' };
    const st = q.ss_state ? verifyConnectState(this.stateKey, q.ss_state) : null;
    if (!st) return { outcome: 'invalid' };
    const platform = st.f;
    return TenantContext.run({ organizationId: st.o, userId: st.u }, async () => {
      const end = (outcome: SocialOutcome, why: string): { outcome: SocialOutcome; platform: SocialPlatform } => {
        if (outcome !== 'connected') this.log.warn({ org_id: st.o, outcome, why }, 'una conexión por Zernio no se completó');
        return { outcome, platform };
      };
      if (!(await this.directory.isOperating(st.o))) return end('invalid', 'empresa_no_operativa');
      // Del proveedor solo se registra un código con forma de código: su mensaje podría traer datos de la cuenta
      if (q.error) return end(outcomeOfError(q.error), /^[a-z_]{1,60}$/.test(q.error) ? q.error : 'error_del_proveedor');
      const apiKey = await this.apiKey();
      if (!apiKey) return end('unavailable', 'sin_clave_de_plataforma');
      const profile = await this.db.withTenant(async (tx) => (await tx.select().from(socialProfiles).where(eq(socialProfiles.id, st.p)).limit(1))[0] ?? null);
      if (!profile) return end('invalid', 'perfil_desconocido');
      if (!q.accountId || (q.profileId && q.profileId !== profile.zernioProfileId)) return end('mismatch', 'regreso_incompleto_o_de_otro_perfil');
      let listed: readonly SocialAccountInfo[];
      try {
        listed = await this.provider.listAccounts(apiKey, profile.zernioProfileId);
      } catch (e) {
        if (!(e instanceof SocialError)) throw e;
        return end(e.code === 'payment_required' ? 'payment' : 'error', e.code);
      }
      const account = listed.find((a) => a.accountId === q.accountId && a.platform === platform && a.profileId === profile.zernioProfileId && a.active);
      if (!account) return end('mismatch', 'el_proveedor_no_lista_la_cuenta');
      return end(await this.register(apiKey, profile, account, platform, listed), 'registro');
    });
  }

  /**
   * Anota como conectada una cuenta que el proveedor lista en un perfil de la empresa. Orden: reclamar la ruta (identidad) → guardar (negocio, con la empresa bloqueada para el tope) → soltar
   * lo que quedó reemplazado. Si pasa del tope y es nueva, se desconecta en el proveedor para que no genere costo.
   */
  private async register(apiKey: string, profile: Pick<ProfileRow, 'id'>, info: SocialAccountInfo, platform: SocialPlatform, listed: readonly SocialAccountInfo[]): Promise<'connected' | 'in_use' | 'limit'> {
    const accountLimit = await this.directory.socialAccountLimit();
    const planLimits = await this.planLimits.limits();
    // El tope de cuentas sociales y, si es menor, lo que el plan deja libre (ADR-103)
    const limitWith = (room: number | null): number => (room === null ? accountLimit : Math.min(accountLimit, room));
    let limit = limitWith(await this.db.withTenant((tx) => this.planLimits.socialRoom(tx, planLimits)));
    const before = await this.accountRows();
    const existing = before.find((r) => r.externalAccountId === info.accountId);
    const isNew = !existing || !isLive(existing);
    const replacedOf = (rows: readonly AccountRow[]): AccountRow[] => {
      const alive = new Set(listed.filter((a) => a.active).map((a) => a.accountId));
      return rows.filter(
        (r) =>
          isLive(r) &&
          r.externalAccountId !== info.accountId &&
          r.platform === platform &&
          // lo que el proveedor sustituyó en este perfil, o la misma página conectada de nuevo desde otro
          ((r.profileId === profile.id && !alive.has(r.externalAccountId)) || (platform !== 'whatsapp' && info.platformUserId !== null && r.platformUserId === info.platformUserId)),
      );
    };
    const fits = (rows: readonly AccountRow[]): boolean => {
      const replaced = new Set(replacedOf(rows).map((r) => r.id));
      return !isNew || rows.filter((r) => isLive(r) && r.externalAccountId !== info.accountId && !replaced.has(r.id)).length < limit;
    };
    if (!fits(before)) {
      await this.dropAtProvider(apiKey, info.accountId);
      return 'limit';
    }

    const rowId = existing?.id ?? uuidv7();
    const claimed = await this.routes.claim({ externalAccountId: info.accountId, socialAccountId: rowId, platform, platformUserId: info.platformUserId });
    if (claimed !== 'ok') {
      // La misma página autorizada aquí con otro identificador no se usa: se desconecta. Si el identificador es el de otra empresa NO se toca (se desconectaría la suya)
      if (claimed === 'page_taken') await this.dropAtProvider(apiKey, info.accountId);
      return 'in_use';
    }

    let replaced: AccountRow[] = [];
    let savedId: string | null;
    try {
      savedId = await this.db.withTenant(async (tx) => {
        await lockSocial(tx);
        limit = limitWith(await this.planLimits.socialRoom(tx, planLimits));
        const rows = await tx.select().from(socialAccounts);
        if (!fits(rows)) return null;
        replaced = replacedOf(rows);
        for (const r of replaced) await this.markDisconnected(tx, r, 'replaced');
        const now = new Date();
        const values = { profileId: profile.id, platform, platformUserId: info.platformUserId, username: info.username, displayName: info.displayName, status: info.needsReconnect ? ('needs_reconnect' as const) : ('connected' as const), disconnectedAt: null, lastCheckAt: now, updatedAt: now };
        const current = rows.find((r) => r.externalAccountId === info.accountId);
        if (current) await tx.update(socialAccounts).set({ ...values, ...(isLive(current) ? {} : { connectedAt: now, connectedBy: TenantContext.current().userId ?? null }) }).where(eq(socialAccounts.id, current.id));
        else await tx.insert(socialAccounts).values({ id: rowId, externalAccountId: info.accountId, connectedBy: TenantContext.current().userId ?? null, connectedAt: now, ...values });
        await writeAudit(tx, { entityType: 'social_account', entityId: current?.id ?? rowId, field: 'status', oldValue: current?.status ?? null, newValue: `${platform}:${values.status}` });
        // Su canal en la Bandeja (82.2): se crea o se vuelve a encender
        const [row] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, current?.id ?? rowId)).limit(1);
        await ensureSocialChannel(tx, row!);
        return row!.id;
      });
    } catch (e) {
      if (isNew) await this.routes.release(info.accountId);
      throw e;
    }
    if (savedId === null) {
      await this.routes.release(info.accountId);
      await this.dropAtProvider(apiKey, info.accountId);
      return 'limit';
    }
    // Con dos registros a la vez (el navegador llama dos veces al regreso) la ficha es una sola, pero la ruta puede haber quedado con el identificador del otro (V30)
    await this.routes.point(info.accountId, savedId);
    for (const r of replaced) {
      await this.routes.release(r.externalAccountId);
      await this.dropAtProvider(apiKey, r.externalAccountId);
    }
    return 'connected';
  }

  // ------------------------------------------------------------------ estado y desconexión

  /** Pregunta al proveedor cómo están las cuentas de la empresa y pone al día lo guardado (también recoge una autorización cuyo regreso se perdió). */
  async refresh(): Promise<SocialOverview> {
    const apiKey = await this.requireKey();
    const profiles = await this.db.withTenant((tx) => tx.select().from(socialProfiles).orderBy(asc(socialProfiles.createdAt), asc(socialProfiles.id)));
    for (const profile of profiles) {
      const listed = await this.call(() => this.provider.listAccounts(apiKey, profile.zernioProfileId));
      const rows = await this.accountRows();
      const gone: AccountRow[] = [];
      const kept: AccountRow[] = [];
      await this.db.withTenant(async (tx) => {
        await lockSocial(tx);
        for (const row of rows.filter((r) => r.profileId === profile.id && isLive(r))) {
          const info = listed.find((a) => a.accountId === row.externalAccountId);
          if (!info || (!info.active && !info.needsReconnect)) {
            await this.markDisconnected(tx, row, 'provider');
            gone.push(row);
            continue;
          }
          const status: SocialStatus = info.needsReconnect ? 'needs_reconnect' : 'connected';
          const [updated] = await tx.update(socialAccounts).set({ status, username: info.username, displayName: info.displayName, lastCheckAt: new Date(), updatedAt: new Date() }).where(eq(socialAccounts.id, row.id)).returning();
          // Las cuentas conectadas antes de la Bandeja social reciben aquí su canal
          await ensureSocialChannel(tx, updated!);
          kept.push(updated!);
          if (status !== row.status) await writeAudit(tx, { entityType: 'social_account', entityId: row.id, field: 'status', oldValue: row.status, newValue: status, source: 'automation' });
        }
      });
      for (const row of gone) await this.routes.release(row.externalAccountId);
      for (const row of kept) await this.repairRoute(row);
      // Cuentas autorizadas que aún no conocemos (se cerró la ventana antes de volver). Las que una persona desconectó aquí no se resucitan solas
      for (const info of listed) {
        if (!info.active || !isPlatform(info.platform) || rows.some((r) => r.externalAccountId === info.accountId)) continue;
        await this.register(apiKey, profile, info, info.platform, listed);
      }
    }
    return this.overview();
  }

  /**
   * Una cuenta viva de la empresa debe tener su ruta activa y apuntando a su ficha: sin ruta, sus avisos se descartan (V30). Si otra empresa tiene la cuenta o la página, no se toca.
   */
  private async repairRoute(row: AccountRow): Promise<void> {
    const { organizationId } = TenantContext.current();
    const route = await this.routes.resolve(row.externalAccountId);
    if (route?.organizationId === organizationId && route.socialAccountId === row.id) return;
    const claimed = await this.routes.claim({ externalAccountId: row.externalAccountId, socialAccountId: row.id, platform: row.platform, platformUserId: row.platformUserId });
    if (claimed !== 'ok') {
      this.log.warn({ org_id: organizationId, code: claimed }, 'una cuenta social conectada no pudo recuperar su ruta');
      return;
    }
    // Si una persona la desconectó mientras tanto, la ruta no se queda activa
    const current = (await this.accountRows()).find((r) => r.id === row.id);
    if (!current || !isLive(current)) {
      await this.routes.release(row.externalAccountId);
      return;
    }
    await this.db.withTenant((tx) => writeAudit(tx, { entityType: 'social_account', entityId: row.id, field: 'route', oldValue: null, newValue: 'repaired', source: 'automation' }));
    this.log.warn({ org_id: organizationId }, 'ruta de una cuenta social reparada');
  }

  /**
   * Zernio avisa que una cuenta se desconectó (82.2): si lo pidió una persona queda desconectada aquí también; si se cayó la autorización, queda «requiere reconectar» (y sigue contando para el tope).
   * El llamador abre el TenantContext de la empresa de la cuenta.
   */
  async providerDisconnected(socialAccountId: string, intentional: boolean): Promise<void> {
    const gone = await this.db.withTenant(async (tx) => {
      await lockSocial(tx);
      const [row] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, socialAccountId)).limit(1);
      if (!row || !isLive(row)) return null;
      if (intentional) {
        await this.markDisconnected(tx, row, 'provider');
        return row;
      }
      if (row.status !== 'needs_reconnect') {
        await tx.update(socialAccounts).set({ status: 'needs_reconnect', lastCheckAt: new Date(), updatedAt: new Date() }).where(eq(socialAccounts.id, row.id));
        await writeAudit(tx, { entityType: 'social_account', entityId: row.id, field: 'status', oldValue: row.status, newValue: 'needs_reconnect', source: 'automation' });
      }
      return null;
    });
    if (gone) await this.routes.release(gone.externalAccountId);
  }

  /** Desconecta una cuenta: primero en el proveedor (si falla, aquí no cambia nada y se puede reintentar) y luego aquí. */
  async disconnect(accountId: string): Promise<SocialOverview> {
    const row = (await this.accountRows()).find((r) => r.id === accountId);
    if (!row) throw new NotFoundError();
    if (isLive(row)) {
      const apiKey = await this.requireKey();
      await this.call(() => this.provider.disconnectAccount(apiKey, row.externalAccountId));
      await this.db.withTenant((tx) => this.markDisconnected(tx, row, 'person'));
      await this.routes.release(row.externalAccountId);
    }
    return this.overview();
  }

  /**
   * Borrado definitivo de una empresa (ADR-59): desconecta en el proveedor todas sus cuentas para que dejen de generar costo y de recibir mensajes. `skipped`: no hay clave de plataforma con
   * la que hacerlo. El llamador abre el TenantContext de esa empresa.
   */
  async disconnectAllForPurge(): Promise<{ accounts: number; failed: number; skipped: boolean; retryable: boolean }> {
    const rows = (await this.accountRows()).filter(isLive);
    if (rows.length === 0) return { accounts: 0, failed: 0, skipped: false, retryable: false };
    const apiKey = await this.apiKey();
    if (!apiKey) return { accounts: rows.length, failed: rows.length, skipped: true, retryable: false };
    let failed = 0;
    let retryable = false;
    for (const row of rows) {
      try {
        await this.provider.disconnectAccount(apiKey, row.externalAccountId);
      } catch (e) {
        failed += 1;
        const code = e instanceof SocialError ? e.code : 'desconocido';
        retryable ||= code === 'unavailable' || code === 'rate_limited';
        this.log.warn({ org_id: TenantContext.current().organizationId, code }, 'no se pudo desconectar una cuenta en el proveedor');
      }
    }
    return { accounts: rows.length, failed, skipped: false, retryable };
  }

  // ------------------------------------------------------------------ comunes

  private accountRows(): Promise<AccountRow[]> {
    return this.db.withTenant((tx) => tx.select().from(socialAccounts).orderBy(asc(socialAccounts.createdAt), asc(socialAccounts.id)));
  }

  private async markDisconnected(tx: TenantTx, row: AccountRow, why: 'person' | 'provider' | 'replaced'): Promise<void> {
    const now = new Date();
    await tx.update(socialAccounts).set({ status: 'disconnected', disconnectedAt: now, lastCheckAt: now, updatedAt: now }).where(eq(socialAccounts.id, row.id));
    await disableSocialChannel(tx, row.channelAccountId);
    await writeAudit(tx, { entityType: 'social_account', entityId: row.id, field: 'status', oldValue: row.status, newValue: `disconnected:${why}`, ...(why === 'person' ? {} : { source: 'automation' as const }) });
  }

  /** Mejor esfuerzo: una cuenta que aquí no se usa no debe seguir conectada (y cobrándose) en el proveedor. */
  private async dropAtProvider(apiKey: string, externalAccountId: string): Promise<void> {
    try {
      await this.provider.disconnectAccount(apiKey, externalAccountId);
    } catch (e) {
      this.log.warn({ org_id: TenantContext.current().organizationId, code: e instanceof SocialError ? e.code : 'desconocido' }, 'no se pudo desconectar en el proveedor una cuenta sin uso');
    }
  }

  private async apiKey(): Promise<string | null> {
    const creds = await this.platform.active(SOCIAL_SERVICE);
    return creds?.values['api_key'] ?? null;
  }

  private async unavailableReason(): Promise<SocialUnavailable | null> {
    if (this.provider.name === 'none') return 'provider';
    if (!this.stateKey) return 'encryption';
    if (!this.redirectBase) return 'base_url';
    return (await this.apiKey()) ? null : 'platform_credentials';
  }

  private async requireKey(): Promise<string> {
    const apiKey = (await this.unavailableReason()) === null ? await this.apiKey() : null;
    if (!apiKey) throw new ServiceUnavailableError('SOCIAL_NOT_AVAILABLE', 'Esta conexión aún no está disponible en la plataforma. Avisa al administrador de la plataforma.');
    return apiKey;
  }

  /** Llama al proveedor y traduce sus fallos a errores de nuestra API, sin repetir su texto. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof SocialError)) throw e;
      this.log.warn({ org_id: TenantContext.current().organizationId, code: e.code }, 'el proveedor social rechazó un pedido');
      if (e.code === 'rate_limited') throw new TooManyAttemptsError(e.retryAfterSeconds ?? 60);
      if (e.code === 'payment_required') throw new ConflictError('SOCIAL_PROVIDER_PLAN', 'La plataforma necesita actualizar su plan con el proveedor. Avisa al administrador de la plataforma.');
      if (e.code === 'unauthorized' || e.code === 'not_configured') throw new ServiceUnavailableError('SOCIAL_NOT_AVAILABLE', 'El proveedor no aceptó la configuración de la plataforma. Avisa al administrador de la plataforma.');
      throw new ServiceUnavailableError('SOCIAL_PROVIDER_ERROR', 'El proveedor no respondió. Inténtalo de nuevo en unos minutos.');
    }
  }
}

const isLive = (r: AccountRow): boolean => r.status !== 'disconnected';
const isPlatform = (p: string): p is SocialPlatform => p === 'facebook' || p === 'instagram' || p === 'whatsapp';
const limitReached = (limit: number): ConflictError => new ConflictError('SOCIAL_ACCOUNT_LIMIT', `Tu empresa ya tiene el máximo de cuentas conectadas por esta vía (${limit}). Desconecta una o pide más al administrador de la plataforma.`);

function view(r: AccountRow, channel: SocialAccountView['channel']): SocialAccountView {
  return { channel, id: r.id, platform: r.platform as SocialPlatform, username: r.username, display_name: r.displayName, status: r.status as SocialStatus, connected_at: r.connectedAt.toISOString(), last_check_at: r.lastCheckAt?.toISOString() ?? null };
}

/** Qué se le dice a la persona ante cada motivo de fallo que devuelve el proveedor en la dirección de retorno. */
function outcomeOfError(error: string): SocialOutcome {
  if (error === 'oauth_denied' || error === 'connection_cancelled' || error === 'access_denied') return 'denied';
  if (error === 'payment_required') return 'payment';
  if (error === 'one_whatsapp_per_profile' || error === 'whatsapp_number_already_connected' || error === 'whatsapp_number_pinned_to_profile') return 'in_use';
  if (error === 'invalid_state' || error === 'session_expired') return 'invalid';
  if (error === 'account_mismatch' || error === 'reconnect_account_mismatch') return 'mismatch';
  return 'error';
}
