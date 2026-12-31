import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { channelAccounts, Database, mediaAssets, messageTemplateMedia, messageTemplates, socialAccounts, whatsappAccounts, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../../errors';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { writeAudit } from '../audit';
import { MAX_BYTES } from '../attachments';
import { ChannelVault, noteTokenAccepted, noteTokenRejected, WHATSAPP_PROVIDER, WhatsAppProviderError, type CreatedTemplate, type NewTemplate, type NormalizedTemplate, type WhatsAppCredentials, type WhatsAppProvider } from '../channels';
import { LibraryService } from '../library';
import { SOCIAL_CHANNEL_PROVIDER, SocialError, SocialOutboundService } from '../social';
import { pendingTemplate, validateNewTemplate } from './new-template';
import { analyze, checkHeaderFile, componentsOf, fromRow, headerMediaOf, prepare, variablesOf, type HeaderMedia, type Prepared, type TemplateVariable } from './template-model';
import type { CreateTemplateDto } from './templates.dto';

/** Si lo último sincronizado tiene más que esto, el selector de plantillas de una conversación vuelve a consultar a Meta antes de listar. */
export const STALE_MS = 10 * 60_000;

type Row = typeof messageTemplates.$inferSelect;

export interface TemplateView {
  id: string;
  channel_id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  parameter_format: string;
  /** Encabezado: su formato y, si es de texto, el texto (con sus variables sin resolver). */
  header: { format: string; text: string | null } | null;
  /** Cuerpo con sus variables sin resolver. */
  body: string;
  footer: string | null;
  buttons: Array<{ type: string; text: string; url: string | null; phone: string | null }>;
  variables: TemplateVariable[];
  /** ¿Se puede enviar desde el Inbox? Si no, `unsupported_reason` dice por qué. */
  sendable: boolean;
  unsupported_reason: string | null;
  /** El archivo que pide el encabezado (imagen, video o documento); null si no lleva. */
  header_media: HeaderMedia | null;
  /** ¿Se puede enviar desde una conversación del Inbox eligiendo ese archivo? (`sendable` no cuenta las plantillas con archivo: campañas, automatizaciones y formularios no lo envían.) */
  inbox_sendable: boolean;
  inbox_unsupported_reason: string | null;
  /** El archivo de la biblioteca que se propone al enviarla (ADR-86); null si no hay o ya no sirve. */
  default_media: { asset_id: string; name: string; format: HeaderMedia } | null;
  rejected_reason: string | null;
  synced_at: string;
}

export interface TemplateList {
  items: TemplateView[];
  /** Cuándo se sincronizó por última vez con Meta (null si nunca). */
  synced_at: string | null;
  /** Si la última sincronización falló, por qué. */
  sync_error: string | null;
}

/** Una conexión de WhatsApp que puede tener plantillas: la oficial de Meta o una conectada a través de Zernio (82.4a). */
export interface TemplateChannel {
  id: string;
  name: string;
  via: 'meta' | 'zernio';
  /** Número visible o nombre de la cuenta. */
  detail: string | null;
  /** false: desactivada, desconectada o hay que volver a autorizarla; se ven las plantillas que había. */
  connected: boolean;
  synced_at: string | null;
  sync_error: string | null;
}

/** Dónde viven las plantillas de una conexión y cómo está su sincronización. */
type Target =
  | { via: 'meta'; active: boolean; sealed: string | null; wabaId: string; syncedAt: Date | null; syncError: string | null }
  | { via: 'zernio'; /** null si la cuenta está desconectada o hay que volver a autorizarla. */ accountId: string | null; syncedAt: Date | null; syncError: string | null };

const DISCONNECTED = 'La cuenta de WhatsApp está desconectada o hay que volver a autorizarla: revisa Configuración › Conexiones';
const UNREADABLE = 'No se pueden leer las credenciales guardadas. Vuelve a pegar el token en Configuración › Conexiones';
const META_TOKEN = 'Meta rechazó el token: genera uno nuevo y pégalo';
const META_ACCOUNT = 'Meta no encontró la cuenta de WhatsApp Business con este token (revisa el WABA ID)';
const META_DOWN = 'No pudimos hablar con Meta en este momento. Inténtalo de nuevo en unos minutos';
const ZERNIO_PLATFORM = 'La plataforma no puede consultar las plantillas por esta conexión en este momento: avisa al administrador de la plataforma';
const ZERNIO_ACCOUNT = 'El proveedor ya no encuentra esta cuenta de WhatsApp: pulsa «Actualizar cuentas» en Configuración › Conexiones';

/** El fallo del proveedor → lo que se anota en la conexión y el error que ve el administrador. */
function providerProblem(e: unknown): { code: string; note: string; error: Error } {
  const unavailable = (note: string, message: string) => ({ note, error: new ServiceUnavailableError('CHANNEL_PROVIDER_UNAVAILABLE', message) });
  const conflict = (code: string, text: string) => ({ note: text, error: new ConflictError(code, text) });
  const refused = (detail: string | undefined) => conflict('TEMPLATE_REJECTED', detail ? `Meta no aceptó la plantilla: ${detail}` : 'Meta no aceptó la solicitud. Revisa el texto, la categoría y los ejemplos');
  if (e instanceof WhatsAppProviderError) {
    if (e.code === 'invalid_token') return { code: e.code, ...conflict('CHANNEL_TOKEN_INVALID', META_TOKEN) };
    if (e.code === 'number_not_found') return { code: e.code, ...conflict('CHANNEL_NUMBER_NOT_FOUND', META_ACCOUNT) };
    if (e.code === 'rejected' && e.detail !== undefined) return { code: e.code, ...refused(e.detail) };
    return { code: e.code, ...unavailable(e.code === 'rate_limited' ? 'Meta limitó las consultas por ahora' : 'Meta no respondió', META_DOWN) };
  }
  if (e instanceof SocialError) {
    if (e.code === 'rejected') return { code: e.code, ...refused(e.detail) };
    if (e.code === 'not_found') return { code: e.code, ...conflict('CHANNEL_NUMBER_NOT_FOUND', ZERNIO_ACCOUNT) };
    if (e.code === 'not_configured' || e.code === 'unauthorized' || e.code === 'payment_required') return { code: e.code, ...unavailable(ZERNIO_PLATFORM, ZERNIO_PLATFORM) };
    return { code: e.code, ...unavailable(e.code === 'rate_limited' ? 'El proveedor limitó las consultas por ahora' : 'El proveedor no respondió', META_DOWN) };
  }
  throw e;
}

const dateOf = (v: unknown): Date | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);

export interface SyncSummary {
  synced_at: string;
  total: number;
  added: number;
  updated: number;
  removed: number;
}

/** Un archivo por defecto vigente: de la biblioteca, sin archivar y del formato que hoy pide el encabezado. */
type DefaultMedia = TemplateView['default_media'];

const view = (r: Row, defaultMedia: DefaultMedia = null): TemplateView => {
  const t = fromRow(r);
  const a = analyze(t);
  return {
    id: r.id,
    channel_id: r.channelAccountId,
    name: r.name,
    language: r.language,
    category: r.category,
    status: r.status,
    parameter_format: r.parameterFormat,
    header: t.header ? { format: t.header.format, text: t.header.text } : null,
    body: r.bodyText,
    footer: t.footer,
    buttons: t.buttons.map((b) => ({ type: b.type, text: b.text, url: b.url, phone: b.phone })),
    variables: variablesOf(t),
    sendable: r.sendable,
    unsupported_reason: r.unsupportedReason,
    header_media: a.headerMedia,
    inbox_sendable: a.inboxSendable,
    inbox_unsupported_reason: a.inboxUnsupportedReason,
    default_media: a.headerMedia !== null && defaultMedia?.format === a.headerMedia ? defaultMedia : null,
    rejected_reason: r.rejectedReason,
    synced_at: r.syncedAt.toISOString(),
  };
};

/** JSON con las claves ordenadas: PostgreSQL reordena las de un jsonb, así que dos copias iguales se comparan por esto y no por el texto crudo. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * Plantillas de WhatsApp (M5.6a, ADR-50; ADR-82 82.4a): se SINCRONIZAN por conexión (a mano, cada 30 min y, para el selector de una conversación, si lo último tiene más de
 * 10 minutos), se listan y, desde 82.4a, se pueden CREAR; quien decide si se aprueban sigue siendo Meta. Sirve para la conexión oficial (token de la empresa, en la bóveda) y para las
 * cuentas de WhatsApp conectadas por Zernio (clave de la plataforma). Corre dentro del TenantContext de quien llama. La llamada al proveedor va FUERA de toda transacción; lo que
 * vuelve se aplica en una sola, bloqueada por conexión. Una plantilla que ya no vuelve se marca borrada (y revive si vuelve). Ninguna credencial se registra.
 */
@Injectable()
export class TemplatesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(ChannelVault) private readonly vault: ChannelVault,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(SocialOutboundService) private readonly social: SocialOutboundService,
    @Inject(LibraryService) private readonly library: LibraryService,
  ) {}

  /** La conexión como origen de plantillas; null si no existe, está borrada o no es de WhatsApp. */
  private async target(tx: TenantTx, channelId: string): Promise<Target | null> {
    const [ch] = await tx
      .select({ provider: channelAccounts.provider, sealed: channelAccounts.credentialsSealed, settings: channelAccounts.settings })
      .from(channelAccounts)
      .where(and(eq(channelAccounts.id, channelId), isNull(channelAccounts.deletedAt)))
      .limit(1);
    if (!ch) return null;
    if (ch.provider === SOCIAL_CHANNEL_PROVIDER) {
      if (ch.settings['platform'] !== 'whatsapp') return null; // Messenger e Instagram no tienen plantillas
      const [a] = await tx.select({ id: socialAccounts.externalAccountId }).from(socialAccounts).where(and(eq(socialAccounts.channelAccountId, channelId), eq(socialAccounts.status, 'connected'))).limit(1);
      const error = ch.settings['templates_sync_error'];
      return { via: 'zernio', accountId: a?.id ?? null, syncedAt: dateOf(ch.settings['templates_synced_at']), syncError: typeof error === 'string' ? error : null };
    }
    const [w] = await tx
      .select({ wabaId: whatsappAccounts.wabaId, active: whatsappAccounts.active, at: whatsappAccounts.templatesSyncedAt, error: whatsappAccounts.templatesSyncError })
      .from(whatsappAccounts)
      .where(eq(whatsappAccounts.channelAccountId, channelId))
      .limit(1);
    return w ? { via: 'meta', active: w.active, sealed: ch.sealed, wabaId: w.wabaId, syncedAt: w.at, syncError: w.error } : null;
  }

  /** La conexión a la que se le puede pedir algo al proveedor ahora mismo, con sus credenciales; 404 si no existe, 409 si no se puede. */
  private async reachable(channelId: string): Promise<{ via: 'meta'; wabaId: string; token: string } | { via: 'zernio'; accountId: string }> {
    const t = await this.db.withTenant((tx) => this.target(tx, channelId));
    if (!t || (t.via === 'meta' && !t.active)) throw new NotFoundError();
    if (t.via === 'zernio') {
      if (!t.accountId) throw new ConflictError('CHANNEL_DISCONNECTED', DISCONNECTED);
      return { via: 'zernio', accountId: t.accountId };
    }
    const token = t.sealed ? this.vault.open(channelId, t.sealed)?.['access_token'] : undefined;
    if (!token) throw new ConflictError('CHANNEL_CREDENTIALS_UNREADABLE', UNREADABLE);
    return { via: 'meta', wabaId: t.wabaId, token };
  }

  /** Anota cómo quedó la sincronización: la conexión oficial en su cuenta; la de Zernio en los ajustes de su canal. */
  private async saveSyncState(tx: TenantTx, channelId: string, via: Target['via'], state: { syncedAt?: Date; error: string | null }): Promise<void> {
    if (via === 'meta') {
      await tx.update(whatsappAccounts).set({ ...(state.syncedAt ? { templatesSyncedAt: state.syncedAt } : {}), templatesSyncError: state.error, updatedAt: new Date() }).where(eq(whatsappAccounts.channelAccountId, channelId));
      return;
    }
    const patch = JSON.stringify({ ...(state.syncedAt ? { templates_synced_at: state.syncedAt.toISOString() } : {}), templates_sync_error: state.error });
    await tx.update(channelAccounts).set({ settings: sql`${channelAccounts.settings} || ${patch}::jsonb`, updatedAt: new Date() }).where(eq(channelAccounts.id, channelId));
  }

  /** Serializa por conexión lo que escribe sus plantillas: dos sincronizaciones, o una y una creación, se turnan. */
  private async lock(tx: TenantTx, channelId: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`templates:${channelId}`}::text || ':' || app_org()::text, 0))`);
  }

  /** Trae las plantillas de la conexión y las aplica. 404 si la conexión no existe (o la oficial está desconectada); 409 si la cuenta de Zernio no está conectada. */
  async sync(channelId: string): Promise<SyncSummary> {
    const r = await this.reachable(channelId);
    let list: readonly NormalizedTemplate[];
    const askedAt = new Date();
    try {
      list = r.via === 'meta' ? await this.provider.listTemplates({ accessToken: r.token }, r.wabaId) : await this.social.listTemplates(r.accountId);
    } catch (e) {
      const p = providerProblem(e);
      await this.db.withTenant(async (tx) => {
        await this.saveSyncState(tx, channelId, r.via, { error: p.note });
        if (r.via === 'meta' && p.code === 'invalid_token') await noteTokenRejected(tx, channelId, askedAt);
      });
      this.log.warn({ channel_id: channelId, code: p.code }, 'no se pudieron sincronizar las plantillas');
      throw p.error;
    }
    const summary = await this.apply(channelId, r.via, list);
    // Solo la conexión oficial: el adaptador necesita el token de la empresa para descargar de Meta (Zernio queda fuera por ahora)
    if (r.via === 'meta') await this.syncHeaderMedia(channelId, { accessToken: r.token }, list);
    return summary;
  }

  /**
   * Crea una plantilla y la manda a revisión de Meta (82.4a). Se valida aquí campo por campo; si el proveedor la acepta queda guardada «en revisión» de inmediato y la siguiente
   * sincronización trae lo que Meta decida. La auditoría lleva nombre, idioma y categoría, nunca el texto.
   */
  async create(channelId: string, dto: CreateTemplateDto): Promise<TemplateView> {
    const checked = validateNewTemplate(dto);
    if (!checked.ok) throw new ValidationError(checked.errors.map((e) => ({ path: e.path, code: 'invalid_template', message: e.message })));
    const t: NewTemplate = checked.value;
    const r = await this.reachable(channelId);
    const [repeated] = await this.db.withTenant((tx) =>
      tx
        .select({ id: messageTemplates.id })
        .from(messageTemplates)
        .where(and(eq(messageTemplates.channelAccountId, channelId), eq(messageTemplates.name, t.name), eq(messageTemplates.language, t.language), isNull(messageTemplates.deletedAt)))
        .limit(1),
    );
    if (repeated) throw new ConflictError('TEMPLATE_EXISTS', 'Ya hay una plantilla con ese nombre en ese idioma: usa otro nombre');
    let created: CreatedTemplate;
    try {
      created = r.via === 'meta' ? await this.provider.createTemplate({ accessToken: r.token }, r.wabaId, t) : await this.social.createTemplate(r.accountId, t);
    } catch (e) {
      const p = providerProblem(e);
      this.log.warn({ channel_id: channelId, code: p.code }, 'no se pudo crear la plantilla');
      throw p.error;
    }
    const normalized = pendingTemplate(t, created);
    return this.db.withTenant(async (tx) => {
      await this.lock(tx, channelId);
      const now = new Date();
      const values = { ...this.valuesOf(normalized), syncedAt: now, deletedAt: null, updatedAt: now };
      const [row] = await tx
        .insert(messageTemplates)
        .values({ channelAccountId: channelId, name: t.name, language: t.language, ...values })
        .onConflictDoUpdate({ target: [messageTemplates.organizationId, messageTemplates.channelAccountId, messageTemplates.name, messageTemplates.language], set: values })
        .returning();
      await writeAudit(tx, { entityType: 'message_template', entityId: row!.id, newValue: { name: t.name, language: t.language, category: t.category, channel_id: channelId } });
      return view(row!);
    });
  }

  /** Las columnas que salen de la plantilla normalizada. */
  private valuesOf(t: NormalizedTemplate) {
    const a = analyze(t);
    return {
      externalId: t.externalId,
      category: t.category,
      status: t.status,
      parameterFormat: t.parameterFormat,
      components: componentsOf(t),
      bodyText: a.bodyText,
      variables: a.variables as unknown as Array<Record<string, unknown>>,
      sendable: a.sendable,
      unsupportedReason: a.unsupportedReason,
      rejectedReason: t.rejectedReason,
    };
  }

  private apply(channelId: string, via: Target['via'], list: readonly NormalizedTemplate[]): Promise<SyncSummary> {
    return this.db.withTenant(async (tx) => {
      // Dos sincronizaciones de la misma conexión a la vez se turnan: la segunda ve lo que dejó la primera
      await this.lock(tx, channelId);
      const existing = await tx.select().from(messageTemplates).where(eq(messageTemplates.channelAccountId, channelId));
      const keyOf = (name: string, language: string): string => `${name}\u0000${language}`;
      const byKey = new Map(existing.map((r) => [keyOf(r.name, r.language), r]));
      const now = new Date();
      const seen = new Set<string>();
      let added = 0;
      let updated = 0;
      for (const t of list) {
        const key = keyOf(t.name, t.language);
        if (seen.has(key)) continue;
        seen.add(key);
        // Zernio no informa el motivo del rechazo: no se pisa el que ya se tuviera
        const before = byKey.get(key);
        const values = this.valuesOf(via === 'zernio' && t.status === 'rejected' && t.rejectedReason === null && before?.status === 'rejected' ? { ...t, rejectedReason: before.rejectedReason } : t);
        const cur = byKey.get(key);
        if (!cur) {
          await tx.insert(messageTemplates).values({ channelAccountId: channelId, name: t.name, language: t.language, ...values, syncedAt: now });
          added += 1;
          continue;
        }
        const same =
          cur.deletedAt === null &&
          cur.externalId === values.externalId &&
          cur.category === values.category &&
          cur.status === values.status &&
          cur.parameterFormat === values.parameterFormat &&
          cur.sendable === values.sendable &&
          cur.unsupportedReason === values.unsupportedReason &&
          cur.rejectedReason === values.rejectedReason &&
          cur.bodyText === values.bodyText &&
          stable(cur.components) === stable(values.components) &&
          stable(cur.variables) === stable(values.variables);
        if (same) continue;
        await tx.update(messageTemplates).set({ ...values, deletedAt: null, syncedAt: now, updatedAt: now }).where(eq(messageTemplates.id, cur.id));
        updated += 1;
      }
      let removed = 0;
      for (const r of existing) {
        if (r.deletedAt !== null || seen.has(keyOf(r.name, r.language))) continue;
        await tx.update(messageTemplates).set({ deletedAt: now, updatedAt: now }).where(eq(messageTemplates.id, r.id));
        removed += 1;
      }
      await this.saveSyncState(tx, channelId, via, { syncedAt: now, error: null });
      if (via === 'meta') await noteTokenAccepted(tx, channelId);
      return { synced_at: now.toISOString(), total: seen.size, added, updated, removed };
    });
  }

  /**
   * Trae, SOLO de la conexión oficial de Meta, el archivo de ejemplo del encabezado de las plantillas con imagen, video o documento que Meta ya aprobó, y lo deja como archivo por
   * defecto de la biblioteca (enmienda ADR-86, Tres mejoras · Parte 3): así nadie tiene que volver a subir lo mismo que ya subió al crear la plantilla en Meta. Corre DESPUÉS de `apply()`
   * y FUERA de su transacción (cada intento es una llamada de red); Zernio queda fuera por ahora (su API no da esta dirección con el token de la empresa). Un fallo nunca interrumpe la
   * sincronización, y se intenta como máximo UNA vez por plantilla (`header_media_auto_synced_at`), para no deshacer después lo que decida el administrador (`setDefaultMedia`,
   * `clearDefaultMedia`); si falla (o Meta aún no da la dirección), se vuelve a intentar en la siguiente sincronización.
   */
  private async syncHeaderMedia(channelId: string, credentials: WhatsAppCredentials, list: readonly NormalizedTemplate[]): Promise<void> {
    const pending = await this.db.withTenant(async (tx) => {
      const rows = await tx
        .select({ id: messageTemplates.id, name: messageTemplates.name, language: messageTemplates.language })
        .from(messageTemplates)
        .where(and(eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt), isNull(messageTemplates.headerMediaAutoSyncedAt)));
      if (rows.length === 0) return [];
      const already = await this.defaultsOf(tx, rows.map((r) => r.id));
      // Ya tienen un archivo por defecto (lo puso una persona antes de que esto corriera, o una sincronización anterior que no llegó a anotarlo): se dan por resueltas, sin tocarlo
      const resolved = rows.filter((r) => already.has(r.id)).map((r) => r.id);
      if (resolved.length > 0) await tx.update(messageTemplates).set({ headerMediaAutoSyncedAt: new Date() }).where(inArray(messageTemplates.id, resolved));
      return rows.filter((r) => !already.has(r.id));
    });
    for (const row of pending) {
      const t = list.find((x) => x.name === row.name && x.language === row.language);
      const format = t ? headerMediaOf(t) : null;
      const url = format !== null ? (t!.header?.mediaExampleUrl ?? null) : null;
      if (format === null || url === null) continue; // sin archivo en el encabezado, o Meta todavía no da la dirección: se vuelve a mirar en la próxima sincronización
      try {
        const file = await this.provider.downloadTemplateHeaderExample(credentials, url, MAX_BYTES[format]);
        const asset = await this.library.createFromSync(
          { bytes: file.bytes, contentType: file.mimeType ?? undefined, filename: null },
          { name: `${row.name} (ejemplo de Meta)`, description: 'Archivo de ejemplo que esta plantilla ya tenía en Meta: se trajo solo, sin que nadie lo subiera.' },
        );
        if (checkHeaderFile(format, { kind: asset.kind, mimeType: asset.mime_type })) {
          this.log.warn({ channel_id: channelId, template: row.name }, 'el archivo de ejemplo de Meta no sirve para el encabezado de esta plantilla');
          continue;
        }
        await this.db.withTenant(async (tx) => {
          await this.lock(tx, channelId);
          const [still] = await tx.select({ id: messageTemplates.id }).from(messageTemplates).where(and(eq(messageTemplates.id, row.id), isNull(messageTemplates.headerMediaAutoSyncedAt))).limit(1);
          if (!still) return; // otra pasada (o una persona) ya lo resolvió entretanto: no se pisa
          const already = (await this.defaultsOf(tx, [row.id])).get(row.id);
          if (!already) {
            await tx.insert(messageTemplateMedia).values({ templateId: row.id, assetId: asset.id, format, source: 'meta_sync' });
            await writeAudit(tx, { entityType: 'message_template', entityId: row.id, field: 'default_media', oldValue: null, newValue: { asset_id: asset.id, format, source: 'meta_sync' }, source: 'meta' });
          }
          await tx.update(messageTemplates).set({ headerMediaAutoSyncedAt: new Date() }).where(eq(messageTemplates.id, row.id));
        });
      } catch (e) {
        this.log.warn({ channel_id: channelId, template: row.name, err: e instanceof Error ? e.message : String(e) }, 'no se pudo sincronizar el archivo de ejemplo de una plantilla desde Meta');
      }
    }
  }

  /** Las plantillas vigentes de una conexión (enviables primero), con el estado de la última sincronización. 404 si la conexión no existe. */
  async list(channelId: string): Promise<TemplateList> {
    return this.db.withTenant(async (tx) => {
      const t = await this.target(tx, channelId);
      if (!t) throw new NotFoundError();
      const rows = await tx
        .select()
        .from(messageTemplates)
        .where(and(eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt)))
        .orderBy(sql`${messageTemplates.sendable} DESC`, asc(messageTemplates.name), asc(messageTemplates.language));
      const defaults = await this.defaultsOf(tx, rows.map((r) => r.id));
      return { items: rows.map((r) => view(r, defaults.get(r.id) ?? null)), synced_at: t.syncedAt?.toISOString() ?? null, sync_error: t.syncError };
    });
  }

  /**
   * Lo que ve el selector de una conversación: las plantillas de SU conexión. Si lo último sincronizado tiene más de 10 minutos (o nunca se sincronizó) vuelve a
   * consultar a Meta antes; si Meta falla se muestra lo que ya hay (el aviso queda en `sync_error`).
   */
  async forChannel(channelId: string): Promise<TemplateList> {
    const at = await this.db.withTenant(async (tx) => (await this.target(tx, channelId))?.syncedAt ?? null);
    if (at === null || Date.now() - at.getTime() > STALE_MS) {
      try {
        await this.sync(channelId);
      } catch {
        /* mejor esfuerzo: ya quedó anotado en la conexión y se muestra lo que hay */
      }
    }
    return this.list(channelId);
  }

  /** La plantilla vigente y enviable de ESA conexión; 404 si no existe (o es de otra conexión), 409 si ya no se puede enviar. */
  async getSendable(tx: TenantTx, channelId: string, templateId: string): Promise<Row> {
    const [row] = await tx.select().from(messageTemplates).where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt))).limit(1);
    if (!row) throw new NotFoundError();
    if (!row.sendable) throw new ConflictError('TEMPLATE_NOT_AVAILABLE', row.unsupportedReason ?? 'Esta plantilla no se puede enviar');
    return row;
  }

  /**
   * La plantilla vigente de ESA conexión que se puede enviar desde una conversación del Inbox, con o sin archivo en el encabezado (ADR-86). 404 si no existe, 409 si ya no se puede enviar. Es la
   * que usa el Inbox; campañas, automatizaciones, formularios y citas siguen con `getSendable`, que NO deja pasar las plantillas con archivo.
   */
  async getInboxSendable(tx: TenantTx, channelId: string, templateId: string): Promise<Row> {
    const [row] = await tx.select().from(messageTemplates).where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt))).limit(1);
    if (!row) throw new NotFoundError();
    const a = analyze(fromRow(row));
    if (!a.inboxSendable) throw new ConflictError('TEMPLATE_NOT_AVAILABLE', a.inboxUnsupportedReason ?? 'Esta plantilla no se puede enviar');
    return row;
  }

  /** El archivo que pide el encabezado de la plantilla; null si no lleva. */
  headerMediaOf(row: Row): HeaderMedia | null {
    return headerMediaOf(fromRow(row));
  }

  /** Los archivos por defecto de varias plantillas (solo los vigentes: de la biblioteca, sin archivar y del formato que hoy pide el encabezado). */
  private async defaultsOf(tx: TenantTx, ids: readonly string[]): Promise<Map<string, NonNullable<DefaultMedia>>> {
    const out = new Map<string, NonNullable<DefaultMedia>>();
    if (ids.length === 0) return out;
    const rows = await tx
      .select({ templateId: messageTemplateMedia.templateId, assetId: messageTemplateMedia.assetId, format: messageTemplateMedia.format, name: mediaAssets.name })
      .from(messageTemplateMedia)
      .innerJoin(mediaAssets, and(eq(mediaAssets.organizationId, messageTemplateMedia.organizationId), eq(mediaAssets.id, messageTemplateMedia.assetId)))
      .where(and(inArray(messageTemplateMedia.templateId, [...ids]), eq(mediaAssets.state, 'ready')));
    for (const r of rows) out.set(r.templateId, { asset_id: r.assetId, name: r.name, format: r.format as HeaderMedia });
    return out;
  }

  /** El archivo por defecto vigente de una plantilla (dentro de la transacción de quien llama); null si no hay o ya no sirve. */
  async defaultMediaOf(tx: TenantTx, row: Row): Promise<NonNullable<DefaultMedia> | null> {
    const format = headerMediaOf(fromRow(row));
    if (format === null) return null;
    const d = (await this.defaultsOf(tx, [row.id])).get(row.id) ?? null;
    return d !== null && d.format === format ? d : null;
  }

  /**
   * Elige el archivo por defecto de una plantilla con imagen, video o documento en el encabezado (ADR-86): uno de la biblioteca, vigente, del tipo que pide el encabezado (imagen JPEG o PNG,
   * video MP4 o 3GPP, documento PDF) y marcado para asesores (si no, un asesor no podría enviarlo). Reemplaza al anterior. La auditoría lleva ids, nunca nombres.
   */
  async setDefaultMedia(channelId: string, templateId: string, assetId: string): Promise<TemplateView> {
    return this.db.withTenant(async (tx) => {
      await this.lock(tx, channelId);
      const [row] = await tx.select().from(messageTemplates).where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt))).limit(1);
      if (!row) throw new NotFoundError();
      const format = headerMediaOf(fromRow(row));
      if (format === null) throw new ConflictError('TEMPLATE_NO_MEDIA_HEADER', 'Esta plantilla no lleva imagen, video ni documento en el encabezado');
      const [asset] = await tx.select().from(mediaAssets).where(eq(mediaAssets.id, assetId)).limit(1);
      if (!asset) throw new NotFoundError();
      if (asset.state !== 'ready') throw new ConflictError('LIBRARY_ASSET_ARCHIVED', 'Ese archivo está archivado');
      const problem = checkHeaderFile(format, { kind: asset.kind, mimeType: asset.mimeType });
      if (problem) throw new ConflictError('TEMPLATE_MEDIA_MISMATCH', problem);
      if (!asset.usableByAdvisors) throw new ConflictError('LIBRARY_ASSET_NOT_FOR_ADVISORS', 'Ese archivo no está marcado para asesores: los asesores no podrían enviarlo. Márcalo en la biblioteca o elige otro');
      const before = await this.defaultsOf(tx, [templateId]);
      await tx.delete(messageTemplateMedia).where(eq(messageTemplateMedia.templateId, templateId));
      await tx.insert(messageTemplateMedia).values({ templateId, assetId, format });
      await writeAudit(tx, { entityType: 'message_template', entityId: templateId, field: 'default_media', oldValue: before.get(templateId) ? { asset_id: before.get(templateId)!.asset_id } : null, newValue: { asset_id: assetId, format } });
      return view(row, { asset_id: assetId, name: asset.name, format });
    });
  }

  /** Quita el archivo por defecto (quien envía deberá elegir uno). Repetirlo no falla. */
  async clearDefaultMedia(channelId: string, templateId: string): Promise<TemplateView> {
    return this.db.withTenant(async (tx) => {
      await this.lock(tx, channelId);
      const [row] = await tx.select().from(messageTemplates).where(and(eq(messageTemplates.id, templateId), eq(messageTemplates.channelAccountId, channelId), isNull(messageTemplates.deletedAt))).limit(1);
      if (!row) throw new NotFoundError();
      const removed = await tx.delete(messageTemplateMedia).where(eq(messageTemplateMedia.templateId, templateId)).returning({ assetId: messageTemplateMedia.assetId });
      if (removed.length > 0) await writeAudit(tx, { entityType: 'message_template', entityId: templateId, field: 'default_media', oldValue: { asset_id: removed[0]!.assetId }, newValue: null });
      return view(row, null);
    });
  }

  /** Los ids de las variables que pide la plantilla (`body:1`, `button:0:1`…), para comprobar de antemano lo que una campaña promete llenar. */
  variableIds(row: Row): string[] {
    return variablesOf(fromRow(row)).map((v) => v.id);
  }

  /** Valida los valores contra la plantilla y arma el texto y los datos de envío; 400 con el campo que falla. */
  prepare(row: Row, params: Readonly<Record<string, string>>): Prepared {
    const t = fromRow(row);
    const result = prepare(t, variablesOf(t), params);
    if (!result.ok) throw new ValidationError(result.errors.map((e) => ({ path: e.path, code: 'invalid_param', message: e.message })));
    return result.value;
  }

  /** Las conexiones de WhatsApp que pueden tener plantillas (oficiales y por Zernio), para el panel de plantillas. */
  async channels(): Promise<{ items: TemplateChannel[] }> {
    return this.db.withTenant(async (tx) => {
      const meta = await tx
        .select({ id: channelAccounts.id, name: channelAccounts.name, status: channelAccounts.status, active: whatsappAccounts.active, detail: whatsappAccounts.displayPhone, at: whatsappAccounts.templatesSyncedAt, error: whatsappAccounts.templatesSyncError })
        .from(channelAccounts)
        .innerJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
        .where(isNull(channelAccounts.deletedAt));
      const social = await tx
        .select({ id: channelAccounts.id, name: channelAccounts.name, status: channelAccounts.status, settings: channelAccounts.settings, account: socialAccounts.status, detail: socialAccounts.username })
        .from(channelAccounts)
        .leftJoin(socialAccounts, and(eq(socialAccounts.organizationId, channelAccounts.organizationId), eq(socialAccounts.channelAccountId, channelAccounts.id)))
        .where(and(eq(channelAccounts.provider, SOCIAL_CHANNEL_PROVIDER), isNull(channelAccounts.deletedAt), sql`${channelAccounts.settings}->>'platform' = 'whatsapp'`));
      const items: TemplateChannel[] = [
        ...meta.map((c) => ({ id: c.id, name: c.name, via: 'meta' as const, detail: c.detail, connected: c.status === 'active' && c.active, synced_at: c.at?.toISOString() ?? null, sync_error: c.error })),
        ...social.map((c) => {
          const error = c.settings['templates_sync_error'];
          return { id: c.id, name: c.name, via: 'zernio' as const, detail: c.detail, connected: c.status === 'active' && c.account === 'connected', synced_at: dateOf(c.settings['templates_synced_at'])?.toISOString() ?? null, sync_error: typeof error === 'string' ? error : null };
        }),
      ];
      return { items: items.sort((x, y) => Number(y.connected) - Number(x.connected) || x.name.localeCompare(y.name, 'es')) };
    });
  }

  /**
   * Para la tarea periódica: sincroniza las conexiones activas de la empresa del contexto (oficiales con credenciales y WhatsApp por Zernio conectado), cada una por separado (una que
   * falla no frena a las demás). Devuelve cuántas se sincronizaron.
   */
  async syncActive(): Promise<number> {
    const channels = await this.db.withTenant(async (tx) => {
      const meta = await tx
        .select({ id: channelAccounts.id })
        .from(channelAccounts)
        .innerJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
        .where(and(isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'), eq(whatsappAccounts.active, true), sql`${channelAccounts.credentialsSealed} IS NOT NULL`));
      const social = await tx
        .select({ id: channelAccounts.id })
        .from(channelAccounts)
        .innerJoin(socialAccounts, and(eq(socialAccounts.organizationId, channelAccounts.organizationId), eq(socialAccounts.channelAccountId, channelAccounts.id)))
        .where(and(eq(channelAccounts.provider, SOCIAL_CHANNEL_PROVIDER), isNull(channelAccounts.deletedAt), eq(channelAccounts.status, 'active'), eq(socialAccounts.status, 'connected'), sql`${channelAccounts.settings}->>'platform' = 'whatsapp'`));
      return [...meta, ...social];
    });
    let done = 0;
    for (const c of channels) {
      try {
        await this.sync(c.id);
        done += 1;
      } catch {
        /* queda anotado en la conexión; se reintenta en la siguiente pasada */
      }
    }
    return done;
  }
}
