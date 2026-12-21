import { useSyncExternalStore } from 'react';
import { io, type Socket } from 'socket.io-client';
import { refreshSession, tokens } from './api';
import { recordRealtimeEvent, resetRealtimeStats } from './realtimeStats';

/** Dónde está el tiempo real (Socket.IO en el mismo origen que la API, ADR-36/50). */
export const REALTIME_PATH = '/v1/realtime';

export type RealtimeStatus = 'off' | 'connecting' | 'live' | 'down';
export type RealtimeEventName = 'conversation.created' | 'conversation.updated' | 'message.created' | 'message.updated' | 'scheduled.updated';
export interface RealtimeChange {
  event: RealtimeEventName;
  conversationId: string;
  messageId: string | undefined;
  /** Hora (ISO) con que el servidor emitió el aviso. */
  at: string | undefined;
}

const EVENTS: readonly RealtimeEventName[] = ['conversation.created', 'conversation.updated', 'message.created', 'message.updated', 'scheduled.updated'];
/** Espera antes de volver a conectar tras un fallo, creciendo hasta el tope (1, 2, 5, 10 y 30 s). */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

/** Cada cuánto se repite el latido de presencia mientras la pestaña está a la vista (el servidor lo da por vencido a los 20 s). */
export const PRESENCE_HEARTBEAT_MS = 10_000;

/** Lo último que la persona dijo mirar; se reenvía al reconectar. */
let lastPresence: { conversationId: string | null; visible: boolean } = { conversationId: null, visible: false };
let activeSocket: Socket | null = null;

/**
 * Dice al servidor qué conversación se está mirando (v13 S4.1): `conversationId` la abierta (o null) y `visible` si la pestaña está a la vista (`visibilityState = visible`). Con eso el servidor
 * decide si un mensaje nuevo merece una notificación del sistema. Sin conexión no hace nada (y el servidor, ante la duda, avisa); al reconectar se reenvía lo último.
 */
export function reportPresence(conversationId: string | null, visible: boolean): void {
  lastPresence = { conversationId, visible };
  if (activeSocket?.connected) activeSocket.emit('presence', { conversation_id: conversationId, visible });
}

/**
 * Indicador de escribiendo (v34), hoy solo WhatsApp por QR: quien escribe en el redactor avisa; el servidor decide si corresponde mandarlo a WhatsApp (nunca da acceso a nada por sí
 * mismo). Sin conexión en vivo no se manda nada (no hay a quién avisar). `composing: false` se manda SIEMPRE que se llame, nunca se descarta.
 */
export function sendTyping(conversationId: string, composing: boolean): void {
  if (activeSocket?.connected) activeSocket.emit('typing', { conversation_id: conversationId, composing });
}

/** Conversaciones donde el CONTACTO está escribiendo ahora mismo (v34), según el último aviso del servidor. */
const typingNow = new Set<string>();
const typingListeners = new Set<() => void>();
function setTypingNow(conversationId: string, composing: boolean): void {
  const had = typingNow.has(conversationId);
  if (composing) typingNow.add(conversationId);
  else typingNow.delete(conversationId);
  if (had !== composing) for (const fn of typingListeners) fn();
}
/** ¿El contacto de esta conversación está escribiendo ahora mismo? Se actualiza solo con lo que llegue por el tiempo real; nunca por una consulta a la API. */
export function useContactTyping(conversationId: string | null | undefined): boolean {
  const subscribeTyping = (fn: () => void): (() => void) => {
    typingListeners.add(fn);
    return () => { typingListeners.delete(fn); };
  };
  const getTyping = (): boolean => (conversationId ? typingNow.has(conversationId) : false);
  return useSyncExternalStore(subscribeTyping, getTyping, getTyping);
}
/** Al caerse la conexión se pudo perder el aviso de que alguien dejó de escribir: mejor apagarlo que dejarlo encendido para siempre. */
function clearTyping(): void {
  if (typingNow.size === 0) return;
  typingNow.clear();
  for (const fn of typingListeners) fn();
}

let status: RealtimeStatus = 'off';
const listeners = new Set<() => void>();
function setStatus(next: RealtimeStatus): void {
  if (status === next) return;
  status = next;
  for (const fn of listeners) fn();
}
export const getRealtimeStatus = (): RealtimeStatus => status;
function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
/** Estado de la conexión en vivo: con `live` las pantallas dejan de consultar tan seguido y solo mantienen una consulta lenta de respaldo. */
export function useRealtimeStatus(): RealtimeStatus {
  return useSyncExternalStore(subscribe, getRealtimeStatus, getRealtimeStatus);
}

/** Un aviso nuevo de la campana, tal como llega en vivo. */
export interface LiveNotice {
  id: string | null;
  /** Lo provocó la propia persona (su venta): no suena. */
  own: boolean;
  conversationId: string | null;
}

interface Handlers {
  /** Algo cambió en una conversación (solo identificadores: lo que cambió se vuelve a pedir a la API). */
  onChange(change: RealtimeChange): void;
  /** Se recuperó la conexión después de una caída: pudo perderse algún aviso, hay que volver a pedir todo lo abierto. */
  onResync(): void;
  /** A la persona le llegó un aviso nuevo (F1, ADR-57): solo identificadores y el tipo (V27); la lista se vuelve a pedir a la API. */
  onNotification?(notice: LiveNotice): void;
}

/**
 * Abre la conexión en vivo con la sesión vigente. Si el servidor rechaza la sesión (venció) o la cierra, se renueva y se reconecta con espera creciente;
 * mientras no hay conexión, las pantallas siguen consultando como antes. Devuelve la función que la cierra (al salir o al cambiar de empresa).
 */
export function startRealtime(h: Handlers): () => void {
  let closed = false;
  let attempt = 0;
  let wasDown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  setStatus('connecting');
  resetRealtimeStats();
  const socket: Socket = io({ path: REALTIME_PATH, transports: ['websocket', 'polling'], reconnectionDelayMax: 30_000, auth: (cb) => cb({ token: tokens.get() ?? '' }) });

  const retry = (): void => {
    if (closed) return;
    wasDown = true;
    setStatus('down');
    clearTyping();
    const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 30_000;
    attempt += 1;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // La sesión pudo vencer: se renueva antes de volver a intentar (si ya no hay sesión, la app vuelve al inicio de sesión por su cuenta)
      void refreshSession().then((ok) => {
        if (!closed && ok) socket.connect();
        else if (!closed) retry();
      });
    }, wait);
  };

  activeSocket = socket;
  socket.on('connect', () => {
    attempt = 0;
    setStatus('live');
    // Lo que se estaba mirando se vuelve a decir (la conexión nueva no sabe nada)
    socket.emit('presence', { conversation_id: lastPresence.conversationId, visible: lastPresence.visible });
    if (wasDown) {
      wasDown = false;
      h.onResync();
    }
  });
  socket.on('connect_error', retry);
  socket.on('disconnect', (reason: string) => {
    // Cerrada por el servidor (sesión vencida, demasiadas pestañas): hay que pedir la conexión de nuevo; las demás causas las reintenta la propia librería
    if (reason === 'io server disconnect') retry();
    else if (!closed) {
      wasDown = true;
      setStatus('down');
      clearTyping();
    }
  });
  socket.on('conversation.typing', (body: { data?: { conversation_id?: string; composing?: boolean } } | undefined) => {
    const d = body?.data;
    if (typeof d?.conversation_id === 'string' && typeof d.composing === 'boolean') setTypingNow(d.conversation_id, d.composing);
  });
  socket.on('notification.created', (body: { data?: { notification_id?: string; type?: string; own?: boolean; conversation_id?: string } } | undefined) => {
    const d = body?.data;
    h.onNotification?.({ id: typeof d?.notification_id === 'string' ? d.notification_id : null, own: d?.own === true, conversationId: typeof d?.conversation_id === 'string' ? d.conversation_id : null });
  });
  for (const event of EVENTS) {
    socket.on(event, (body: { at?: string; data?: { conversation_id?: string; message_id?: string } } | undefined) => {
      const conversationId = body?.data?.conversation_id;
      if (typeof conversationId !== 'string') return;
      recordRealtimeEvent(body?.at);
      h.onChange({ event, conversationId, messageId: body?.data?.message_id, at: body?.at });
    });
  }

  return () => {
    closed = true;
    clearTimeout(timer);
    if (activeSocket === socket) activeSocket = null;
    socket.close();
    setStatus('off');
  };
}
