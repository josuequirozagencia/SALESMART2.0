import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { and, eq, isNull } from 'drizzle-orm';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type { AppConfig } from '../../config';
import { conversationParticipants, conversations, Database } from '../../db';
import { WindowLimiter } from '../../http';
import type { AppLogger } from '../../logger';
import { TenantContext } from '../../tenant';
import { APP_CONFIG, APP_LOGGER } from '../../tokens';
import { SessionService } from '../auth';
import { OrgMembersService } from '../organizations';
import { PushService } from '../push';
import { personRoom, type RealtimeEnvelope, type RealtimeEvent, type TouchOptions } from './realtime.types';
import { TypingBus } from './typing.bus';

export const REALTIME_PATH = '/v1/realtime';
/** Cuántas pestañas/dispositivos a la vez por persona; al pasarse se cierra la más antigua. */
export const MAX_SOCKETS_PER_USER = 3;
/** Conexiones nuevas por minuto y por IP (el handshake, no cada petición del transporte). */
const HANDSHAKES_PER_MINUTE = 30;
/** Cada cuánto se vuelve a comprobar que la sesión sigue vigente y en la misma empresa. */
const REVALIDATE_MS = 60_000;
/** Espera antes de avisar: solo junta ráfagas (el aviso ya se pide DESPUÉS de confirmar la transacción que cambió el dato; v19 B2). */
const DELAY_MS = 100;
const FLUSH_EVERY_MS = 100;
/** Si un mensaje cambia muchas veces en la misma ráfaga, basta con avisar de la conversación. */
const MAX_MESSAGES_PER_BURST = 20;
const PERMISSION_TTL_MS = 5_000;
const KNOWN_TTL_MS = 10 * 60_000;
const KNOWN_MAX = 5_000;
/** Cuánto vale un latido de presencia (v13 S4.1): pasado este tiempo sin noticias, la persona se considera ausente y SÍ se le avisa (ante la duda, se notifica). */
export const PRESENCE_TTL_MS = 20_000;
/** Latidos de presencia que se aceptan por conexión y ventana (el cliente manda uno cada ~10 s y al cambiar de pantalla). */
const PRESENCE_PER_WINDOW = 20;
const PRESENCE_WINDOW_MS = 10_000;
/** Indicador de escribiendo (v34): el composer ya se debounce solo; esto solo pone un tope duro contra un cliente roto o malicioso. */
const TYPING_PER_WINDOW = 20;
const TYPING_WINDOW_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Pending {
  organizationId: string;
  conversationId: string;
  due: number;
  created: boolean;
  scheduled: boolean;
  messages: Map<string, 'created' | 'updated'>;
  also: Set<string>;
  /** Mensajes entrantes nuevos que además generan una notificación push. */
  inbound: Set<string>;
}

/** Lo que una conexión dice que está mirando (v13 S4.1). */
interface Presence {
  conversationId: string | null;
  visible: boolean;
  at: number;
}

interface SocketData {
  userId: string;
  organizationId: string;
  token: string;
  presence?: Presence;
}

/** Dirección del cliente según los saltos de proxy de confianza (los mismos que usa Express). */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, hops: number): string {
  const direct = req.socket.remoteAddress ?? 'unknown';
  if (hops <= 0) return direct;
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  // Cada proxy de confianza añade la dirección de quien le habló: la del cliente real es la que queda `hops` posiciones desde el final
  return (forwarded.length >= hops ? forwarded[forwarded.length - hops] : forwarded[0]) ?? direct;
}

function bearer(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.replace(/^Bearer\s+/i, '').trim();
  return t.length > 0 && t.length <= 512 ? t : undefined;
}

/**
 * Tiempo real del Inbox (M5.7, ADR-50 #6): Socket.IO en el mismo proceso, sin Redis. La misma sesión que la API; cada persona entra en la sala de SU empresa
 * (`org:{id}:user:{id}`) y cada aviso se manda solo a quienes pueden ver esa conversación (dueño, colaboradores vigentes y quien ve todo). Los avisos llevan
 * solo identificadores: el cliente vuelve a pedir el dato por la API, que aplica la visibilidad y el aislamiento de siempre.
 */
@Injectable()
export class RealtimeService implements OnApplicationBootstrap, OnModuleDestroy {
  private io: Server | null = null;
  private readonly limiter = new WindowLimiter(HANDSHAKES_PER_MINUTE, 60_000);
  private readonly presenceLimiter = new WindowLimiter(PRESENCE_PER_WINDOW, PRESENCE_WINDOW_MS);
  private readonly typingLimiter = new WindowLimiter(TYPING_PER_WINDOW, TYPING_WINDOW_MS);
  private readonly pending = new Map<string, Pending>();
  private readonly known = new Map<string, { at: number; users: Set<string> }>();
  /** Mensajes entrantes cuyo aviso de «mensaje nuevo» NO debe salir para ciertas personas porque ya reciben otro, más específico (ADR-87: «el cliente respondió a tu seguimiento»). Vence solo. */
  private readonly quietInbound = new Map<string, { until: number; users: Set<string> }>();
  private readonly perms = new Map<string, { at: number; ids: string[] }>();
  private flushTimer: NodeJS.Timeout | null = null;
  private revalidateTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(APP_LOGGER) private readonly log: AppLogger,
    @Inject(Database) private readonly db: Database,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(OrgMembersService) private readonly members: OrgMembersService,
    @Inject(TypingBus) private readonly typingBus: TypingBus,
    @Optional() @Inject(PushService) private readonly push?: PushService,
  ) {}

  onApplicationBootstrap(): void {
    const server = this.host.httpAdapter?.getHttpServer() as HttpServer | undefined;
    if (!server) return;
    // Sin `cors`: el navegador solo puede conectarse desde el mismo origen; la autenticación va en el handshake, no en cookies
    const io = new Server(server, { path: REALTIME_PATH, serveClient: false, transports: ['websocket', 'polling'], maxHttpBufferSize: 1_000 });
    this.io = io;
    io.use((socket, next) => {
      this.authenticate(socket).then(
        () => next(),
        () => next(new Error('unauthorized')),
      );
    });
    io.on('connection', (socket) => void this.onConnection(socket));
    this.flushTimer = setInterval(() => void this.flushDue(), FLUSH_EVERY_MS);
    this.flushTimer.unref();
    this.revalidateTimer = setInterval(() => void this.revalidate(), REVALIDATE_MS);
    this.revalidateTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.revalidateTimer) clearInterval(this.revalidateTimer);
    const io = this.io;
    this.io = null;
    if (io) await new Promise<void>((resolve) => void io.close(() => resolve()));
  }

  /** Cuántas conexiones hay ahora (para pruebas y diagnóstico). */
  connections(): number {
    return this.io?.sockets.sockets.size ?? 0;
  }

  // ---------------------------------------------------------------- conexión

  private async authenticate(socket: Socket): Promise<void> {
    const req = socket.request;
    const ip = clientIp(req, this.cfg.trustProxyHops).slice(0, 80);
    if (!this.limiter.take(ip).ok) throw new Error('rate_limited');
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    const token = bearer(auth?.['token']) ?? bearer(req.headers['authorization']);
    const ctx = await this.sessions.authenticate(token);
    if (!token || !ctx) throw new Error('unauthorized');
    const data: SocketData = { userId: ctx.userId, organizationId: ctx.organizationId, token };
    socket.data = data;
  }

  private async onConnection(socket: Socket): Promise<void> {
    const { userId, organizationId } = socket.data as SocketData;
    const room = personRoom(organizationId, userId);
    // Presencia (v13 S4.1): el cliente avisa qué conversación tiene abierta y si la pestaña está a la vista; con eso se decide si un mensaje nuevo merece una notificación del sistema
    socket.on('presence', (raw: unknown) => this.onPresence(socket, raw));
    // Indicador de escribiendo (v34): el navegador avisa cuando la persona escribe o deja de hacerlo; quien sepa mandarlo al canal real (hoy solo `qr`) se suscribió a `typingBus`
    socket.on('typing', (raw: unknown) => this.onTyping(socket, raw));
    await socket.join(room);
    // Tope por persona: se cierra la más antigua
    const io = this.io;
    if (!io) return;
    const mine = [...(io.sockets.adapter.rooms.get(room) ?? [])];
    if (mine.length > MAX_SOCKETS_PER_USER) {
      const oldest = io.sockets.sockets.get(mine[0] as string);
      if (oldest && oldest.id !== socket.id) oldest.disconnect(true);
    }
  }

  /**
   * Un latido de presencia: `{ conversation_id: uuid | null, visible: boolean }`. Solo se guarda en memoria de esa conexión; nada de lo que diga puede dar acceso a algo (a lo sumo, quien
   * miente evita sus PROPIAS notificaciones). Lo malformado y el exceso se ignoran sin responder.
   */
  private onPresence(socket: Socket, raw: unknown): void {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
    if (!this.presenceLimiter.take(socket.id).ok) return;
    const o = raw as Record<string, unknown>;
    const cid = o['conversation_id'];
    if (typeof o['visible'] !== 'boolean') return;
    if (cid !== null && !(typeof cid === 'string' && UUID.test(cid))) return;
    (socket.data as SocketData).presence = { conversationId: cid, visible: o['visible'], at: Date.now() };
  }

  /**
   * La persona escribe (o dejó de hacerlo) en una conversación (v34): `{ conversation_id: uuid, composing: boolean }`. Nunca da acceso a nada: solo se publica en `typingBus` para que quien
   * sepa mandarlo al canal real decida si puede y cómo (hoy solo `qr` valida que la persona pueda responder esa conversación antes de llamar a WhatsApp). Malformado o en exceso: se ignora.
   */
  private onTyping(socket: Socket, raw: unknown): void {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
    if (!this.typingLimiter.take(socket.id).ok) return;
    const o = raw as Record<string, unknown>;
    const cid = o['conversation_id'];
    if (typeof cid !== 'string' || !UUID.test(cid)) return;
    if (typeof o['composing'] !== 'boolean') return;
    const { userId, organizationId } = socket.data as SocketData;
    this.typingBus.publish({ organizationId, userId, conversationId: cid, composing: o['composing'] });
  }

  /**
   * Avisa a quien puede ver la conversación que el CONTACTO está escribiendo (o dejó de hacerlo) — v34, hoy solo WhatsApp por QR. Efímero (nunca se guarda) y de mejor esfuerzo: nunca lanza.
   */
  contactTyping(organizationId: string, conversationId: string, composing: boolean): void {
    if (!this.io) return;
    void this.deliverTyping(organizationId, conversationId, composing).catch((e: unknown) => {
      this.log.warn({ err: e instanceof Error ? e.message : String(e), conversation: conversationId }, 'tiempo real: no se pudo avisar de que el contacto escribe');
    });
  }

  private async deliverTyping(organizationId: string, conversationId: string, composing: boolean): Promise<void> {
    const io = this.io;
    if (!io) return;
    const recipients = await this.recipientsOf(organizationId, conversationId);
    if (recipients.size === 0) return;
    const rooms = [...recipients].map((u) => personRoom(organizationId, u));
    const body: RealtimeEnvelope = { organization_id: organizationId, request_id: crypto.randomUUID(), at: new Date().toISOString(), data: { conversation_id: conversationId, composing } };
    io.to(rooms).emit('conversation.typing', body);
  }

  /**
   * ¿Esta persona está MIRANDO ahora esta conversación? Sí si alguna de sus conexiones en esta empresa informó, hace menos de 20 s, que la tiene abierta con la pestaña a la vista. Cualquier
   * duda (sin conexión, latido viejo, otra conversación, pestaña oculta) es «no»: se le avisa.
   */
  isWatching(organizationId: string, userId: string, conversationId: string): boolean {
    const io = this.io;
    if (!io) return false;
    const room = io.sockets.adapter.rooms.get(personRoom(organizationId, userId));
    if (!room) return false;
    const now = Date.now();
    for (const id of room) {
      const p = (io.sockets.sockets.get(id)?.data as SocketData | undefined)?.presence;
      if (p && p.visible && p.conversationId === conversationId && now - p.at <= PRESENCE_TTL_MS) return true;
    }
    return false;
  }

  /** Cierra las conexiones cuya sesión venció, se revocó o ya actúa en otra empresa: el cliente se reconecta con la sesión vigente. */
  private async revalidate(): Promise<void> {
    const io = this.io;
    if (!io) return;
    for (const socket of io.sockets.sockets.values()) {
      const d = socket.data as SocketData;
      try {
        const ctx = await this.sessions.authenticate(d.token);
        if (ctx && ctx.userId === d.userId && ctx.organizationId === d.organizationId) continue;
        socket.emit('auth.expired');
        socket.disconnect(true);
      } catch {
        // un fallo transitorio de la base no debe tumbar conexiones válidas: se reintenta en la próxima vuelta
      }
    }
  }

  // ---------------------------------------------------------------- emisión

  /**
   * Avisa que algo cambió en una conversación. Barata y sin esperar: junta lo que llegue en 250 ms y luego calcula quién debe enterarse.
   * Nunca lanza: el tiempo real es una mejora; si falla, el Inbox sigue funcionando por consulta periódica.
   */
  touch(organizationId: string, conversationId: string, opts: TouchOptions = {}): void {
    if (!this.io) return;
    const key = `${organizationId}:${conversationId}`;
    let p = this.pending.get(key);
    if (!p) {
      p = { organizationId, conversationId, due: Date.now() + DELAY_MS, created: false, scheduled: false, messages: new Map(), also: new Set(), inbound: new Set() };
      this.pending.set(key, p);
    }
    if (opts.created) p.created = true;
    if (opts.scheduled) p.scheduled = true;
    if (opts.message && opts.inbound) p.inbound.add(opts.message.id);
    if (opts.message) {
      const prev = p.messages.get(opts.message.id);
      p.messages.set(opts.message.id, prev === 'created' ? 'created' : opts.message.kind);
    }
    for (const u of opts.alsoUsers ?? []) p.also.add(u);
  }

  /** Que el aviso de «mensaje nuevo» de este mensaje entrante no llegue a estas personas (reciben uno más específico). Se llama dentro de la transacción que lo causa, antes de que el aviso salga. */
  suppressInboundPush(messageId: string, userIds: readonly string[]): void {
    const now = Date.now();
    for (const [k, v] of this.quietInbound) if (v.until < now) this.quietInbound.delete(k);
    const cur = this.quietInbound.get(messageId);
    this.quietInbound.set(messageId, { until: now + 120_000, users: new Set([...(cur?.users ?? []), ...userIds]) });
  }

  /**
   * Lo mismo que `touch`, para código que corre dentro de una petición o tarea con contexto de empresa: la empresa sale de ahí, nunca de un parámetro. **Si hay una transacción abierta, el aviso sale
   * DESPUÉS de confirmarla** (v19 B2): antes salía 250 ms después de pedirlo, y una transacción más larga que eso (un lote de avisos del webhook) dejaba que el navegador pidiera el mensaje antes de que existiera.
   * Si la transacción se revierte, no sale nada.
   */
  touchHere(conversationId: string, opts: TouchOptions = {}): void {
    const organizationId = TenantContext.currentOrNull()?.organizationId;
    if (!organizationId) return;
    this.db.afterCommit(() => this.touch(organizationId, conversationId, opts));
  }

  /**
   * Avisa a cada persona que le llegó un aviso nuevo (F1, ADR-57): solo el id de SU aviso, por su propia sala; el cliente vuelve a pedir la lista por la API (que aplica la visibilidad de siempre).
   * Se llama DESPUÉS de confirmar la transacción que lo creó. Nunca lanza.
   */
  notify(organizationId: string, items: ReadonlyArray<{ userId: string; notificationId: string; type?: string; own?: boolean; conversationId?: string }>): void {
    const io = this.io;
    if (!io) return;
    try {
      for (const it of items) {
        const body: RealtimeEnvelope = { organization_id: organizationId, request_id: crypto.randomUUID(), at: new Date().toISOString(), data: { notification_id: it.notificationId, ...(it.type ? { type: it.type } : {}), ...(it.own ? { own: true } : {}), ...(it.conversationId ? { conversation_id: it.conversationId } : {}) } };
        io.to(personRoom(organizationId, it.userId)).emit('notification.created', body);
      }
    } catch (e) {
      this.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'tiempo real: no se pudo avisar de un aviso nuevo');
    }
  }

  private async flushDue(): Promise<void> {
    if (!this.io || this.pending.size === 0) return;
    const now = Date.now();
    for (const [key, p] of this.pending) {
      if (p.due > now) continue;
      this.pending.delete(key);
      try {
        await this.deliver(p);
      } catch (e) {
        this.log.warn({ err: e instanceof Error ? e.message : String(e), conversation: p.conversationId }, 'tiempo real: no se pudo avisar');
      }
    }
  }

  private async deliver(p: Pending): Promise<void> {
    const io = this.io;
    if (!io) return;
    const recipients = await this.recipientsOf(p.organizationId, p.conversationId);
    for (const u of p.also) recipients.add(u);
    // Notificación push de los mensajes entrantes nuevos (ADR-64): sin esperar y sin lanzar; el responsable o, sin responsable, quienes la pueden ver
    // v13 S4.1: a quien ya la está mirando no se le avisa (la decisión es del servidor para que no haya carreras entre el cliente y el aviso)
    const watching = new Set([...recipients].filter((u) => this.isWatching(p.organizationId, u, p.conversationId)));
    for (const id of p.inbound) {
      const quiet = this.quietInbound.get(id);
      const skip = quiet && quiet.until >= Date.now() ? new Set([...watching, ...quiet.users]) : watching;
      void this.push?.notifyInbound(p.organizationId, p.conversationId, id, new Set(recipients), skip);
    }
    // Quien lo veía antes (dueño anterior, colaborador retirado) también debe enterarse de que cambió
    const before = this.known.get(`${p.organizationId}:${p.conversationId}`);
    this.remember(p.organizationId, p.conversationId, recipients);
    if (before) for (const u of before.users) recipients.add(u);
    if (recipients.size === 0) return;
    const rooms = [...recipients].map((u) => personRoom(p.organizationId, u));
    const send = (event: RealtimeEvent, messageId?: string): void => {
      const body: RealtimeEnvelope = {
        organization_id: p.organizationId,
        request_id: crypto.randomUUID(),
        at: new Date().toISOString(),
        data: { conversation_id: p.conversationId, ...(messageId ? { message_id: messageId } : {}) },
      };
      io.to(rooms).emit(event, body);
    };
    send(p.created ? 'conversation.created' : 'conversation.updated');
    if (p.messages.size <= MAX_MESSAGES_PER_BURST) for (const [id, kind] of p.messages) send(kind === 'created' ? 'message.created' : 'message.updated', id);
    if (p.scheduled) send('scheduled.updated');
  }

  private remember(organizationId: string, conversationId: string, now: Set<string>): void {
    if (this.known.size >= KNOWN_MAX) {
      const cutoff = Date.now() - KNOWN_TTL_MS;
      for (const [k, v] of this.known) if (v.at < cutoff) this.known.delete(k);
      if (this.known.size >= KNOWN_MAX) this.known.clear();
    }
    this.known.set(`${organizationId}:${conversationId}`, { at: Date.now(), users: new Set(now) });
  }

  /** Quién puede ver la conversación: dueño, colaboradores vigentes y quien ve todo; siempre con permiso de leer el Inbox. Misma regla que `InboxService`. */
  private recipientsOf(organizationId: string, conversationId: string): Promise<Set<string>> {
    const run = async (): Promise<Set<string>> => {
      const [c] = await this.db.withTenant((tx) => tx.select({ ownerId: conversations.ownerId }).from(conversations).where(eq(conversations.id, conversationId)).limit(1));
      if (!c) return new Set<string>();
      const set = new Set<string>();
      if (c.ownerId) set.add(c.ownerId);
      const parts = await this.db.withTenant((tx) =>
        tx
          .select({ userId: conversationParticipants.userId })
          .from(conversationParticipants)
          .where(and(eq(conversationParticipants.conversationId, conversationId), isNull(conversationParticipants.revokedAt))),
      );
      for (const x of parts) set.add(x.userId);
      for (const u of await this.usersWith(organizationId, 'inbox.view_all')) set.add(u);
      const canRead = new Set(await this.usersWith(organizationId, 'inbox.read'));
      return new Set([...set].filter((u) => canRead.has(u)));
    };
    // `flushDue` llama desde un temporizador, sin contexto: abre el suyo. `qr` (indicador de escribiendo, v34) ya corre dentro del contexto de ESA empresa al procesar su webhook: abrir
    // otro anidado lanzaría `InvalidContextError` (el mismo fallo, ya corregido una vez, de «TenantContext ya activo»).
    const current = TenantContext.currentOrNull();
    return current && current.organizationId === organizationId ? run() : TenantContext.run({ organizationId, requestId: crypto.randomUUID() }, run);
  }

  /** Quién tiene este permiso en la empresa (con una caché corta). Las tablas de identidad las lee `OrgMembersService`, no este módulo (ADR-25). */
  private async usersWith(organizationId: string, permission: string): Promise<string[]> {
    const key = `${organizationId}:${permission}`;
    const hit = this.perms.get(key);
    if (hit && Date.now() - hit.at < PERMISSION_TTL_MS) return hit.ids;
    const ids = await this.members.withPermission(permission);
    if (this.perms.size > 2_000) this.perms.clear();
    this.perms.set(key, { at: Date.now(), ids });
    return ids;
  }
}
