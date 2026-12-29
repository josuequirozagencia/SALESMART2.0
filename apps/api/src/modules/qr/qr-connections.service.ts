import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@sales-smart/shared';
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config';
import { channelAccounts, conversations, Database, messages, qrAccounts, qrConnectionEvents, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { releaseAgentLinks } from '../agent-links';
import { writeAudit } from '../audit';
import { ConnectionQueueService } from '../connection-queue';
import { PlanLimitsService, QrRoutesService } from '../organizations';
import { PlatformCredentialsReader } from '../platform';
import type { EvolutionConnection } from '../channels';
import { QR_SESSION_ADAPTERS, QrSessionError, type QrCredentials, type QrProviderName, type QrSessionAdapters } from './qr-session.port';

export const MAX_QR_CHANNELS = 5;
const AUDIT = 'channel';
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export interface QrChannelView {
  id: string;
  provider: QrProviderName;
  is_official: false;
  name: string;
  /** `created` sin vincular · `connecting` esperando el QR o reconectando (NO es una caída) · `open` activa · `logged_out` el teléfono cerró la sesión · `closed` caída. */
  state: 'created' | 'connecting' | 'open' | 'logged_out' | 'closed';
  /** Teléfono de la sesión y nombre de su perfil, cuando está vinculada. */
  phone: string | null;
  profile_name: string | null;
  queue_id: string | null;
  connected_at: string | null;
  last_event_at: string | null;
  /** Desde cuándo está caída la sesión (null si está bien). */
  down_since: string | null;
  last_error: string | null;
  /** Cuánto envió la plataforma por esta sesión en las últimas 24 h (sin lo escrito desde el teléfono). Es solo informativo: no hay tope. */
  volume: { sent_24h: number };
  /** Chats que cuelgan de esta conexión (sin los eliminados): los abiertos son los que dejarían de poder responderse si se borra sin moverlos. */
  chats: { open: number; total: number };
  /** La última «puesta al día» (v19 B3), o null si nunca corrió. Solo cifras y el motivo del fallo: nada de clientes. */
  catch_up: { at: string; found: number; recovered: number; truncated: boolean; error: string | null } | null;
  created_at: string;
}

export interface QrList {
  items: QrChannelView[];
  /** `false`: la plataforma no tiene WhatsApp por QR configurado (el Súper Admin debe guardar la URL y la clave de Evolution) o está apagado. */
  available: boolean;
  available_providers: QrProviderName[];
  limits: { max_channels: number };
}

type Row = { a: typeof channelAccounts.$inferSelect; q: typeof qrAccounts.$inferSelect };

/**
 * Conexiones de WhatsApp por QR de una empresa (M9.6, ADR-54/ADR-31; canal NO OFICIAL). Solo `channels.manage` (lo exige el controlador). La clave de Evolution es de la PLATAFORMA (Proveedores):
 * ni se pide a la empresa ni se devuelve jamás. Cada conexión es una instancia de Evolution con nombre aleatorio y su propio webhook (identificador opaco + token con hash). El estado de la sesión
 * lo mantienen los avisos de Evolution y un latido; un QR sin escanear se agota, así que se pide uno nuevo cuando hace falta.
 */
@Injectable()
export class QrConnectionsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QR_SESSION_ADAPTERS) private readonly adapters: QrSessionAdapters,
    @Inject(QrRoutesService) private readonly routes: QrRoutesService,
    @Inject(PlatformCredentialsReader) private readonly platform: PlatformCredentialsReader,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(ConnectionQueueService) private readonly queueRules: ConnectionQueueService,
    @Inject(PlanLimitsService) private readonly planLimits: PlanLimitsService,
  ) {}

  /** Las credenciales de Evolution que la plataforma tiene en uso; null si no hay (o el QR está apagado). */
  adapter(provider: QrProviderName) { return this.adapters[provider]; }

  async credentials(provider: QrProviderName = 'evolution'): Promise<QrCredentials | null> {
    if (this.cfg.channels.qrProvider === 'none') return null;
    // El proveedor en uso se lee como siempre (las conexiones de Evolution no cambian); el otro, por su cuenta, para que ambos convivan durante la migración
    const active = await this.platform.active('whatsapp_qr');
    const c = active?.provider === provider ? active : await this.platform.forProvider('whatsapp_qr', provider);
    const baseUrl = c?.values['base_url'];
    const apiKey = c?.values['api_key'];
    return baseUrl && apiKey ? { baseUrl, apiKey } : null;
  }

  async mustCredentials(provider: QrProviderName = 'evolution'): Promise<QrCredentials> {
    if (this.cfg.channels.qrProvider === 'none') throw new ServiceUnavailableError('QR_DISABLED', 'WhatsApp por QR está apagado en este entorno');
    const c = await this.credentials(provider);
    if (!c) throw new ServiceUnavailableError('QR_NOT_CONFIGURED', `WhatsApp por QR no está configurado: el administrador de la plataforma debe guardar la URL y la clave de ${provider === 'waha' ? 'WAHA' : 'Evolution'} en Proveedores`);
    return c;
  }

  private webhookUrl(routeId: string, token: string): string {
    const base = this.cfg.frontend.baseUrl;
    if (!base) throw new ServiceUnavailableError('QR_WEBHOOK_URL', 'Falta configurar la dirección pública de la aplicación (FRONTEND_BASE_URL) para que WhatsApp por QR pueda avisarnos');
    return `${base}/v1/integrations/qr/webhook/${routeId}?token=${encodeURIComponent(token)}`;
  }

  /** Un error del proveedor, traducido a uno nuestro (con un texto que la persona entiende; nunca la clave ni la dirección del servidor). */
  translate(e: unknown): unknown {
    if (!(e instanceof QrSessionError)) return e;
    if (e.code === 'not_configured') return new ServiceUnavailableError('QR_NOT_CONFIGURED', 'El servidor de WhatsApp por QR rechazó la clave de la plataforma: el administrador de la plataforma debe revisarla en Proveedores');
    if (e.code === 'not_found') return new ConflictError('QR_INSTANCE_MISSING', 'La sesión de WhatsApp por QR ya no existe en el servidor: vuelve a crear la conexión');
    return new ServiceUnavailableError('QR_UNAVAILABLE', 'No pudimos hablar con el servidor de WhatsApp por QR. Inténtalo de nuevo en unos minutos');
  }

  async list(): Promise<QrList> {
    const rows = await this.db.withTenant((tx) => this.rows(tx));
    const now = new Date();
    const sent = await this.db.withTenant((tx) => this.sentLast24h(tx, rows.map((r) => r.a.id)));
    const chats = await this.db.withTenant((tx) => this.chatCounts(tx, rows.map((r) => r.a.id)));
    const availableProviders = (await Promise.all((['evolution', 'waha'] as const).map(async (provider) => (await this.credentials(provider)) ? provider : null))).filter((p): p is QrProviderName => p !== null);
    return { items: rows.map((r) => this.view(r, now, sent.get(r.a.id) ?? 0, chats.get(r.a.id))), available: availableProviders.length > 0, available_providers: availableProviders, limits: { max_channels: MAX_QR_CHANNELS } };
  }

  async create(input: { name: string; provider?: QrProviderName; queue_id?: string | null }): Promise<QrChannelView> {
    const providerName = input.provider ?? 'evolution';
    const provider = this.adapter(providerName);
    const creds = await this.mustCredentials(providerName);
    const limits = await this.planLimits.limits();
    await this.db.withTenant(async (tx) => {
      await this.planLimits.assertConnectionRoom(tx, limits);
      const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(channelAccounts).where(and(isNull(channelAccounts.deletedAt), inArray(channelAccounts.provider, ['evolution', 'waha'])));
      if ((n?.n ?? 0) >= MAX_QR_CHANNELS) throw new ConflictError('CHANNEL_LIMIT', `Se alcanzó el máximo de ${MAX_QR_CHANNELS} conexiones por QR. Borra alguna para crear otra`);
      if (input.queue_id) await this.requireQueue(tx, input.queue_id);
    });
    const id = uuidv7();
    const instance = `ss-${randomBytes(12).toString('hex')}`; // aleatorio: nunca el nombre de la empresa
    const route = await this.routes.issue(id);
    try {
      await provider.createInstance(creds, { instance, webhookUrl: this.webhookUrl(route.id, route.token) });
    } catch (e) {
      await this.routes.revoke(id).catch(() => undefined);
      throw this.translate(e);
    }
    try {
      const now = new Date();
      return await this.db.withTenant(async (tx) => {
        await this.planLimits.assertConnectionRoom(tx, limits);
        const [a] = await tx.insert(channelAccounts).values({ id, provider: providerName, isOfficial: false, name: input.name, queueId: input.queue_id ?? null }).returning();
        const [q] = await tx
          .insert(qrAccounts)
          .values({ channelAccountId: id, instanceName: instance, state: 'connecting' })
          .returning();
        await writeAudit(tx, { entityType: AUDIT, entityId: id, newValue: { name: a!.name, provider: providerName, official: false, queue_id: a!.queueId }, source: 'manual' });
        return this.view({ a: a!, q: q! }, now);
      });
    } catch (e) {
      await provider.deleteInstance(creds, instance).catch(() => undefined); // no quedan instancias huérfanas
      await this.routes.revoke(id).catch(() => undefined);
      throw this.nameTaken(e) ?? e;
    }
  }

  async get(id: string): Promise<QrChannelView> {
    const r = await this.db.withTenant((tx) => this.mustGet(tx, id));
    const sent = await this.db.withTenant((tx) => this.sentLast24h(tx, [id]));
    const chats = await this.db.withTenant((tx) => this.chatCounts(tx, [id]));
    return this.view(r, new Date(), sent.get(id) ?? 0, chats.get(id));
  }

  /** El estado de la sesión AHORA, consultado a Evolution (la pantalla lo pide cada pocos segundos mientras se escanea el QR). */
  async status(id: string): Promise<QrChannelView> {
    const r = await this.db.withTenant((tx) => this.mustGet(tx, id));
    const creds = await this.credentials(r.a.provider as QrProviderName);
    if (creds) {
      try {
        const state = await this.adapter(r.a.provider as QrProviderName).state(creds, r.q.instanceName);
        await this.db.withTenant((tx) => this.applyState(tx, id, { state, reason: null, phone: null, profileName: null }));
      } catch (e) {
        if (!(e instanceof QrSessionError)) throw e; // si Evolution no contesta se muestra lo último que se sabe
      }
    }
    return this.get(id);
  }

  /**
   * Cambia el servidor de una conexión (Evolution ↔ WAHA) SIN crear otra: la conexión es la misma, así que conserva chats, historial, responsable, departamento, agente y mensajes programados.
   * Primero se crea la sesión nueva (si falla, no cambia nada); luego se anota el cambio y al final se borra la sesión anterior sin depender de que ese servidor responda. La nueva queda
   * «conectando»: hay que escanear un QR con el mismo número, y mientras tanto lo que se escriba espera.
   */
  async switchProvider(id: string, target: QrProviderName): Promise<QrChannelView & { old_session_removed: boolean }> {
    const r = await this.db.withTenant((tx) => this.mustGet(tx, id));
    const from = r.a.provider as QrProviderName;
    const label = target === 'waha' ? 'WAHA' : 'Evolution';
    if (from === target) throw new ConflictError('QR_SAME_PROVIDER', `Esta conexión ya usa ${label}`);
    const next = this.adapter(target);
    const creds = await this.mustCredentials(target);
    const instance = `ss-${randomBytes(12).toString('hex')}`;
    const route = await this.routes.draft(id);
    try {
      await next.createInstance(creds, { instance, webhookUrl: this.webhookUrl(route.id, route.token) });
    } catch (e) {
      throw this.translate(e);
    }
    try {
      const now = new Date();
      await this.db.withTenant(async (tx) => {
        const cur = await this.mustGet(tx, id, true);
        if (cur.a.provider !== from || cur.q.instanceName !== r.q.instanceName) throw new ConflictError('QR_CHANGED', 'La conexión cambió mientras tanto: vuelve a intentarlo');
        await tx.update(channelAccounts).set({ provider: target, updatedAt: now }).where(eq(channelAccounts.id, id));
        // La primera conexión se conserva: «Recuperar mensajes» de WAHA la usa como suelo, y así cubre lo que llegue mientras se escanea
        await tx.update(qrAccounts).set({ instanceName: instance, connectedAt: null, downSince: null, lastError: null, lastCatchUpError: null }).where(eq(qrAccounts.channelAccountId, id));
        await this.applyState(tx, id, { state: 'connecting', reason: null, phone: null, profileName: null }, now);
        await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'provider', oldValue: from, newValue: target, source: 'manual' });
      });
    } catch (e) {
      await next.deleteInstance(creds, instance).catch(() => undefined); // no quedan instancias huérfanas
      throw e;
    }
    await this.routes.activate(id, route); // desde aquí los avisos de la sesión anterior se rechazan

    let removed = false;
    const oldCreds = await this.credentials(from);
    if (oldCreds) {
      const old = this.adapter(from);
      await old.logout(oldCreds, r.q.instanceName).catch(() => undefined);
      removed = await old.deleteInstance(oldCreds, r.q.instanceName).then(() => true, (e: unknown) => e instanceof QrSessionError && e.code === 'not_found');
    }
    return { ...(await this.get(id)), old_session_removed: removed };
  }

  /** Un QR nuevo para vincular el teléfono (dura ~30 s). Si la instancia ya no existe en Evolution se vuelve a crear. */
  async qr(id: string): Promise<{ qr: string | null; state: QrChannelView['state']; expires_in: number }> {
    const r = await this.db.withTenant((tx) => this.mustGet(tx, id));
    const provider = this.adapter(r.a.provider as QrProviderName);
    const creds = await this.mustCredentials(r.a.provider as QrProviderName);
    let res;
    try {
      res = await provider.requestQr(creds, r.q.instanceName);
    } catch (e) {
      if (!(e instanceof QrSessionError) || e.code !== 'not_found') throw this.translate(e);
      const route = await this.routes.issue(id); // Evolution perdió la instancia (p. ej. se reinstaló): se crea de nuevo, con un token nuevo
      try {
        await provider.createInstance(creds, { instance: r.q.instanceName, webhookUrl: this.webhookUrl(route.id, route.token) });
        res = await provider.requestQr(creds, r.q.instanceName);
      } catch (e2) {
        throw this.translate(e2);
      }
    }
    await this.db.withTenant((tx) => this.applyState(tx, id, { state: res.state === 'open' ? 'open' : 'connecting', reason: null, phone: null, profileName: null }));
    return { qr: res.base64, state: res.state === 'open' ? 'open' : 'connecting', expires_in: 30 };
  }

  /** Cierra la sesión de WhatsApp (el teléfono queda desvinculado); la conexión y su historial se conservan para volver a vincular. */
  async disconnect(id: string): Promise<QrChannelView> {
    const r = await this.db.withTenant((tx) => this.mustGet(tx, id));
    const creds = await this.mustCredentials(r.a.provider as QrProviderName);
    try {
      await this.adapter(r.a.provider as QrProviderName).logout(creds, r.q.instanceName);
    } catch (e) {
      if (!(e instanceof QrSessionError) || e.code !== 'not_found') throw this.translate(e);
    }
    await this.db.withTenant(async (tx) => {
      await this.applyState(tx, id, { state: 'logged_out', reason: 401, phone: null, profileName: null });
      await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'qr_session', oldValue: r.q.state, newValue: 'logged_out', source: 'manual' });
    });
    return this.get(id);
  }

  async update(id: string, patch: { name?: string; queue_id?: string | null }): Promise<QrChannelView> {
    await this.db
      .withTenant(async (tx) => {
        const r = await this.mustGet(tx, id, true);
        if (patch.queue_id) await this.requireQueue(tx, patch.queue_id);
        const set: Partial<typeof channelAccounts.$inferInsert> = { updatedAt: new Date() };
        if (patch.name !== undefined && patch.name !== r.a.name) {
          set.name = patch.name;
          await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'name', oldValue: r.a.name, newValue: patch.name, source: 'manual' });
        }
        if (patch.queue_id !== undefined && patch.queue_id !== r.a.queueId) {
          set.queueId = patch.queue_id;
          await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'queue_id', oldValue: r.a.queueId, newValue: patch.queue_id, source: 'manual' });
        }
        await tx.update(channelAccounts).set(set).where(eq(channelAccounts.id, id));
      })
      .catch((e: unknown) => {
        throw this.nameTaken(e) ?? e;
      });
    return this.get(id);
  }

  /**
   * Borra la conexión: cierra la sesión, borra la instancia, corta el webhook y la marca como borrada. Los chats abiertos de una conexión borrada ya no se pueden responder, así que si tiene alguno hay
   * que elegir: pasarlos a otra conexión por QR de la empresa (`moveTo`) o confirmar que se quedan sin poder responderse (`abandonChats`); sin ninguna de las dos, 409 y no se toca nada.
   */
  async remove(id: string, opts: { moveTo?: string | undefined; abandonChats?: boolean | undefined } = {}): Promise<{ id: string; deleted: true; moved?: { conversations: number; messages: number; left_behind: number } }> {
    if (opts.moveTo && opts.abandonChats) throw new ConflictError('CHATS_CHOICE', 'Elige una sola opción: mover los chats a otra conexión o dejarlos sin poder responderse');
    if (opts.moveTo === id) throw new ConflictError('MOVE_TO_SAME', 'Elige otra conexión para los chats: no puede ser la misma que vas a borrar');
    const r = await this.db.withTenant(async (tx) => {
      const row = await this.mustGet(tx, id);
      if (opts.moveTo) await this.mustGet(tx, opts.moveTo); // otra empresa, borrada o que no es por QR: 404 uniforme
      else if (!opts.abandonChats) {
        const open = (await this.chatCounts(tx, [id])).get(id)?.open ?? 0;
        if (open > 0) throw new ConflictError('CHATS_WOULD_BE_ORPHANED', `Esta conexión tiene ${open} chat${open === 1 ? '' : 's'} abierto${open === 1 ? '' : 's'}. Si la borras sin moverlos, no podrás responderlos. Elige a qué conexión pasarlos o confirma que quedarán sin poder responderse`);
      }
      return row;
    });
    const providerName = r.a.provider as QrProviderName;
    const provider = this.adapter(providerName);
    const creds = await this.credentials(providerName);
    if (creds) {
      await provider.logout(creds, r.q.instanceName).catch(() => undefined);
      try {
        await provider.deleteInstance(creds, r.q.instanceName);
      } catch (e) {
        throw this.translate(e); // si Evolution no responde NO se borra aquí: quedaría una sesión abierta sin dueño
      }
    }
    await this.routes.revoke(id);
    const moved = await this.db.withTenant(async (tx) => {
      await this.mustGet(tx, id, true); // otra petición que la borre a la vez espera aquí
      let result: { conversations: number; messages: number; left_behind: number } | undefined;
      if (opts.moveTo) {
        await this.mustGet(tx, opts.moveTo, true);
        result = await this.moveChats(tx, id, opts.moveTo);
        await writeAudit(tx, { entityType: AUDIT, entityId: opts.moveTo, field: 'conversations_moved', oldValue: { from_channel: id }, newValue: result, source: 'manual' });
      }
      await tx.update(channelAccounts).set({ deletedAt: new Date(), status: 'disabled', updatedAt: new Date() }).where(eq(channelAccounts.id, id));
      await releaseAgentLinks(tx, id); // el agente deja de usar esta conexión en la misma transacción (V29)
      await writeAudit(tx, { entityType: AUDIT, entityId: id, oldValue: { name: r.a.name, provider: providerName }, newValue: null, source: 'manual' });
      return result;
    });
    return { id, deleted: true, ...(moved ? { moved } : {}) };
  }

  // ------------------------------------------------------------------ estado de la sesión (lo usan el webhook y el latido)

  /**
   * Aplica un cambio de estado de la sesión dentro de la transacción de quien llama. `connecting` no es una caída. Al abrirse guarda el teléfono y el perfil, fija la primera conexión (de ahí corre el
   * calentamiento) y limpia el aviso de caída; al caerse anota desde cuándo. Cada paso de «abierta» a «caída» (y de vuelta) queda en la auditoría como acción automática.
   */
  async applyState(tx: TenantTx, channelAccountId: string, c: Pick<EvolutionConnection, 'state' | 'reason' | 'phone' | 'profileName'>, now = new Date()): Promise<void> {
    const [cur] = await tx.select().from(qrAccounts).where(eq(qrAccounts.channelAccountId, channelAccountId)).limit(1).for('update');
    if (!cur) return;
    const down = c.state === 'logged_out' || c.state === 'closed';
    const set: Partial<typeof qrAccounts.$inferInsert> = { state: c.state, lastEventAt: now, updatedAt: now };
    if (c.state === 'open') {
      set.connectedAt = cur.state === 'open' ? cur.connectedAt : now;
      set.firstConnectedAt = cur.firstConnectedAt ?? now;
      set.downSince = null;
      set.lastError = null;
      if (c.phone) set.phoneE164 = c.phone;
      if (c.profileName) set.profileName = c.profileName.slice(0, 100);
    } else if (down) {
      set.downSince = cur.downSince ?? now;
      set.lastError = c.state === 'logged_out' ? 'El teléfono cerró la sesión: escanea un QR nuevo para volver a conectar' : 'La sesión de WhatsApp se cayó';
    } else if (cur.state === 'open' || cur.state === 'created') {
      // `connecting` encima de una sesión abierta suele ser una reconexión corta: se anota, sin alarma
    }
    await tx.update(qrAccounts).set(set).where(eq(qrAccounts.channelAccountId, channelAccountId));
    // V34: cada cambio de estado deja una fila (para ver cada cuánto se reconecta la línea); los avisos repetidos del mismo estado no
    if (cur.state !== c.state) await tx.insert(qrConnectionEvents).values({ channelAccountId, fromState: cur.state, toState: c.state, reason: c.reason, at: now });
    // Auditoría de los cambios que importan: ponerse en marcha (desde cualquier otro estado) o caerse (desde uno que no estaba caído); `connecting` y los avisos repetidos no dejan rastro
    const wasDown = cur.state === 'logged_out' || cur.state === 'closed';
    if ((c.state === 'open' && cur.state !== 'open') || (down && !wasDown)) {
      await writeAudit(tx, { entityType: AUDIT, entityId: channelAccountId, field: 'qr_session', oldValue: cur.state, newValue: c.state, source: 'automation' });
    }
  }

  // ------------------------------------------------------------------ internos

  private async rows(tx: TenantTx): Promise<Row[]> {
    return tx
      .select({ a: channelAccounts, q: qrAccounts })
      .from(channelAccounts)
      .innerJoin(qrAccounts, and(eq(qrAccounts.organizationId, channelAccounts.organizationId), eq(qrAccounts.channelAccountId, channelAccounts.id)))
      .where(and(isNull(channelAccounts.deletedAt), inArray(channelAccounts.provider, ['evolution', 'waha'])))
      .orderBy(asc(channelAccounts.createdAt), asc(channelAccounts.id));
  }

  private async mustGet(tx: TenantTx, id: string, lock = false): Promise<Row> {
    const q = tx
      .select({ a: channelAccounts, q: qrAccounts })
      .from(channelAccounts)
      .innerJoin(qrAccounts, and(eq(qrAccounts.organizationId, channelAccounts.organizationId), eq(qrAccounts.channelAccountId, channelAccounts.id)))
      .where(and(eq(channelAccounts.id, id), isNull(channelAccounts.deletedAt), inArray(channelAccounts.provider, ['evolution', 'waha'])))
      .limit(1);
    const [row] = lock ? await q.for('update', { of: channelAccounts }) : await q;
    if (!row) throw new NotFoundError();
    return row;
  }

  private async requireQueue(tx: TenantTx, id: string): Promise<void> {
    if (!(await this.queueRules.queueExists(tx, id))) throw new NotFoundError();
  }

  /** Cuántos chats cuelgan de cada conexión (los eliminados no cuentan). */
  private async chatCounts(tx: TenantTx, channelIds: string[]): Promise<Map<string, { open: number; total: number }>> {
    const out = new Map<string, { open: number; total: number }>();
    if (channelIds.length === 0) return out;
    const rows = await tx
      .select({ channel: conversations.channelAccountId, total: sql<number>`count(*)::int`, open: sql<number>`(count(*) FILTER (WHERE ${conversations.status} <> 'closed'))::int` })
      .from(conversations)
      .where(and(inArray(conversations.channelAccountId, channelIds), isNull(conversations.deletedAt)))
      .groupBy(conversations.channelAccountId);
    for (const r of rows) out.set(r.channel, { open: r.open, total: r.total });
    return out;
  }

  /**
   * Pasa los chats de una conexión a otra (la misma empresa, ambas por QR) con sus mensajes, dentro de la transacción de quien llama. Se quedan donde están los que no se pueden mover sin
   * chocar: un contacto que ya tiene un chat ABIERTO en la conexión de destino (solo puede haber uno por contacto y conexión) o un mensaje cuyo identificador ya existe allá. Devuelve lo movido
   * y cuántos chats quedaron.
   */
  private async moveChats(tx: TenantTx, from: string, to: string): Promise<{ conversations: number; messages: number; left_behind: number }> {
    const mine = await tx.select({ id: conversations.id, contactId: conversations.contactId, status: conversations.status }).from(conversations).where(and(eq(conversations.channelAccountId, from), isNull(conversations.deletedAt)));
    if (mine.length === 0) return { conversations: 0, messages: 0, left_behind: 0 };
    const openThere = new Set((await tx.select({ contactId: conversations.contactId }).from(conversations).where(and(eq(conversations.channelAccountId, to), isNull(conversations.deletedAt), ne(conversations.status, 'closed')))).map((r) => r.contactId));
    const candidates = mine.filter((c) => !(c.status !== 'closed' && openThere.has(c.contactId)));
    // Mensajes cuyo identificador ya existe en la conexión de destino (la recuperación de mensajes de WAHA y la de Evolution usan el mismo)
    const clash = new Set<string>();
    const CHUNK = 2000;
    for (let i = 0; i < candidates.length; i += CHUNK) {
      const ids = candidates.slice(i, i + CHUNK).map((c) => c.id);
      const rows = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(and(eq(messages.channelAccountId, from), inArray(messages.conversationId, ids), isNotNull(messages.externalId), inArray(messages.externalId, tx.select({ e: messages.externalId }).from(messages).where(and(eq(messages.channelAccountId, to), isNotNull(messages.externalId))))));
      for (const r of rows) clash.add(r.conversationId);
    }
    const movable = candidates.filter((c) => !clash.has(c.id)).map((c) => c.id);
    let movedMessages = 0;
    for (let i = 0; i < movable.length; i += CHUNK) {
      const ids = movable.slice(i, i + CHUNK);
      await tx.update(conversations).set({ channelAccountId: to }).where(and(inArray(conversations.id, ids), eq(conversations.channelAccountId, from)));
      const m = await tx.update(messages).set({ channelAccountId: to }).where(and(inArray(messages.conversationId, ids), eq(messages.channelAccountId, from))).returning({ id: messages.id });
      movedMessages += m.length;
    }
    return { conversations: movable.length, messages: movedMessages, left_behind: mine.length - movable.length };
  }

  /** Mensajes que la plataforma envió por cada conexión en las últimas 24 h (lo escrito desde el teléfono no cuenta: no pasó por la plataforma). */
  private async sentLast24h(tx: TenantTx, channelIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (channelIds.length === 0) return out;
    const since = new Date(Date.now() - 24 * 60 * 60_000);
    const rows = await tx
      .select({ channel: messages.channelAccountId, n: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(inArray(messages.channelAccountId, channelIds), eq(messages.direction, 'out'), inArray(messages.status, ['sent', 'delivered', 'read']), sql`coalesce(${messages.dispatchedAt}, ${messages.sentAt}) > ${since.toISOString()}::timestamptz`, sql`coalesce(${messages.meta}->>'origin', '') <> 'device'`))
      .groupBy(messages.channelAccountId);
    for (const r of rows) out.set(r.channel, r.n);
    return out;
  }

  private view(r: Row, now: Date, sent24h = 0, chats = { open: 0, total: 0 }): QrChannelView {
    return {
      id: r.a.id,
      provider: r.a.provider as QrProviderName,
      is_official: false,
      name: r.a.name,
      state: r.q.state as QrChannelView['state'],
      phone: r.q.phoneE164,
      profile_name: r.q.profileName,
      queue_id: r.a.queueId,
      connected_at: iso(r.q.connectedAt),
      last_event_at: iso(r.q.lastEventAt),
      down_since: iso(r.q.downSince),
      last_error: r.q.lastError,
      volume: { sent_24h: sent24h },
      chats,
      catch_up: r.q.lastCatchUpAt ? { at: r.q.lastCatchUpAt.toISOString(), found: r.q.lastCatchUpFound ?? 0, recovered: r.q.lastCatchUpRecovered ?? 0, truncated: r.q.lastCatchUpTruncated ?? false, error: r.q.lastCatchUpError } : null,
      created_at: r.a.createdAt.toISOString(),
    };
  }

  private nameTaken(e: unknown): ConflictError | null {
    const err = e as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } };
    const c = err.cause ?? err;
    return c.code === '23505' && c.constraint_name === 'channel_accounts_org_name_uq' ? new ConflictError('CHANNEL_NAME_TAKEN', 'Ya tienes una conexión con ese nombre') : null;
  }
}
