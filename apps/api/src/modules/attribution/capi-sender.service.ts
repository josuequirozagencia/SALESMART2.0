import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { channelAccounts, contacts, contactTouchEvents, conversations, Database, metaBranches, metaEvents, queues, whatsappAccounts, type TenantTx } from '../../db';
import { CAPI_PROVIDER, CapiSendError, type CapiCredentials, type CapiProvider } from './capi.ports';
import { effectiveBranch, firstUsableChannel, resolveMessaging, type ConnectionCandidate } from './meta-routing';
import { MetaSettingsService } from './meta-settings.service';

export const CAPI_BATCH = 10;
/** Cuántos pendientes se miran por pasada: los de una sucursal con las credenciales rechazadas se saltan y no deben tapar a los de las demás. */
const CANDIDATES_PER_BATCH = 5;
export const CAPI_MAX_ATTEMPTS = 5;
/** Meta no acepta eventos de hace más de 7 días: pasado ese tiempo el evento caduca en vez de reintentarse. */
export const CAPI_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** Lo que Meta no documenta para mensajería: las citas (`Schedule`) no están en su lista; se omiten hasta validarlas con una prueba. */
const MESSAGING_SKIPPED: Record<string, string> = {
  Schedule: 'Meta aún no acepta este tipo de evento por WhatsApp: pendiente de validar',
};

type EventRow = typeof metaEvents.$inferSelect;
type BranchRow = typeof metaBranches.$inferSelect;
type CompanyCredentials = NonNullable<Awaited<ReturnType<MetaSettingsService['credentials']>>>;

interface Route {
  /** `null` = no se puede enviar todavía (`hold` dice por qué). */
  target: CapiCredentials | null;
  payload: Record<string, unknown>;
  hold: string | null;
  /** Identifica el destino para no insistir con él si Meta rechaza sus credenciales. */
  key: string | null;
  branchId: string | null;
  channelId: string | null;
  queueId: string | null;
  ownConnection: boolean;
  companyToken: boolean;
}

/**
 * Envía a Meta los eventos pendientes cuya hora ya llegó, de UNA empresa (el TenantContext lo pone quien llama: el job recorre las empresas una a una).
 * `FOR UPDATE SKIP LOCKED`: varias instancias pueden correr a la vez sin enviar dos veces. Un fallo reintentable se reprograma con espera creciente; uno
 * definitivo o el intento 5 deja el evento en `failed`. Sin proveedor (`none`) no hace nada y los eventos siguen pendientes.
 * M6.4: cada empresa envía con SUS credenciales (dataset y token cifrados). Si el adaptador las necesita y la empresa no las ha configurado (o las apagó), los eventos siguen pendientes
 * —no se pierden: se envían cuando las configure, mientras no pasen de 7 días—. Si Meta rechaza las credenciales, el evento queda `blocked` (no `failed`), se anota donde corresponde
 * y se deja de intentar con los demás de ESE destino en la pasada; tras corregirlas se reintenta desde el panel.
 * ADR-90: el destino se decide al ENVIAR. Un evento de chat va a la cuenta de WhatsApp Business de la conexión por la que entró su clic (o, si no tiene, a la de la empresa); uno de la web,
 * al pixel de la sucursal de su departamento (o al de la empresa). El rechazo de una sucursal no frena a las demás.
 */
@Injectable()
export class CapiSenderService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CAPI_PROVIDER) private readonly provider: CapiProvider,
    @Inject(MetaSettingsService) private readonly settings: MetaSettingsService,
  ) {}

  get enabled(): boolean {
    return this.provider.kind !== 'none';
  }

  async runDue(now = new Date(), batch = CAPI_BATCH): Promise<number> {
    if (!this.enabled) return 0;
    return this.db.withTenant(async (tx) => {
      const creds = await this.settings.credentials(tx);
      if (this.provider.requiresCredentials && !creds) return 0;
      const credentials: CapiCredentials = creds ? { datasetId: creds.datasetId, accessToken: creds.accessToken, testEventCode: creds.testEventCode ?? null } : { datasetId: 'fake', accessToken: 'fake' };
      const branches = await tx.select().from(metaBranches);
      const due = await tx
        .select()
        .from(metaEvents)
        .where(and(eq(metaEvents.status, 'pending'), lte(metaEvents.sendAfter, now)))
        .orderBy(asc(metaEvents.sendAfter), asc(metaEvents.id))
        .limit(batch * CANDIDATES_PER_BATCH)
        .for('update', { skipLocked: true });
      /** Destinos cuyas credenciales Meta acaba de rechazar: sus demás eventos esperan sin gastar intentos. */
      const rejected = new Set<string>();
      let handled = 0;
      for (const ev of due) {
        if (handled >= batch) break;
        const attempts = ev.attempts + 1;
        // Meta cuenta la antigüedad desde la hora del HECHO (`event_time`), no desde que lo encolamos (v20: los clics recuperados llevan su hora real)
        const happenedAt = Number(ev.payload['event_time'] ?? 0) * 1000;
        if (now.getTime() - ev.createdAt.getTime() > CAPI_MAX_AGE_MS || (happenedAt > 0 && now.getTime() - happenedAt > CAPI_MAX_AGE_MS)) {
          await tx.update(metaEvents).set({ status: 'expired', lastError: 'El evento tiene más de 7 días: Meta ya no lo acepta', updatedAt: now }).where(eq(metaEvents.id, ev.id));
          handled += 1;
          continue;
        }
        const messaging = ev.payload['action_source'] === 'business_messaging';
        // Lo que no se manda por mensajería queda anotado como omitido con su motivo: no se pierde en silencio (ADR-55)
        const skipReason = messaging ? MESSAGING_SKIPPED[ev.type] : undefined;
        if (skipReason) {
          await tx.update(metaEvents).set({ status: 'skipped', lastError: skipReason, updatedAt: now }).where(eq(metaEvents.id, ev.id));
          handled += 1;
          continue;
        }
        const route = await this.route(tx, ev, messaging, creds, credentials, branches);
        const where = { branchId: route.branchId, channelAccountId: route.channelId, queueId: route.queueId };
        // Espera sin gastar intentos, pero queda anotado de quién es (la tarjeta de SU sucursal lo cuenta)
        if (route.key && rejected.has(route.key)) {
          await tx.update(metaEvents).set(where).where(eq(metaEvents.id, ev.id));
          continue;
        }
        handled += 1;
        if (!route.target) {
          await tx.update(metaEvents).set({ ...where, lastError: route.hold, sendAfter: new Date(now.getTime() + MAX_BACKOFF_MS), updatedAt: now }).where(eq(metaEvents.id, ev.id));
          continue;
        }
        // Con qué se intentó: queda en el evento para poder responder «¿a dónde fue y con qué código?» (2026-12-23)
        const attempt = { sentDatasetId: route.target.datasetId, sentTestCode: route.target.testEventCode ?? null };
        try {
          const delivery = await this.provider.send({ eventId: ev.eventId, type: ev.type as 'Lead' | 'Schedule' | 'Purchase' | 'SaleCanceled', eventTime: new Date(Number(ev.payload['event_time'] ?? 0) * 1000), payload: route.payload }, route.target);
          await tx.update(metaEvents).set({ ...where, ...attempt, metaEventsReceived: delivery.eventsReceived, metaTraceId: delivery.traceId, status: 'sent', attempts, sentAt: now, lastError: null, updatedAt: now }).where(eq(metaEvents.id, ev.id));
          await this.noteResult(tx, route, creds, null, now);
        } catch (e) {
          // El mensaje de un CapiSendError es seguro por contrato; cualquier otro error se reduce a un texto genérico (podría llevar datos sensibles)
          const retryable = e instanceof CapiSendError ? e.retryable : true;
          const message = e instanceof CapiSendError ? e.message.slice(0, 300) : 'Error inesperado al enviar el evento';
          const tried = { ...attempt, metaEventsReceived: null, metaTraceId: e instanceof CapiSendError ? e.traceId : null };
          if (e instanceof CapiSendError && e.credentials) {
            // Las credenciales no sirven: sin más intentos con ese destino hasta que se corrijan; el evento queda bloqueado (se reintenta desde el panel)
            await tx.update(metaEvents).set({ ...where, ...tried, status: 'blocked', attempts, lastError: message, updatedAt: now }).where(eq(metaEvents.id, ev.id));
            await this.noteResult(tx, route, creds, { message, credentials: true }, now);
            if (route.key) rejected.add(route.key);
            continue;
          }
          await this.noteResult(tx, route, creds, { message, credentials: false }, now);
          if (!retryable || attempts >= CAPI_MAX_ATTEMPTS) {
            await tx.update(metaEvents).set({ ...where, ...tried, status: 'failed', attempts, lastError: message, updatedAt: now }).where(eq(metaEvents.id, ev.id));
          } else {
            const wait = Math.min(2 ** attempts * 60_000, MAX_BACKOFF_MS);
            await tx.update(metaEvents).set({ ...where, ...tried, attempts, lastError: message, sendAfter: new Date(now.getTime() + wait), updatedAt: now }).where(eq(metaEvents.id, ev.id));
          }
        }
      }
      return handled;
    });
  }

  /** A dónde va un evento: su destino (dataset y token), el cuerpo ya preparado y a qué sucursal, conexión y departamento se atribuye. */
  private async route(tx: TenantTx, ev: EventRow, messaging: boolean, creds: CompanyCredentials | null, company: CapiCredentials, branches: BranchRow[]): Promise<Route> {
    const queueId = ev.queueId ?? (await this.queueOfContact(tx, ev.contactId));
    const fallback = branches.find((b) => b.isDefault) ?? null;
    const byCompany = (datasetId: string, payload: Record<string, unknown>, channelId: string | null): Route => ({
      target: { ...company, datasetId }, payload, hold: null, key: `company:${datasetId}`, branchId: fallback?.id ?? null, channelId, queueId, ownConnection: false, companyToken: true,
    });

    if (!messaging) {
      // Pixel: lo elige el departamento
      const [q] = queueId ? await tx.select({ branch: queues.metaBranchId }).from(queues).where(eq(queues.id, queueId)).limit(1) : [];
      const branch = effectiveBranch(q?.branch, branches);
      if (!branch || branch.isDefault) return byCompany(company.datasetId, ev.payload, null);
      const token = this.settings.openBranch(branch);
      if (!token || !branch.datasetId) return this.held(branch, null, queueId);
      return { target: { datasetId: branch.datasetId, accessToken: token, testEventCode: branch.testEventCode }, payload: ev.payload, hold: null, key: `${branch.id}:${branch.datasetId}`, branchId: branch.id, channelId: null, queueId, ownConnection: false, companyToken: false };
    }

    // Mensajería: la elige la conexión por la que entró el clic
    const connection = await this.connectionOf(tx, ev);
    const chosen = resolveMessaging(connection, branches);
    if (chosen.via === 'company') {
      const payload = await this.forMessaging(tx, ev.contactId, ev.payload, creds);
      return byCompany(creds?.messagingDatasetId ?? company.datasetId, payload, connection?.id ?? null);
    }
    const payload = this.withAccount(ev.payload, chosen.wabaId);
    const branch = branches.find((b) => b.id === chosen.branchId) ?? null;
    if (!branch || branch.isDefault) return { target: { ...company, datasetId: chosen.messagingDatasetId }, payload, hold: null, key: `company:${chosen.messagingDatasetId}`, branchId: branch?.id ?? null, channelId: connection!.id, queueId, ownConnection: true, companyToken: true };
    const token = this.settings.openBranch(branch);
    if (!token) return this.held(branch, connection!.id, queueId);
    return { target: { datasetId: chosen.messagingDatasetId, accessToken: token, testEventCode: branch.testEventCode }, payload, hold: null, key: `${branch.id}:${chosen.messagingDatasetId}`, branchId: branch.id, channelId: connection!.id, queueId, ownConnection: true, companyToken: false };
  }

  private held(branch: BranchRow, channelId: string | null, queueId: string | null): Route {
    return { target: null, payload: {}, hold: `No se pueden leer las credenciales de la sucursal «${branch.name}»: guarda su token de nuevo`.slice(0, 300), key: null, branchId: branch.id, channelId, queueId, ownConnection: false, companyToken: false };
  }

  /** La conexión por la que entró el clic de este evento (o, si ya no sirve, la del último clic o la última conversación del contacto), con su mensajería. */
  private async connectionOf(tx: TenantTx, ev: EventRow): Promise<{ id: string; branchId: string | null; wabaId: string | null; messagingDatasetId: string | null } | null> {
    const userData = ev.payload['user_data'] as Record<string, unknown> | undefined;
    const clid = typeof userData?.['ctwa_clid'] === 'string' ? userData['ctwa_clid'] : null;
    const [byClick] = clid
      ? await tx.select({ id: contactTouchEvents.channelAccountId }).from(contactTouchEvents).where(and(eq(contactTouchEvents.contactId, ev.contactId), eq(contactTouchEvents.ctwaClid, clid))).orderBy(desc(contactTouchEvents.occurredAt)).limit(1)
      : [];
    const [contact] = await tx.select({ id: contacts.ctwaChannelAccountId }).from(contacts).where(eq(contacts.id, ev.contactId)).limit(1);
    const [chat] = await tx.select({ id: conversations.channelAccountId }).from(conversations).where(eq(conversations.contactId, ev.contactId)).orderBy(desc(conversations.createdAt)).limit(1);
    const ids = [byClick?.id, contact?.id, chat?.id];
    const wanted = [...new Set(ids.filter((x): x is string => !!x))];
    if (wanted.length === 0) return null;
    const rows = await tx
      .select({ id: channelAccounts.id, deletedAt: channelAccounts.deletedAt, branchId: channelAccounts.metaBranchId, manualWaba: channelAccounts.metaWabaId, officialWaba: whatsappAccounts.wabaId, messagingDatasetId: channelAccounts.metaMessagingDatasetId })
      .from(channelAccounts)
      .leftJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, channelAccounts.organizationId), eq(whatsappAccounts.channelAccountId, channelAccounts.id)))
      .where(inArray(channelAccounts.id, wanted));
    const candidates: ConnectionCandidate[] = ids.map((id) => ({ channelId: id, usable: rows.some((r) => r.id === id && !r.deletedAt) }));
    const found = rows.find((r) => r.id === firstUsableChannel(candidates));
    return found ? { id: found.id, branchId: found.branchId, wabaId: found.officialWaba ?? found.manualWaba, messagingDatasetId: found.messagingDatasetId } : null;
  }

  private async queueOfContact(tx: TenantTx, contactId: string): Promise<string | null> {
    const [chat] = await tx.select({ queueId: conversations.queueId }).from(conversations).where(eq(conversations.contactId, contactId)).orderBy(desc(conversations.createdAt)).limit(1);
    return chat?.queueId ?? null;
  }

  /** Anota el resultado donde la persona lo puede corregir: la conexión (su cuenta) y la sucursal o la configuración de la empresa (su token). */
  private async noteResult(tx: TenantTx, route: Route, creds: CompanyCredentials | null, failure: { message: string; credentials: boolean } | null, now: Date): Promise<void> {
    if (route.ownConnection && route.channelId) {
      await tx.update(channelAccounts).set({ metaMessagingError: failure?.message ?? null, metaMessagingCheckedAt: now }).where(eq(channelAccounts.id, route.channelId));
      // El rechazo de la cuenta de UN número no marca a toda la sucursal; un envío correcto sí demuestra que su token sirve
      if (failure) return;
    }
    if (failure && !failure.credentials) return;
    if (route.companyToken) {
      if (!creds) return;
      if (failure) await this.settings.noteSendFailure(tx, creds.id, failure.message, now);
      else await this.settings.noteSendSuccess(tx, creds.id, now);
    } else if (route.branchId) {
      await tx.update(metaBranches).set({ lastError: failure?.message ?? null, lastCheckAt: now, updatedAt: now }).where(eq(metaBranches.id, route.branchId));
    }
  }

  /**
   * Deja el evento de mensajería como Meta lo pide. El nombre del Lead de mensajería es `LeadSubmitted` (el evento se guarda como `Lead`; el cambio es solo al enviar). Meta exige la cuenta de
   * WhatsApp Business en `user_data`: con un dataset de mensajes configurado va SIEMPRE la cuenta guardada (el dataset está vinculado a ella y Meta rechaza otra); si no, la del número por el que
   * habló el contacto, la guardada o la primera de la empresa. El evento se arma al ocurrir el hecho y la cuenta se agrega al ENVIAR para no atarlo a una conexión que pudo cambiar. Si no se
   * encuentra ninguna, sale como está.
   */
  private withAccount(source: Record<string, unknown>, wabaId: string): Record<string, unknown> {
    const payload = source['event_name'] === 'Lead' ? { ...source, event_name: 'LeadSubmitted' } : source;
    const userData = payload['user_data'];
    if (!userData || typeof userData !== 'object' || !('ctwa_clid' in userData)) return payload;
    return { ...payload, user_data: { ...(userData as Record<string, unknown>), whatsapp_business_account_id: wabaId } };
  }

  private async forMessaging(tx: TenantTx, contactId: string, source: Record<string, unknown>, creds: { wabaId: string | null; messagingDatasetId: string | null } | null): Promise<Record<string, unknown>> {
    const payload = source['event_name'] === 'Lead' ? { ...source, event_name: 'LeadSubmitted' } : source;
    const userData = payload['user_data'];
    if (!userData || typeof userData !== 'object' || !('ctwa_clid' in userData) || 'whatsapp_business_account_id' in userData) return payload;
    let waba: string | null | undefined = creds?.messagingDatasetId ? creds.wabaId : null;
    if (!waba) {
      const [byChat] = await tx
        .select({ waba: whatsappAccounts.wabaId })
        .from(conversations)
        .innerJoin(whatsappAccounts, and(eq(whatsappAccounts.organizationId, conversations.organizationId), eq(whatsappAccounts.channelAccountId, conversations.channelAccountId)))
        .where(eq(conversations.contactId, contactId))
        .orderBy(desc(conversations.createdAt))
        .limit(1);
      waba = byChat?.waba ?? creds?.wabaId ?? (await tx.select({ waba: whatsappAccounts.wabaId }).from(whatsappAccounts).limit(1))[0]?.waba;
    }
    return waba ? { ...payload, user_data: { ...(userData as Record<string, unknown>), whatsapp_business_account_id: waba } } : payload;
  }
}
