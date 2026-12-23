import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@sales-smart/shared';
import { and, asc, count, desc, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import { channelAccounts, Database, metaBranches, metaEvents, metaSettings, queues, socialAccounts, whatsappAccounts, type TenantTx } from '../../db';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../../errors';
import { TenantContext } from '../../tenant';
import { writeAudit } from '../audit';
import { CAPI_PROVIDER, CapiSendError, type CapiCredentials, type CapiProvider } from './capi.ports';
import { effectiveBranch } from './meta-routing';
import type { ConnectionMessagingDto, CreateBranchDto, UpdateBranchDto } from './meta-branches.dto';
import { MetaSettingsService } from './meta-settings.service';

export const MAX_BRANCHES = 20;
const AUDIT = 'meta_branch';
/** Proveedores por los que puede entrar un clic de anuncio a WhatsApp. Zernio solo cuando la cuenta es de WhatsApp. */
const MESSAGING_PROVIDERS = ['meta_cloud', 'evolution', 'waha', 'zernio'];

export interface BranchView {
  id: string;
  name: string;
  is_default: boolean;
  status: 'active' | 'inactive';
  dataset_id: string | null;
  token_last4: string | null;
  test_event_code: string | null;
  last_error: string | null;
  last_check_at: string | null;
  /** Último evento de esta sucursal que Meta confirmó haber recibido. */
  last_event_at: string | null;
  /** Departamentos cuyo pixel es el de esta sucursal (en la por omisión, también los que no tienen ninguna asignada). */
  departments: number;
  /** Eventos esperando, bloqueados o fallidos de esta sucursal. */
  events: { pending: number; attention: number };
}

export interface ConnectionMessagingView {
  id: string;
  name: string;
  provider: string;
  status: string;
  /** Con el token de qué sucursal manda (la por omisión si no tiene ninguna asignada). */
  branch_id: string | null;
  /** La cuenta de WhatsApp Business: la oficial la trae la conexión; las demás la escribe el administrador. */
  waba_id: string | null;
  waba_editable: boolean;
  /** Si es null, sus eventos de chat usan la mensajería de la empresa. */
  messaging_dataset_id: string | null;
  error: string | null;
  checked_at: string | null;
}

export interface BranchesView {
  /** Sin la conexión de la empresa guardada no hay sucursales todavía. */
  configured: boolean;
  available: boolean;
  branches: BranchView[];
  connections: ConnectionMessagingView[];
  departments: Array<{ id: string; name: string; branch_id: string | null }>;
}

export interface BranchTestResult {
  ok: boolean;
  checks: Array<{ label: string; ok: boolean; detail: string | null }>;
}

type BranchRow = typeof metaBranches.$inferSelect;
interface ConnectionRow {
  id: string;
  name: string;
  provider: string;
  status: string;
  branchId: string | null;
  manualWaba: string | null;
  officialWaba: string | null;
  messagingDatasetId: string | null;
  error: string | null;
  checkedAt: Date | null;
}

const unavailable = (): ServiceUnavailableError => new ServiceUnavailableError('META_UNAVAILABLE', 'Por ahora no se puede conectar con Meta: el servidor no tiene configurado el cifrado de credenciales o el envío a Meta. Avisa a soporte');
const rejected = (path: string, message: string): ValidationError => new ValidationError([{ path, code: 'rejected', message }]);
const isUnique = (e: unknown): boolean => ((e as { code?: string; cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === '23505';

/**
 * Sucursales de la API de Conversiones (ADR-90, fase 3): cada una con su pixel y su token, qué departamentos usan ese pixel y qué número manda su mensajería a qué cuenta. La sucursal «Por omisión»
 * es la conexión de la empresa (`meta_settings`): su pixel y su token se cambian allí; aquí solo su nombre. El token nunca se devuelve ni se registra. La empresa sale SIEMPRE de TenantContext.
 */
@Injectable()
export class MetaBranchesService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CAPI_PROVIDER) private readonly provider: CapiProvider,
    @Inject(MetaSettingsService) private readonly settings: MetaSettingsService,
  ) {}

  // ------------------------------------------------------------------ lectura

  async view(): Promise<BranchesView> {
    return this.db.withTenant(async (tx) => {
      const [company] = await tx.select({ id: metaSettings.id, lastError: metaSettings.lastError, lastCheckAt: metaSettings.lastCheckAt }).from(metaSettings).limit(1);
      const branches = await tx.select().from(metaBranches).orderBy(desc(metaBranches.isDefault), asc(metaBranches.createdAt), asc(metaBranches.id));
      const departments = await tx.select({ id: queues.id, name: queues.name, branchId: queues.metaBranchId }).from(queues).where(isNull(queues.deletedAt)).orderBy(asc(sql`lower(${queues.name})`));
      const connections = await this.connections(tx);
      const counts = await tx.select({ branchId: metaEvents.branchId, status: metaEvents.status, n: count() }).from(metaEvents).where(inArray(metaEvents.status, ['pending', 'blocked', 'failed'])).groupBy(metaEvents.branchId, metaEvents.status);
      const accepted = await tx.select({ branchId: metaEvents.branchId, at: max(metaEvents.sentAt) }).from(metaEvents).where(eq(metaEvents.status, 'sent')).groupBy(metaEvents.branchId);
      const fallback = branches.find((b) => b.isDefault)?.id ?? null;
      return {
        configured: !!company,
        available: this.settings.available,
        branches: branches.map((b): BranchView => {
          // Un evento sin sucursal anotada todavía (aún no se intentó enviar) cuenta en la por omisión
          const mine = counts.filter((c) => (c.branchId ?? fallback) === b.id);
          // La por omisión ES la conexión de la empresa: su último error y comprobación viven allí
          const health = b.isDefault && company ? company : b;
          return {
            id: b.id,
            name: b.name,
            is_default: b.isDefault,
            status: b.status as BranchView['status'],
            dataset_id: b.datasetId,
            token_last4: b.tokenLast4,
            test_event_code: b.testEventCode,
            last_error: health.lastError,
            last_check_at: health.lastCheckAt?.toISOString() ?? null,
            last_event_at: accepted.filter((a) => (a.branchId ?? fallback) === b.id && a.at).map((a) => a.at!.toISOString()).sort().at(-1) ?? null,
            departments: departments.filter((d) => effectiveBranch(d.branchId, branches)?.id === b.id).length,
            events: { pending: mine.filter((c) => c.status === 'pending').reduce((a, c) => a + c.n, 0), attention: mine.filter((c) => c.status !== 'pending').reduce((a, c) => a + c.n, 0) },
          };
        }),
        connections: connections.map((c): ConnectionMessagingView => ({
          id: c.id,
          name: c.name,
          provider: c.provider,
          status: c.status,
          branch_id: effectiveBranch(c.branchId, branches)?.id ?? null,
          waba_id: c.officialWaba ?? c.manualWaba,
          waba_editable: c.provider !== 'meta_cloud',
          messaging_dataset_id: c.messagingDatasetId,
          error: c.error,
          checked_at: c.checkedAt?.toISOString() ?? null,
        })),
        departments: departments.map((d) => ({ id: d.id, name: d.name, branch_id: effectiveBranch(d.branchId, branches)?.id ?? null })),
      };
    });
  }

  /** Las conexiones vivas por las que puede entrar un clic a WhatsApp, con su mensajería. */
  private async connections(tx: TenantTx, id?: string): Promise<ConnectionRow[]> {
    return tx
      .select({ id: channelAccounts.id, name: channelAccounts.name, provider: channelAccounts.provider, status: channelAccounts.status, branchId: channelAccounts.metaBranchId, manualWaba: channelAccounts.metaWabaId, officialWaba: whatsappAccounts.wabaId, messagingDatasetId: channelAccounts.metaMessagingDatasetId, error: channelAccounts.metaMessagingError, checkedAt: channelAccounts.metaMessagingCheckedAt })
      .from(channelAccounts)
      .leftJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
      .leftJoin(socialAccounts, and(eq(socialAccounts.organizationId, channelAccounts.organizationId), eq(socialAccounts.channelAccountId, channelAccounts.id)))
      .where(and(isNull(channelAccounts.deletedAt), inArray(channelAccounts.provider, MESSAGING_PROVIDERS), sql`(${channelAccounts.provider} <> 'zernio' OR ${socialAccounts.platform} = 'whatsapp')`, id ? eq(channelAccounts.id, id) : undefined))
      .orderBy(asc(sql`lower(${channelAccounts.name})`), asc(channelAccounts.id));
  }

  // ------------------------------------------------------------------ sucursales

  async create(input: CreateBranchDto): Promise<BranchesView> {
    if (!this.settings.available) throw unavailable();
    const org = TenantContext.current().organizationId;
    const userId = TenantContext.current().userId ?? null;
    await this.db.withTenant(async (tx) => this.assertCanCreate(tx));
    await this.verify({ datasetId: input.dataset_id, accessToken: input.access_token, testEventCode: input.test_event_code }, 'access_token');
    const id = uuidv7();
    const sealed = this.settings.sealBranch(org, id, input.access_token);
    const now = new Date();
    try {
      await this.db.withTenant(async (tx) => {
        await this.assertCanCreate(tx);
        await tx.insert(metaBranches).values({ id, name: input.name, datasetId: input.dataset_id, credentialsSealed: sealed.sealed, keyVersion: sealed.keyVersion, tokenLast4: input.access_token.slice(-4), testEventCode: input.test_event_code ?? null, lastCheckAt: now, createdBy: userId });
        await writeAudit(tx, { entityType: AUDIT, entityId: id, newValue: { name: input.name, dataset_id: input.dataset_id }, source: 'manual' });
      });
    } catch (e) {
      if (isUnique(e)) throw new ConflictError('BRANCH_NAME_TAKEN', 'Ya hay una sucursal con ese nombre');
      throw e;
    }
    return this.view();
  }

  private async assertCanCreate(tx: TenantTx): Promise<void> {
    const [company] = await tx.select({ id: metaSettings.id }).from(metaSettings).limit(1);
    if (!company) throw new ConflictError('META_NOT_CONFIGURED', 'Primero guarda el pixel y el token de la empresa: esa es la sucursal por omisión');
    const [n] = await tx.select({ n: count() }).from(metaBranches);
    if ((n?.n ?? 0) >= MAX_BRANCHES) throw new ConflictError('BRANCH_LIMIT', `No se pueden crear más de ${MAX_BRANCHES} sucursales`);
  }

  async update(id: string, input: UpdateBranchDto): Promise<BranchesView> {
    const org = TenantContext.current().organizationId;
    const current = await this.db.withTenant((tx) => this.branch(tx, id));
    const changesPixel = input.dataset_id !== undefined || input.access_token !== undefined || input.test_event_code !== undefined || input.status !== undefined;
    if (current.isDefault && changesPixel) throw new ConflictError('DEFAULT_BRANCH', 'El pixel y el token de la sucursal por omisión son los de la conexión de la empresa: cámbialos allí');
    const nextDataset = input.dataset_id ?? current.datasetId;
    if (input.dataset_id !== undefined && input.dataset_id !== current.datasetId && !input.access_token) throw new ValidationError([{ path: 'access_token', code: 'required', message: 'Al cambiar de dataset hay que pegar también su token' }]);
    let sealed: { sealed: string; keyVersion: number } | null = null;
    if (input.access_token) {
      if (!this.settings.available) throw unavailable();
      await this.verify({ datasetId: nextDataset!, accessToken: input.access_token, testEventCode: input.test_event_code }, 'access_token');
      sealed = this.settings.sealBranch(org, id, input.access_token);
    }
    const now = new Date();
    try {
      await this.db.withTenant(async (tx) => {
        const cur = await this.branch(tx, id, true);
        const values = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.dataset_id !== undefined ? { datasetId: input.dataset_id } : {}),
          ...(input.test_event_code !== undefined ? { testEventCode: input.test_event_code } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(sealed ? { credentialsSealed: sealed.sealed, keyVersion: sealed.keyVersion, tokenLast4: input.access_token!.slice(-4), legacyAad: false, lastError: null, lastCheckAt: now } : {}),
          updatedAt: now,
        };
        await tx.update(metaBranches).set(values).where(eq(metaBranches.id, id));
        const changes: Array<[string, unknown, unknown]> = [
          ['name', cur.name, input.name],
          ['dataset_id', cur.datasetId, input.dataset_id],
          ['test_event_code', cur.testEventCode, input.test_event_code],
          ['status', cur.status, input.status],
        ];
        for (const [field, before, after] of changes) if (after !== undefined && before !== after) await writeAudit(tx, { entityType: AUDIT, entityId: id, field, oldValue: before, newValue: after, source: 'manual' });
        if (sealed) await writeAudit(tx, { entityType: AUDIT, entityId: id, field: 'access_token', source: 'manual' });
      });
    } catch (e) {
      if (isUnique(e)) throw new ConflictError('BRANCH_NAME_TAKEN', 'Ya hay una sucursal con ese nombre');
      throw e;
    }
    return this.view();
  }

  private async branch(tx: TenantTx, id: string, lock = false): Promise<BranchRow> {
    const q = tx.select().from(metaBranches).where(eq(metaBranches.id, id)).limit(1);
    const [row] = await (lock ? q.for('update') : q);
    if (!row) throw new NotFoundError();
    return row;
  }

  /** Token con el que se habla con Meta en nombre de una sucursal: la por omisión usa el de la empresa. */
  private async tokenOf(tx: TenantTx, branch: BranchRow | null): Promise<CapiCredentials> {
    const company = await this.settings.credentials(tx);
    if (!company) throw new ConflictError('META_DISABLED', 'La conexión con Meta está apagada o sus credenciales no se pueden leer: guárdalas de nuevo');
    if (!branch || branch.isDefault) return company;
    const accessToken = this.settings.openBranch(branch);
    if (!accessToken || !branch.datasetId) throw new ConflictError('BRANCH_WITHOUT_CREDENTIALS', 'Esta sucursal no tiene un token que se pueda leer: guárdalo de nuevo');
    return { datasetId: branch.datasetId, accessToken, testEventCode: branch.testEventCode };
  }

  /** «Probar»: el pixel de la sucursal y el dataset de mensajes de cada número que manda con su token. Un fallo de uno no impide comprobar los demás. */
  async test(id: string): Promise<BranchTestResult> {
    if (!this.settings.available) throw unavailable();
    const data = await this.db.withTenant(async (tx) => {
      const branch = await this.branch(tx, id);
      const branches = await tx.select().from(metaBranches);
      const creds = await this.tokenOf(tx, branch);
      const company = branch.isDefault ? await this.settings.credentials(tx) : null;
      const connections = (await this.connections(tx)).filter((c) => c.messagingDatasetId && effectiveBranch(c.branchId, branches)?.id === id);
      return { branch, creds, company, connections };
    });
    const checks: BranchTestResult['checks'] = [];
    const check = async (label: string, datasetId: string): Promise<string | null> => {
      try {
        const { name } = await this.provider.verify({ ...data.creds, datasetId });
        checks.push({ label, ok: true, detail: name });
        return null;
      } catch (e) {
        const message = (e instanceof CapiSendError ? e.message : 'No se pudo comprobar la conexión con Meta').slice(0, 300);
        checks.push({ label, ok: false, detail: message });
        return message;
      }
    };
    const pixelError = await check('Pixel', data.creds.datasetId);
    const companyMessaging = data.company?.messagingDatasetId ?? null;
    const companyError = companyMessaging ? await check('Mensajería de la empresa', companyMessaging) : null;
    const results: Array<{ id: string; error: string | null }> = [];
    for (const c of data.connections) results.push({ id: c.id, error: await check(c.name, c.messagingDatasetId!) });
    const now = new Date();
    await this.db.withTenant(async (tx) => {
      const error = pixelError ?? companyError;
      await tx.update(metaBranches).set({ lastError: error, lastCheckAt: now, updatedAt: now }).where(eq(metaBranches.id, id));
      if (data.branch.isDefault) await tx.update(metaSettings).set({ lastError: error, lastCheckAt: now, updatedAt: now });
      for (const r of results) await tx.update(channelAccounts).set({ metaMessagingError: r.error, metaMessagingCheckedAt: now }).where(eq(channelAccounts.id, r.id));
    });
    return { ok: checks.every((c) => c.ok), checks };
  }

  // ------------------------------------------------------------------ departamentos y conexiones

  /** El pixel de un departamento. La sucursal por omisión se guarda como «sin asignar», para que siga a la que sea la por omisión. */
  async assignDepartment(queueId: string, branchId: string | null): Promise<BranchesView> {
    await this.db.withTenant(async (tx) => {
      const [q] = await tx.select({ id: queues.id, branchId: queues.metaBranchId }).from(queues).where(and(eq(queues.id, queueId), isNull(queues.deletedAt))).for('update').limit(1);
      if (!q) throw new NotFoundError();
      const next = await this.assignable(tx, branchId);
      if (next === q.branchId) return;
      await tx.update(queues).set({ metaBranchId: next }).where(eq(queues.id, queueId));
      await writeAudit(tx, { entityType: 'queue', entityId: queueId, field: 'meta_branch_id', oldValue: q.branchId, newValue: next, source: 'manual' });
    });
    return this.view();
  }

  private async assignable(tx: TenantTx, branchId: string | null): Promise<string | null> {
    if (!branchId) return null;
    const branch = await this.branch(tx, branchId);
    if (branch.status !== 'active') throw new ConflictError('BRANCH_INACTIVE', 'Esa sucursal está desactivada');
    return branch.isDefault ? null : branch.id;
  }

  /**
   * La mensajería de un número: su sucursal (con qué token), su cuenta de WhatsApp Business y el dataset de mensajes de esa cuenta. Si no se pega el dataset, se le pide a Meta
   * (uno por cuenta: pedirlo otra vez devuelve el mismo). Si Meta lo rechaza, no se guarda nada.
   */
  async setMessaging(channelId: string, input: ConnectionMessagingDto): Promise<BranchesView> {
    if (!this.settings.available) throw unavailable();
    const data = await this.db.withTenant(async (tx) => {
      const [c] = await this.connections(tx, channelId);
      if (!c) throw new NotFoundError();
      const branchId = await this.assignable(tx, input.branch_id);
      const creds = await this.tokenOf(tx, branchId ? await this.branch(tx, branchId) : null);
      return { c, branchId, creds };
    });
    const official = data.c.provider === 'meta_cloud';
    if (official && input.waba_id && input.waba_id !== data.c.officialWaba) throw rejected('waba_id', 'La cuenta de una conexión oficial es la que trae la conexión');
    const waba = official ? data.c.officialWaba : (input.waba_id ?? data.c.manualWaba);
    if (!waba) throw new ValidationError([{ path: 'waba_id', code: 'required', message: 'Escribe el identificador de la cuenta de WhatsApp Business de este número' }]);
    let datasetId: string;
    try {
      if (input.messaging_dataset_id) {
        await this.provider.verify({ ...data.creds, datasetId: input.messaging_dataset_id });
        datasetId = input.messaging_dataset_id;
      } else {
        datasetId = (await this.provider.ensureMessagingDataset(waba, data.creds)).datasetId;
      }
    } catch (e) {
      throw this.asUserError(e, input.messaging_dataset_id ? 'messaging_dataset_id' : 'waba_id');
    }
    const now = new Date();
    await this.db.withTenant(async (tx) => {
      await tx.update(channelAccounts).set({ metaBranchId: data.branchId, metaWabaId: official ? null : waba, metaMessagingDatasetId: datasetId, metaMessagingError: null, metaMessagingCheckedAt: now }).where(eq(channelAccounts.id, channelId));
      await writeAudit(tx, { entityType: 'channel', entityId: channelId, field: 'meta_messaging', oldValue: { branch_id: data.c.branchId, waba_id: data.c.manualWaba, messaging_dataset_id: data.c.messagingDatasetId }, newValue: { branch_id: data.branchId, waba_id: official ? null : waba, messaging_dataset_id: datasetId }, source: 'manual' });
    });
    return this.view();
  }

  /** Deja el número sin mensajería propia: vuelve a usar la de la empresa. */
  async clearMessaging(channelId: string): Promise<BranchesView> {
    await this.db.withTenant(async (tx) => {
      const [c] = await this.connections(tx, channelId);
      if (!c) throw new NotFoundError();
      await tx.update(channelAccounts).set({ metaBranchId: null, metaWabaId: null, metaMessagingDatasetId: null, metaMessagingError: null, metaMessagingCheckedAt: null }).where(eq(channelAccounts.id, channelId));
      await writeAudit(tx, { entityType: 'channel', entityId: channelId, field: 'meta_messaging', oldValue: { branch_id: c.branchId, waba_id: c.manualWaba, messaging_dataset_id: c.messagingDatasetId }, newValue: null, source: 'manual' });
    });
    return this.view();
  }

  // ------------------------------------------------------------------ internos

  private async verify(creds: CapiCredentials, path: string): Promise<void> {
    try {
      await this.provider.verify(creds);
    } catch (e) {
      throw this.asUserError(e, path);
    }
  }

  private asUserError(e: unknown, path: string): Error {
    if (e instanceof CapiSendError && (e.credentials || !e.retryable)) return rejected(path, e.message);
    return new ServiceUnavailableError('META_UNREACHABLE', 'No se pudo contactar a Meta en este momento. Inténtalo de nuevo en unos minutos');
  }
}
