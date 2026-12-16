// Escalamiento (enmienda a ADR-55) — descarga de la miniatura de un anuncio por dirección (Zernio, Meta oficial). Funciones PURAS: sin red real (fetch simulado).
import { describe, expect, it, vi } from 'vitest';
import { allowedAdThumbnailUrl, downloadAdThumbnail } from '../../src/modules/ad-referrals/ad-thumbnail-download';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function fakeFetch(handler: (url: string) => Response): typeof fetch {
  return (((input: string | URL) => Promise.resolve(handler(input.toString()))) as unknown) as typeof fetch;
}

function bodyOf(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

describe('allowedAdThumbnailUrl', () => {
  it('admite los dominios de Meta de confianza', () => {
    expect(allowedAdThumbnailUrl('https://scontent.fbcdn.net/foo.jpg')).not.toBeNull();
    expect(allowedAdThumbnailUrl('https://lookaside.fbsbx.com/foo.jpg')).not.toBeNull();
    expect(allowedAdThumbnailUrl('https://scontent.cdninstagram.com/foo.jpg')).not.toBeNull();
    expect(allowedAdThumbnailUrl('https://media.whatsapp.net/foo.jpg')).not.toBeNull();
  });

  it('rechaza cualquier otro dominio, aunque parezca de Meta (no es sub-dominio real)', () => {
    expect(allowedAdThumbnailUrl('https://fbcdn.net.evil.com/foo.jpg')).toBeNull();
    expect(allowedAdThumbnailUrl('https://evil.com/fbcdn.net')).toBeNull();
    expect(allowedAdThumbnailUrl('https://example.com/foo.jpg')).toBeNull();
  });

  it('rechaza http, usuario/contraseña en la URL, o una dirección mal formada', () => {
    expect(allowedAdThumbnailUrl('http://scontent.fbcdn.net/foo.jpg')).toBeNull();
    expect(allowedAdThumbnailUrl('https://user:pass@scontent.fbcdn.net/foo.jpg')).toBeNull();
    expect(allowedAdThumbnailUrl('no-es-una-url')).toBeNull();
  });
});

describe('downloadAdThumbnail', () => {
  it('baja la imagen sin mandar ninguna cabecera de autenticación (es un activo público)', async () => {
    let seenAuth: string | null = 'no se llamó';
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string> | undefined)?.['authorization'] ?? null;
      return Promise.resolve(new Response(bodyOf(JPEG_BYTES), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    }) as unknown as typeof fetch;
    const result = await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 1024, fetchImpl);
    expect(result).toEqual({ ok: true, value: { bytes: JPEG_BYTES, contentType: 'image/jpeg' } });
    expect(seenAuth).toBeNull();
  });

  it('nunca intenta un dominio que no es de confianza, ni siquiera una vez', async () => {
    const fetchImpl = vi.fn();
    const result = await downloadAdThumbnail('https://evil.com/ad.jpg', 1024, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, reason: 'untrusted' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sigue una redirección a otro dominio de Meta, pero no a uno que no lo es', async () => {
    const toUntrusted = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://evil.com/ad.jpg' } }));
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 1024, toUntrusted)).toEqual({ ok: false, reason: 'untrusted' });

    const toTrusted = fakeFetch((url) => (url === 'https://scontent.fbcdn.net/ad.jpg' ? new Response(null, { status: 302, headers: { location: 'https://lookaside.fbsbx.com/ad2.jpg' } }) : new Response(bodyOf(JPEG_BYTES), { status: 200, headers: { 'content-type': 'image/jpeg' } })));
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 1024, toTrusted)).toEqual({ ok: true, value: { bytes: JPEG_BYTES, contentType: 'image/jpeg' } });
  });

  it('404/410: Meta ya no tiene el archivo (no vale la pena reintentar)', async () => {
    const f = fakeFetch(() => new Response(null, { status: 404 }));
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 1024, f)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('corta si pesa más de lo permitido, declarado o real', async () => {
    const declared = fakeFetch(() => new Response(bodyOf(JPEG_BYTES), { status: 200, headers: { 'content-length': '999999' } }));
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 10, declared)).toEqual({ ok: false, reason: 'too_large' });

    const real = fakeFetch(() => new Response(bodyOf(Buffer.alloc(20)), { status: 200 }));
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 10, real)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('un error de red da «unavailable» (se reintenta más tarde)', async () => {
    const f = (() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    expect(await downloadAdThumbnail('https://scontent.fbcdn.net/ad.jpg', 1024, f)).toEqual({ ok: false, reason: 'unavailable' });
  });
});
