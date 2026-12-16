/**
 * Descarga de la miniatura de un anuncio cuando el canal solo trae una dirección y no los bytes (Zernio y Meta oficial; «Escalamiento», enmienda a ADR-55). WhatsApp por QR sigue
 * trayendo los bytes inline y no usa esto. SIN autenticación: a diferencia del archivo que manda un cliente (que exige el token de la empresa o la clave de Zernio), la miniatura de
 * un anuncio es un activo publicitario público de Meta — la misma clase de dirección que ya usan, sin token, los avisos de Messenger e Instagram (`sourceUrl`/`photo_url`). Solo se
 * confía en dominios de Meta; cualquier otro, aunque responda, se rechaza sin reintentar. Puro salvo el `fetch`.
 */
const TRUSTED_HOSTS = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|whatsapp\.net|facebook\.com|facebook\.net)$/;
const MAX_REDIRECTS = 3;

export type AdThumbnailFailure = 'untrusted' | 'unavailable' | 'too_large' | 'not_found';

export interface DownloadedAdThumbnail {
  readonly bytes: Buffer;
  readonly contentType: string | null;
}

/** La dirección si es de un dominio de Meta de confianza; null si no (no se intenta, ni siquiera una vez). */
export function allowedAdThumbnailUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return null;
  return TRUSTED_HOSTS.test(u.hostname.toLowerCase()) ? u : null;
}

/** Baja la miniatura sin autenticación, siguiendo hasta 3 redirecciones (cada salto se vuelve a comprobar contra la lista de confianza). */
export async function downloadAdThumbnail(url: string, maxBytes: number, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<{ ok: true; value: DownloadedAdThumbnail } | { ok: false; reason: AdThumbnailFailure }> {
  let target = allowedAdThumbnailUrl(url);
  if (!target) return { ok: false, reason: 'untrusted' };
  for (let hop = 0; target && hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      target = next ? allowedAdThumbnailUrl(new URL(next, target).toString()) : null;
      continue;
    }
    if (res.status === 404 || res.status === 410) return { ok: false, reason: 'not_found' };
    if (!res.ok || !res.body) return { ok: false, reason: 'unavailable' };
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: 'too_large' };
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > maxBytes) return { ok: false, reason: 'too_large' };
        chunks.push(Buffer.from(part));
      }
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    return { ok: true, value: { bytes: Buffer.concat(chunks), contentType: res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? null } };
  }
  return { ok: false, reason: 'untrusted' };
}
