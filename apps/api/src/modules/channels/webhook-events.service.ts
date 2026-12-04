import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, lte, ne, sql } from 'drizzle-orm';
import { Database, webhookEvents, webhookIgnored, whatsappAccounts, type TenantTx } from '../../db';
import type { AppLogger } from '../../logger';
import { APP_LOGGER } from '../../tokens';
import { ConversationsService, type NormalizedInboundEvent } from '../conversations';
import type { OrgDirectory } from '../organizations';
import type { AssignmentContext } from '../queues';
import { parseStoredEvolution, type IgnoredReason } from './evolution-webhook';
import { deepStripNul } from './meta-webhook';
import { WHATSAPP_PROVIDER, type WhatsAppProvider } from './whatsapp.port';
import { parseZernioMessage } from './zernio-webhook';

export const EVENT_BATCH = 20;
export const EVENT_MAX_ATTEMPTS = 5;
/** Cuántos días se conserva el contenido de un aviso ya procesado (provisional, ADR-50 #4). Después queda solo el registro del evento. */
export const PAYLOAD_RETENTION_DAYS = 30;
const REDACT_BATCH = 500;
const MAX_BACKOFF_MS = 10 * 60_000;
/**
 * Un estado (enviado, entregado, leído) o una reacción puede llegar ANTES de que anotemos el identificador del mensaje que acabamos de enviar (Meta avisa a los milisegundos de aceptarlo).
 * Mientras el aviso sea reciente, uno que trae estados o reacciones a mensajes desconocidos se vuelve a mirar en unos segundos en vez de darse por terminado; pasado ese tiempo se descarta
 * (un mensaje enviado desde otro lugar, o anterior a este sistema, nunca lo va a conocer).
 */
export const STATUS_WAIT_MS = 2 * 60_000;
export const STATUS_RETRY_MS = 10_000;
/** Más que esto de retraso entre la hora del proveedor y la entrada de un mensaje, o de espera de un aviso ya vencido, se registra como advertencia (v19 B4). */
export const LATE_LOG_SECONDS = 60;

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

type EventRow = typeof webhookEvents.$inferSelect;

/** Etiqueta del error SIN su mensaje (podría llevar el texto de un cliente o un teléfono): solo la clase y el código de la base de datos. */
export function errorLabel(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : typeof (e as { code?: unknown } | null)?.code === 'string' ? ((e as { code: string }).code) : null;
  const name = e instanceof Error ? e.name : 'Error';
  return (code ? `${name}:${code}` : name).slice(0, 100);
}

/**
 * Avisos del webhook de una empresa (M5.2, ADR-50 #4). El webhook solo VALIDA y GUARDA el aviso (ya con su empresa) y responde 200; esta tarea lo convierte en
 * contacto, conversación y mensajes. Todo corre dentro del TenantContext de la empresa que pone quien llama.
 *  - `store`: idempotente por huella del contenido (Meta reintenta la misma entrega).
 *  - `runDue`: `FOR UPDATE SKIP LOCKED` (varias instancias no pisan el mismo aviso). Cada aviso corre en su SAVEPOINT: si falla se revierte solo él, se reintenta
 *    con espera creciente (15 s, 30 s, 1 min… hasta 10 min) y tras 5 intentos queda `failed`. Los avisos son idempotentes, así que reprocesar es seguro.
 *  - A los 30 días el contenido de los avisos ya procesados se vacía.
 */
@Injectable()
export class WebhookEventsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
  ) {}

  /**
   * Guarda el aviso de un número. true = es nuevo; false = ya lo teníamos (reintento de Meta). También anota la hora del último aviso del número. La identidad del aviso es la huella de su contenido
   * o, si el proveedor la da (`identity`, el id del aviso en Zernio), la de ese identificador.
   */
  async store(channelAccountId: string, phoneNumberId: string, raw: Record<string, unknown>, now = new Date(), identity?: string): Promise<boolean> {
    // El aviso se guarda sin NUL (jsonb no los admite); la huella es de lo que se guarda
    const clean = deepStripNul(raw);
    const hash = sha256(identity ?? JSON.stringify(clean));
    return this.db.withTenant(async (tx) => {
      const inserted = await tx
        .insert(webhookEvents)
        .values({ channelAccountId, phoneNumberId, payload: clean, payloadHash: hash, receivedAt: now, nextAttemptAt: now })
        .onConflictDoNothing({ target: [webhookEvents.organizationId, webhookEvents.payloadHash] })
        .returning({ id: webhookEvents.id });
      await tx.update(whatsappAccounts).set({ lastEventAt: now }).where(eq(whatsappAccounts.channelAccountId, channelAccountId));
      return inserted.length > 0;
    });
  }

  /** Cuenta un aviso ignorado (por conexión, hora y motivo) dentro de la transacción de quien llama. Solo un contador: nunca el contenido. */
  async countIgnored(tx: TenantTx, channelAccountId: string, reason: IgnoredReason, now: Date): Promise<void> {
    const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
    await tx
      .insert(webhookIgnored)
      .values({ channelAccountId, hour, reason, n: 1 })
      .onConflictDoUpdate({ target: [webhookIgnored.organizationId, webhookIgnored.channelAccountId, webhookIgnored.hour, webhookIgnored.reason], set: { n: sql`${webhookIgnored.n} + 1` } });
  }

  /**
   * Procesa los avisos pendientes cuya hora ya llegó. Devuelve cuántos tomó (hechos o reprogramados). `dir` es lo de identidad que el reparto necesita (zona horaria
   * y quién puede recibir trabajo): quien llama lo lee ANTES, porque dentro de la transacción de negocio no se puede tocar la identidad.
   */
  async runDue(now: Date, dir: OrgDirectory, batch = EVENT_BATCH): Promise<number> {
    const assign: AssignmentContext = { now, timeZone: dir.timeZone, assignable: dir.assignable };
    return this.db.withTenant(async (tx) => {
      const due = await tx
        .select()
        .from(webhookEvents)
        .where(and(eq(webhookEvents.status, 'pending'), lte(webhookEvents.nextAttemptAt, now)))
        .orderBy(asc(webhookEvents.receivedAt), asc(webhookEvents.id))
        .limit(batch)
        .for('update', { skipLocked: true });
      // B4: si el aviso más viejo esperó más de un minuto DESPUÉS de su hora, la tarea va atrasada (se carga con otra cosa o el proceso estuvo parado): se avisa en el registro, sin datos del cliente
      const waited = due.length > 0 ? Math.round((now.getTime() - Math.min(...due.map((d) => d.nextAttemptAt.getTime()))) / 1000) : 0;
      if (waited > LATE_LOG_SECONDS) this.log.warn({ waited_s: waited, due: due.length }, 'la tarea de avisos del webhook va atrasada');
      for (const ev of due) await this.processOne(tx, ev, now, assign);
      if (due.length < batch) await this.redactOld(tx, now);
      return due.length;
    });
  }

  private async processOne(tx: TenantTx, ev: EventRow, now: Date, assign: AssignmentContext): Promise<void> {
    const attempts = ev.attempts + 1;
    // SAVEPOINT en la misma transacción: si este aviso falla se revierte solo lo suyo y la transacción (y los demás avisos del lote) siguen sanos
    await tx.execute(sql`SAVEPOINT webhook_event`);
    let failure: unknown = null;
    let unknownTargets = 0;
    try {
      // Un aviso sin contenido (ya vaciado) no tiene nada que procesar
      if (ev.payload) {
        for (const { event } of this.parsedEvents(ev)) {
          // Primero los cambios de número o de identificador (ADR-81): así un mensaje del mismo aviso con el identificador nuevo cae en el contacto de siempre
          for (const c of event.identityChanges ?? []) await this.conversations.applyIdentityChange(tx, ev.channelAccountId, c);
          for (const m of event.messages) {
            if (m.origin === 'device' || m.origin === 'external') {
              // Lo que se escribió desde el teléfono o fuera de la plataforma (o el eco de un envío nuestro). `wait` = hay un envío en vuelo: el aviso espera como un estado que llega antes que su mensaje
              const r = await this.conversations.ingestDeviceMessage(tx, ev.channelAccountId, m, { now, timeZone: assign.timeZone, mayWait: now.getTime() - ev.receivedAt.getTime() < STATUS_WAIT_MS });
              if (r === 'wait') unknownTargets += 1;
            } else {
              // v19 B3: un aviso recuperado con «ponerse al día» (marca `__catchup`) lleva mensajes viejos: se guardan, pero sin avisos al celular, reglas ni cronómetros
              const r = await this.conversations.ingestInbound(tx, ev.channelAccountId, m, assign, undefined, (ev.payload)['__catchup'] === 1);
              // B4: un mensaje que el proveedor fechó hace más de un minuto es de una cola que se atrasó aguas arriba (WhatsApp o Evolution): solo se registra el retraso, nunca el teléfono ni el texto
              const lag = Math.round((now.getTime() - m.sentAt.getTime()) / 1000);
              if (!r.duplicate && lag > LATE_LOG_SECONDS && (ev.payload)['__catchup'] !== 1) this.log.warn({ event_id: ev.id, channel_id: ev.channelAccountId, lag_s: lag }, 'mensaje entrante recibido con retraso respecto a su hora en el proveedor');
            }
          }
          for (const s of event.statuses) if ((await this.conversations.applyStatus(tx, ev.channelAccountId, s)) === 'unknown') unknownTargets += 1;
          for (const r of event.reactions) if ((await this.conversations.applyReaction(tx, ev.channelAccountId, r)) === 'unknown') unknownTargets += 1;
          // Como una reacción: la corrección puede llegar antes que su mensaje
          for (const e of event.edits ?? []) if ((await this.conversations.applyEdit(tx, ev.channelAccountId, e)) === 'unknown') unknownTargets += 1;
        }
      }
      await tx.execute(sql`RELEASE SAVEPOINT webhook_event`);
    } catch (e) {
      failure = e;
      await tx.execute(sql`ROLLBACK TO SAVEPOINT webhook_event`);
    }
    if (failure === null) {
      if (unknownTargets > 0 && now.getTime() - ev.receivedAt.getTime() < STATUS_WAIT_MS) {
        // Se queda pendiente sin contar como intento fallido: lo ya aplicado es idempotente
        await tx.update(webhookEvents).set({ nextAttemptAt: new Date(now.getTime() + STATUS_RETRY_MS) }).where(eq(webhookEvents.id, ev.id));
        return;
      }
      await tx.update(webhookEvents).set({ status: 'done', attempts, processedAt: now, lastError: null }).where(eq(webhookEvents.id, ev.id));
      return;
    }
    const label = errorLabel(failure);
    this.log.warn({ event_id: ev.id, attempts, err: label }, 'aviso de webhook no se pudo procesar');
    if (attempts >= EVENT_MAX_ATTEMPTS) {
      this.log.error({ event_id: ev.id, channel_id: ev.channelAccountId, attempts, err: label }, 'aviso de webhook FALLIDO: agotó sus intentos y no se procesará solo');
      await tx.update(webhookEvents).set({ status: 'failed', attempts, processedAt: now, lastError: label }).where(eq(webhookEvents.id, ev.id));
    } else {
      const wait = Math.min(2 ** attempts * 7_500, MAX_BACKOFF_MS);
      await tx.update(webhookEvents).set({ attempts, lastError: label, nextAttemptAt: new Date(now.getTime() + wait) }).where(eq(webhookEvents.id, ev.id));
    }
  }

  /**
   * Los eventos normalizados de un aviso guardado. Un aviso de WhatsApp por QR (M9.6) lleva la marca `__qr`: se lee con el lector de Evolution, y el archivo que traía (ya guardado aparte en una clave
   * temporal) reemplaza al identificador del proveedor, que en este canal no existe. Los demás son de Meta.
   */
  parsedEvents(ev: EventRow): ReadonlyArray<{ event: NormalizedInboundEvent }> {
    const p = ev.payload as Record<string, unknown>;
    // Los de Zernio (ADR-82) llevan la marca `__zernio` con el aviso tal como llegó
    if (p['__zernio'] === 1) return parseZernioMessage(p['data'], ev.receivedAt).events.map((event) => ({ event }));
    if (p['__qr'] !== 1) return this.provider.parseStored(p, ev.receivedAt).events;
    const keys = (typeof p['media_keys'] === 'object' && p['media_keys'] !== null ? p['media_keys'] : {}) as Record<string, unknown>;
    const parsed = parseStoredEvolution(p['data'] as Record<string, unknown>, String(p['instance']), String(p['event']), ev.receivedAt);
    return parsed.events.map(({ event }) => ({
      event: { ...event, messages: event.messages.map((m) => (m.media && typeof keys[m.externalId] === 'string' ? { ...m, media: { ...m.media, id: keys[m.externalId] as string } } : m.media ? { ...m, media: null } : m)) },
    }));
  }

  /** Vacía el contenido de los avisos ya terminados con más de 30 días (minimización de datos personales): la fila queda como registro. */
  private async redactOld(tx: TenantTx, now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - PAYLOAD_RETENTION_DAYS * 86_400_000);
    const old = await tx
      .select({ id: webhookEvents.id })
      .from(webhookEvents)
      .where(and(isNotNull(webhookEvents.payload), ne(webhookEvents.status, 'pending'), lte(webhookEvents.processedAt, cutoff)))
      .limit(REDACT_BATCH);
    if (old.length === 0) return;
    await tx
      .update(webhookEvents)
      .set({ payload: null, redactedAt: now })
      .where(inArray(webhookEvents.id, old.map((r) => r.id)));
  }
}
