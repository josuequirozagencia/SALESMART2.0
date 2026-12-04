import { SocialError } from './social.ports';

/**
 * Descarga de un archivo que mandó un cliente, a partir del enlace que trae el aviso de Zernio (ADR-82, 82.2). La dirección viene de fuera: solo https en el puerto estándar y solo de Zernio o de
 * los servidores de archivos de Meta; las redirecciones se siguen a mano y se vuelven a comprobar; la clave de la plataforma viaja ÚNICAMENTE a Zernio; el tamaño declarado no se cree. Nunca se
 * registra la dirección (es un enlace firmado al archivo de un cliente).
 */
const ZERNIO_HOST = /(^|\.)zernio\.com$/;
const META_HOST = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com)$/;
const MAX_REDIRECTS = 3;

export interface DownloadedFile {
  readonly bytes: Buffer;
  /** El tipo que declara el servidor; quien lo guarda reconoce además el contenido. */
  readonly mimeType: string | null;
}

/** La dirección si es admisible; null si no. */
export function allowedMediaUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '') return null;
  const host = u.hostname.toLowerCase();
  return ZERNIO_HOST.test(host) || META_HOST.test(host) ? u : null;
}

export async function downloadSocialMedia(apiKey: string, url: string, maxBytes: number, fetchImpl: typeof fetch = fetch, timeoutMs = 30_000): Promise<DownloadedFile> {
  const signal = AbortSignal.timeout(timeoutMs);
  let target = allowedMediaUrl(url);
  for (let hop = 0; target && hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(target, { redirect: 'manual', signal, headers: ZERNIO_HOST.test(target.hostname.toLowerCase()) ? { authorization: `Bearer ${apiKey}` } : {} });
    } catch {
      throw new SocialError('unavailable');
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      target = next ? allowedMediaUrl(new URL(next, target).toString()) : null;
      continue;
    }
    if (res.status === 401 && ZERNIO_HOST.test(target.hostname.toLowerCase())) throw new SocialError('unauthorized');
    // Los enlaces de Meta vencidos responden 403; Zernio responde 400 cuando Meta ya borró el archivo
    if (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410) throw new SocialError('media_unavailable');
    if (res.status === 429) throw new SocialError('rate_limited');
    if (!res.ok || !res.body) throw new SocialError('unavailable');
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new SocialError('media_too_large');
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > maxBytes) throw new SocialError('media_too_large');
        chunks.push(Buffer.from(part));
      }
    } catch (e) {
      if (e instanceof SocialError) throw e;
      throw new SocialError('unavailable');
    }
    return { bytes: Buffer.concat(chunks), mimeType: res.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase() || null };
  }
  // Una dirección que no se admite (o demasiadas redirecciones) no se va a volver admisible
  throw new SocialError('media_blocked');
}
