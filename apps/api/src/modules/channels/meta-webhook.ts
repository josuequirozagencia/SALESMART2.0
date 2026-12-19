import { readLocation } from './location';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { InboundKind, NormalizedIdentityChange, NormalizedInboundEvent, NormalizedMedia, NormalizedMessage, NormalizedReaction, NormalizedReferral, NormalizedStatus } from '../conversations';
import { bsuidOf } from './bsuid';
import type { ParsedWebhook } from './whatsapp.port';

/** El `referral` que Meta agrega al primer mensaje tras un clic a un anuncio (M6.6). Solo se toma lo conocido y acotado; sin `ctwa_clid` igual se conserva lo demás.
 * Miniatura: en un anuncio de video Meta manda un fotograma en `thumbnail_url`; en uno de imagen solo trae `image_url` (la imagen misma). Se toma la que venga; `video_url` nunca, porque es el video. */
export function referralOf(v: unknown): NormalizedReferral | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const s = (k: string, n: number): string | null => (typeof r[k] === 'string' && r[k] !== '' ? (r[k]).replace(/\p{Cc}/gu, ' ').trim().slice(0, n) || null : null);
  const out: NormalizedReferral = { sourceId: s('source_id', 100), sourceType: s('source_type', 20), sourceUrl: s('source_url', 1000), headline: s('headline', 300), body: s('body', 500), thumbnailUrl: s('thumbnail_url', 1000) ?? s('image_url', 1000), ctwaClid: s('ctwa_clid', 500) };
  return Object.values(out).some((x) => x !== null) ? out : null;
}

/**
 * Formato del webhook de WhatsApp Cloud API de Meta (M5.2, ADR-50). Funciones PURAS: sin red ni base de datos. El adaptador de Meta y el fake las comparten, y
 * el contract test las ejercita con las mismas cargas. Tolerante: un mensaje mal formado se descarta (y se cuenta), nunca tumba el aviso entero.
 */

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const E164_RE = /^\+[1-9]\d{7,14}$/;

/** Firma `X-Hub-Signature-256`: HMAC-SHA256 del cuerpo EXACTO con el secreto de la aplicación de Meta. Comparación en tiempo constante. */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  const m = header ? SIGNATURE_RE.exec(header.trim()) : null;
  if (!m || appSecret === '') return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(m[1]!, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** PostgreSQL no admite el carácter NUL (U+0000) en `text` ni `jsonb`: se quita de todo texto que viene de fuera. */
export const stripNul = (s: string): string => s.replaceAll('\u0000', '');
/** Copia de un valor JSON sin NUL en ningún texto (ni en las claves): lo que se guarda en `jsonb`. */
export function deepStripNul<T>(v: T): T {
  if (typeof v === 'string') return stripNul(v) as T;
  if (Array.isArray(v)) return v.map((x: unknown) => deepStripNul(x)) as T;
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [stripNul(k), deepStripNul(x)])) as T;
  return v;
}
const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const clean = stripNul(v);
  return clean !== '' ? clean : null;
};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Segundos desde 1970 (texto o número) → fecha; si no es válida, `fallback`. */
function toDate(v: unknown, fallback: Date): Date {
  const n = typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : fallback;
}

const MEDIA_KINDS = ['image', 'audio', 'video', 'document', 'sticker'] as const;

/** Teléfono tal como lo informa Meta (dígitos) → E.164; null si no es un teléfono. */
function e164(v: unknown): string | null {
  const raw = str(v);
  if (!raw) return null;
  const phone = `+${raw.replace(/\D/g, '')}`;
  return E164_RE.test(phone) ? phone : null;
}

/** Lo que `contacts[]` dice de quien escribe, buscable por su teléfono (`wa_id`) o por su BSUID (`user_id`): WhatsApp omite el primero si la persona usa un nombre de usuario (ADR-81). */
interface People {
  names: ReadonlyMap<string, string>;
  bsuids: ReadonlyMap<string, string>;
}

function peopleOf(contacts: unknown): People {
  const names = new Map<string, string>();
  const bsuids = new Map<string, string>();
  for (const c of arr(contacts)) {
    if (!isObj(c)) continue;
    const waId = str(c['wa_id']);
    const bsuid = bsuidOf(c['user_id']);
    const name = isObj(c['profile']) ? str(c['profile']['name']) : null;
    if (waId && bsuid) bsuids.set(waId, bsuid);
    if (name) for (const key of [waId, bsuid]) if (key) names.set(key, name);
  }
  return { names, bsuids };
}

/**
 * El teléfono que el cliente compartió con el botón «Compartir contacto» (ADR-81, 81.2): la tarjeta lleva `origin: contact_request`. Una tarjeta `other` (o sin origen) es un contacto cualquiera
 * que el cliente mandó y puede ser de otra persona: no cuenta. Sin validar contra Meta real (la forma sale de documentación de terceros).
 */
function sharedPhoneOf(contacts: unknown): string | null {
  for (const c of arr(contacts)) {
    if (!isObj(c) || str(c['origin']) !== 'contact_request') continue;
    for (const p of arr(c['phones'])) {
      if (!isObj(p)) continue;
      const phone = e164(p['wa_id']) ?? e164(p['phone']);
      if (phone) return phone;
    }
  }
  return null;
}

function parseMessage(m: Record<string, unknown>, people: People, now: Date): NormalizedMessage | null {
  const id = str(m['id']);
  const from = str(m['from']);
  const type = str(m['type']);
  if (!id || !type) return null;
  // Con nombre de usuario Meta puede omitir el teléfono: basta con el BSUID para no perder el mensaje (ADR-81)
  const bsuid = bsuidOf(m['from_user_id']) ?? (from ? (people.bsuids.get(from) ?? null) : null);
  const phone = e164(from);
  if (from ? !phone : !bsuid) return null;
  const sender = from ?? bsuid!;

  let kind: InboundKind = 'unsupported';
  let text: string | null = null;
  let media: NormalizedMedia | null = null;
  let shared: string | null = null;
  const extra: Record<string, unknown> = {};

  if (type === 'text') {
    kind = 'text';
    text = isObj(m['text']) ? str(m['text']['body']) : null;
  } else if ((MEDIA_KINDS as readonly string[]).includes(type)) {
    kind = type as InboundKind;
    const body = isObj(m[type]) ? m[type] : {};
    const mediaId = str(body['id']);
    if (mediaId) media = { id: mediaId, mimeType: str(body['mime_type']), filename: type === 'document' ? str(body['filename']) : null };
    text = str(body['caption']);
  } else if (type === 'location') {
    kind = 'location';
    const l = isObj(m['location']) ? m['location'] : {};
    const loc = readLocation(l['latitude'], l['longitude'], l['name'], l['address']);
    if (loc) extra['location'] = loc;
  } else if (type === 'contacts') {
    kind = 'contacts';
    extra['contacts_count'] = arr(m['contacts']).length;
    shared = sharedPhoneOf(m['contacts']);
  } else if (type === 'interactive') {
    kind = 'interactive';
    const i = isObj(m['interactive']) ? m['interactive'] : {};
    const reply = isObj(i['button_reply']) ? i['button_reply'] : isObj(i['list_reply']) ? i['list_reply'] : {};
    text = str(reply['title']);
  } else if (type === 'button') {
    kind = 'button';
    text = isObj(m['button']) ? str(m['button']['text']) : null;
  }
  // Cualquier otro tipo (pedidos, tipos nuevos, `unsupported`) llega como `unsupported`

  // Si el cliente respondió citando un mensaje, Meta lo informa en `context.id` (v13 S3.3). `context.forwarded` y los datos de producto no son una cita
  const replyTo = isObj(m['context']) ? str(m['context']['id']) : null;

  const profileName = people.names.get(sender) ?? (bsuid ? (people.names.get(bsuid) ?? null) : null);
  return { externalId: id, from: phone, fromRaw: sender, ...(bsuid ? { bsuid } : {}), profileName, kind, text, media, extra, sentAt: toDate(m['timestamp'], now), referral: referralOf(m['referral']), ...(shared ? { sharedPhone: shared } : {}), ...(replyTo ? { replyToExternalId: replyTo } : {}) };
}

/** Largo máximo de una reacción (una secuencia de emoji con varios modificadores llega a ~25 unidades). */
const MAX_EMOJI = 32;

/** Reacción de un cliente: el emoji, o ninguno si quitó la suya. Sin el mensaje al que reacciona, o con un emoji inválido (control, demasiado largo), se descarta. */
function parseReaction(m: Record<string, unknown>, now: Date): NormalizedReaction | null {
  const r = isObj(m['reaction']) ? m['reaction'] : null;
  const target = r ? str(r['message_id']) : null;
  if (!r || !target) return null;
  const raw = typeof r['emoji'] === 'string' ? stripNul(r['emoji']).trim() : '';
  if (raw.length > MAX_EMOJI || /\p{Cc}/u.test(raw)) return null;
  return { targetExternalId: target, emoji: raw === '' ? null : raw, at: toDate(m['timestamp'], now) };
}

/**
 * Aviso de sistema de que una persona cambió de número o de identificador (ADR-81; forma según la documentación de Meta, **sin validar con un aviso real**). Otros avisos de sistema, o uno sin con qué
 * reconocer a la persona y sin identificador nuevo, se omiten.
 */
function parseIdentityChange(m: Record<string, unknown>, now: Date): NormalizedIdentityChange | null {
  const s = isObj(m['system']) ? m['system'] : null;
  const type = s ? str(s['type']) : null;
  if (!s || (type !== 'user_changed_number' && type !== 'user_changed_user_id')) return null;
  const kind = type === 'user_changed_number' ? 'number' : 'user_id';
  const previousBsuid = bsuidOf(s['previous_user_id']);
  const bsuid = bsuidOf(s['user_id']);
  // Solo en un cambio de número `from` es el teléfono ANTERIOR; en un cambio de identificador, si viene, es el actual
  const previousPhone = kind === 'number' ? e164(m['from']) : null;
  const phone = e164(s['wa_id']);
  const someoneToFind = previousBsuid !== null || previousPhone !== null;
  const somethingNew = (bsuid !== null && bsuid !== previousBsuid) || (phone !== null && phone !== previousPhone);
  return someoneToFind && somethingNew ? { kind, previousBsuid, bsuid, previousPhone, phone, at: toDate(m['timestamp'], now) } : null;
}

function parseStatus(s: Record<string, unknown>, people: People, now: Date): NormalizedStatus | null {
  const id = str(s['id']);
  // «escuchado» (nota de voz) es un leído más
  const state = s['status'] === 'played' ? 'read' : str(s['status']);
  if (!id || (state !== 'sent' && state !== 'delivered' && state !== 'read' && state !== 'failed')) return null;
  let error: NormalizedStatus['error'] = null;
  if (state === 'failed') {
    const e = arr(s['errors']).find(isObj);
    const code = e ? (typeof e['code'] === 'number' || typeof e['code'] === 'string' ? String(e['code']) : null) : null;
    error = { code: code ?? 'unknown', title: ((e && str(e['title'])) ?? 'Error del proveedor').slice(0, 200) };
  }
  // El BSUID del destinatario (ADR-81): viene en el estado y, salvo en los fallidos, también en `contacts`
  const recipient = str(s['recipient_id']);
  const bsuid = bsuidOf(s['recipient_user_id']) ?? (recipient ? (people.bsuids.get(recipient) ?? null) : null);
  return { externalId: id, state, at: toDate(s['timestamp'], now), error, ...(bsuid ? { recipientBsuid: bsuid } : {}) };
}

/**
 * Convierte el cuerpo de un webhook de Meta en eventos normalizados, uno por cada aviso `value` de un número (`metadata.phone_number_id`). Lo que no es de
 * WhatsApp, o no trae número, se ignora.
 */
export function parseMetaWebhook(body: unknown, now = new Date()): ParsedWebhook {
  const events: Array<{ event: NormalizedInboundEvent; raw: Record<string, unknown> }> = [];
  let ignored = 0;
  if (!isObj(body) || body['object'] !== 'whatsapp_business_account') return { events, ignored };
  for (const entry of arr(body['entry'])) {
    if (!isObj(entry)) continue;
    for (const change of arr(entry['changes'])) {
      if (!isObj(change) || change['field'] !== 'messages' || !isObj(change['value'])) continue;
      const value = change['value'];
      const phoneNumberId = isObj(value['metadata']) ? str(value['metadata']['phone_number_id']) : null;
      if (!phoneNumberId) continue;
      const people = peopleOf(value['contacts']);
      const messages: NormalizedMessage[] = [];
      const reactions: NormalizedReaction[] = [];
      const identityChanges: NormalizedIdentityChange[] = [];
      for (const m of arr(value['messages'])) {
        if (isObj(m) && str(m['type']) === 'system') {
          const c = parseIdentityChange(m, now);
          if (c) identityChanges.push(c);
          continue;
        }
        if (isObj(m) && str(m['type']) === 'reaction') {
          const r = parseReaction(m, now);
          if (r) reactions.push(r);
          else ignored += 1;
          continue;
        }
        const parsed = isObj(m) ? parseMessage(m, people, now) : null;
        if (parsed) messages.push(parsed);
        else ignored += 1;
      }
      const statuses: NormalizedStatus[] = [];
      for (const s of arr(value['statuses'])) {
        const p = isObj(s) ? parseStatus(s, people, now) : null;
        if (p) statuses.push(p);
        else ignored += 1;
      }
      events.push({ event: { phoneNumberId, messages, statuses, reactions, ...(identityChanges.length > 0 ? { identityChanges } : {}) }, raw: value });
    }
  }
  return { events, ignored };
}

/** Envoltura mínima para reprocesar un `value` guardado con el mismo lector. */
export const wrapMetaValue = (value: Record<string, unknown>): Record<string, unknown> => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value }] }] });
