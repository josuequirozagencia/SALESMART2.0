import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { SOCIAL_PLATFORMS, type SocialPlatform } from './social.ports';

/**
 * El `state` del regreso de una conexión (ADR-82 #4): dice qué empresa, qué persona, qué perfil y qué red, firmado con HMAC y con vencimiento. Va como parámetro propio en nuestra dirección de
 * retorno porque lo que añade el proveedor NO está firmado. No lleva secretos y no hace falta guardarlo.
 */
export const CONNECT_TTL_MS = 30 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ConnectState {
  /** Empresa. */
  o: string;
  /** Persona que empezó la conexión. */
  u: string;
  /** Nuestro perfil (fila de `social_profiles`). */
  p: string;
  /** Red. */
  f: SocialPlatform;
  /** Vence (ms). */
  e: number;
}

export function connectStateKey(masterBase64: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(masterBase64, 'base64'), Buffer.alloc(0), 'zernio-connect-state/v1', 32));
}

const mac = (key: Buffer, body: string): Buffer => createHmac('sha256', key).update(body).digest();

export function signConnectState(key: Buffer, state: ConnectState): string {
  const body = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

export function verifyConnectState(key: Buffer, token: string, now = Date.now()): ConnectState | null {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const expected = mac(key, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let s: Partial<ConnectState>;
  try {
    s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<ConnectState>;
  } catch {
    return null;
  }
  if (typeof s.o !== 'string' || typeof s.u !== 'string' || typeof s.p !== 'string' || typeof s.e !== 'number') return null;
  if (!UUID.test(s.o) || !UUID.test(s.u) || !UUID.test(s.p)) return null;
  if (!SOCIAL_PLATFORMS.includes(s.f as SocialPlatform) || s.e <= now) return null;
  return s as ConnectState;
}
