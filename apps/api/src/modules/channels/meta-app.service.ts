import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { eq, isNull } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { Database, metaApps, type TenantTx } from '../../db';
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError } from '../../errors';
import { TenantContext } from '../../tenant';
import { APP_CONFIG } from '../../tokens';
import { writeAudit } from '../audit';
import { MetaAppRoutesService } from '../organizations';
import { ChannelVault } from './channel-vault.service';
import type { MetaAppDto } from './meta-app.dto';
import { WHATSAPP_PROVIDER, WhatsAppProviderError, type MetaAppInfo, type WhatsAppProvider } from './whatsapp.port';

type Row = typeof metaApps.$inferSelect;

export interface MetaAppView {
  app_id: string;
  app_name: string | null;
  /** Últimos 4 del App Secret; el valor completo no se puede leer jamás. */
  app_secret_last4: string | null;
  /** Token que hay que pegar en Meta. Se puede copiar: solo sirve para que Meta verifique la dirección, no para falsificar avisos (ADR-80 #6). null si el sobre guardado ya no se puede abrir. */
  verify_token: string | null;
  webhook_path: string;
  /** La dirección completa que se pega en Meta, o null si la plataforma no tiene configurada su dirección pública. */
  webhook_url: string | null;
  /** Cuándo Meta verificó la dirección con el token vigente. */
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Lo que el webhook propio necesita para comprobar un aviso. Nunca sale del servidor. */
export interface OwnAppSecrets {
  readonly id: string;
  /** El sobre del que se leyeron: sirve para no marcar como verificada una app que cambió mientras tanto. */
  readonly sealed: string;
  readonly appSecret: string;
  readonly verifyToken: string;
}

const AUDIT = 'meta_app';
export const metaWebhookPath = (routeId: string): string => `/v1/channels/meta/webhook/${routeId}`;
const newVerifyToken = (): string => `ssv_${randomBytes(32).toString('base64url')}`;

/**
 * La app de Meta PROPIA de una empresa para su WhatsApp oficial (ADR-80). Solo `channels.manage` (lo exige el controlador). El App ID y el App Secret se comprueban contra Meta antes de guardarse;
 * el secreto y el token de verificación viven cifrados en un mismo sobre. El secreto no se devuelve nunca y ninguno de los dos va a registros ni a auditoría.
 */
@Injectable()
export class MetaAppService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(ChannelVault) private readonly vault: ChannelVault,
    @Inject(MetaAppRoutesService) private readonly routes: MetaAppRoutesService,
  ) {}

  async get(): Promise<{ app: MetaAppView | null; vault: { available: boolean } }> {
    const row = await this.db.withTenant((tx) => this.current(tx));
    // La dirección es de identidad (otro pool): se lee fuera de la transacción de negocio
    const routeId = row ? await this.routes.current() : null;
    return { app: row && routeId ? this.view(row, routeId) : null, vault: { available: this.vault.available } };
  }

  /** Configura la app o cambia sus credenciales. El token de verificación se conserva (el que ya está pegado en Meta sigue valiendo). */
  async save(input: MetaAppDto): Promise<MetaAppView> {
    this.requireVault();
    const c = TenantContext.current();
    const info = await this.verify(input);
    const routeId = await this.routes.ensure();
    const row = await this.db
      .withTenant(async (tx) => {
        const now = new Date();
        const cur = await this.current(tx, true);
        const kept = cur ? this.secretsOf(cur)?.['verify_token'] : undefined;
        const sealed = this.vault.sealApp(c.organizationId, { app_secret: input.app_secret, verify_token: kept ?? newVerifyToken() });
        const values = { appId: input.app_id, appName: info.name, credentialsSealed: sealed.sealed, keyVersion: sealed.keyVersion, appSecretLast4: input.app_secret.slice(-4), updatedAt: now };
        if (!cur) {
          const [created] = await tx.insert(metaApps).values({ ...values, createdBy: c.userId ?? null }).returning();
          await writeAudit(tx, { entityType: AUDIT, entityId: created!.id, field: 'created', newValue: { app_id: created!.appId }, source: 'manual' });
          return created!;
        }
        const appChanged = cur.appId !== input.app_id;
        // La verificación de Meta vale para una app y un token: si cambia cualquiera de los dos, deja de constar
        const [updated] = await tx.update(metaApps).set({ ...values, ...(appChanged || !kept ? { verifiedAt: null } : {}) }).where(eq(metaApps.id, cur.id)).returning();
        if (appChanged) await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'app_id', oldValue: cur.appId, newValue: input.app_id, source: 'manual' });
        await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'secret_saved', oldValue: null, newValue: true, source: 'manual' });
        if (!kept) await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'verify_token_regenerated', oldValue: null, newValue: true, source: 'manual' });
        return updated!;
      })
      .catch((e: unknown) => {
        throw this.raced(e) ?? e;
      });
    return this.view(row, routeId);
  }

  /** Token de verificación nuevo: el anterior deja de servir. La dirección no cambia; hay que actualizar el token en Meta. */
  async regenerateVerifyToken(): Promise<MetaAppView> {
    this.requireVault();
    const org = TenantContext.current().organizationId;
    const routeId = await this.routes.ensure();
    const row = await this.db.withTenant(async (tx) => {
      const cur = await this.mustGet(tx);
      const secret = this.secretsOf(cur)?.['app_secret'];
      if (!secret) throw new ConflictError('CHANNEL_CREDENTIALS_UNREADABLE', 'No se pueden leer las credenciales guardadas. Vuelve a pegar el App Secret');
      const sealed = this.vault.sealApp(org, { app_secret: secret, verify_token: newVerifyToken() });
      const [updated] = await tx.update(metaApps).set({ credentialsSealed: sealed.sealed, keyVersion: sealed.keyVersion, verifiedAt: null, updatedAt: new Date() }).where(eq(metaApps.id, cur.id)).returning();
      await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'verify_token_regenerated', oldValue: null, newValue: true, source: 'manual' });
      return updated!;
    });
    return this.view(row, routeId);
  }

  /** Quita la app: se borran sus credenciales (la fila queda como historia) y su dirección deja de aceptar avisos. */
  async remove(): Promise<{ removed: true }> {
    await this.db.withTenant(async (tx) => {
      const cur = await this.mustGet(tx);
      const now = new Date();
      await tx.update(metaApps).set({ credentialsSealed: null, keyVersion: null, appSecretLast4: null, verifiedAt: null, removedAt: now, updatedAt: now }).where(eq(metaApps.id, cur.id));
      await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'removed', oldValue: false, newValue: true, source: 'manual' });
    });
    return { removed: true };
  }

  // ── webhook propio (sin sesión: el contexto de empresa lo pone quien resolvió la dirección) ──

  /** Secretos de la app vigente de la empresa del contexto; null si no tiene; 'unreadable' si el sobre ya no se puede abrir (clave de la plataforma cambiada o dato alterado). */
  async webhookSecrets(): Promise<OwnAppSecrets | 'unreadable' | null> {
    const row = await this.db.withTenant((tx) => this.current(tx));
    if (!row?.credentialsSealed) return null;
    const secrets = this.secretsOf(row);
    const appSecret = secrets?.['app_secret'];
    const verifyToken = secrets?.['verify_token'];
    return appSecret && verifyToken ? { id: row.id, sealed: row.credentialsSealed, appSecret, verifyToken } : 'unreadable';
  }

  /** Meta verificó la dirección con el token vigente. Solo si la app no cambió desde que se leyó; la primera vez queda en la auditoría. */
  async markVerified(app: OwnAppSecrets, now = new Date()): Promise<void> {
    await this.db.withTenant(async (tx) => {
      const cur = await this.current(tx, true);
      if (!cur || cur.id !== app.id || cur.credentialsSealed !== app.sealed) return;
      await tx.update(metaApps).set({ verifiedAt: now }).where(eq(metaApps.id, cur.id));
      if (!cur.verifiedAt) await writeAudit(tx, { entityType: AUDIT, entityId: cur.id, field: 'verified', oldValue: false, newValue: true, source: 'automation' });
    });
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async current(tx: TenantTx, lock = false): Promise<Row | null> {
    const q = tx.select().from(metaApps).where(isNull(metaApps.removedAt)).limit(1);
    const [row] = await (lock ? q.for('update') : q);
    return row ?? null;
  }

  private async mustGet(tx: TenantTx): Promise<Row> {
    const row = await this.current(tx, true);
    if (!row) throw new NotFoundError();
    return row;
  }

  private secretsOf(row: Row): Record<string, string> | null {
    return row.credentialsSealed ? this.vault.openApp(TenantContext.current().organizationId, row.credentialsSealed) : null;
  }

  private view(row: Row, routeId: string): MetaAppView {
    const path = metaWebhookPath(routeId);
    return {
      app_id: row.appId,
      app_name: row.appName,
      app_secret_last4: row.appSecretLast4,
      verify_token: this.secretsOf(row)?.['verify_token'] ?? null,
      webhook_path: path,
      webhook_url: this.cfg.frontend.baseUrl ? `${this.cfg.frontend.baseUrl}${path}` : null,
      verified_at: row.verifiedAt?.toISOString() ?? null,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  }

  private requireVault(): void {
    if (!this.vault.available) throw new ServiceUnavailableError('CHANNEL_VAULT_UNAVAILABLE', 'Por ahora no se pueden guardar conexiones: la plataforma aún no tiene configurado el cifrado de credenciales. Avisa a soporte');
  }

  private async verify(input: MetaAppDto): Promise<MetaAppInfo> {
    try {
      return await this.provider.describeApp({ appId: input.app_id, appSecret: input.app_secret });
    } catch (e) {
      if (e instanceof WhatsAppProviderError && e.code === 'invalid_token') throw new AppError(400, 'META_APP_INVALID', 'Meta no aceptó ese App ID con ese App Secret. Cópialos de nuevo del panel de tu app (Configuración de la app › Básica)');
      throw new ServiceUnavailableError('CHANNEL_PROVIDER_UNAVAILABLE', 'No pudimos hablar con Meta en este momento. Inténtalo de nuevo en unos minutos');
    }
  }

  /** Dos altas a la vez: el índice «una vigente por empresa» deja pasar solo una. */
  private raced(e: unknown): ConflictError | undefined {
    const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
    return cause?.code === '23505' && cause.constraint === 'meta_apps_one_live_uq' ? new ConflictError('META_APP_BUSY', 'Otra persona acaba de guardar la app. Vuelve a cargar la pantalla') : undefined;
  }
}
