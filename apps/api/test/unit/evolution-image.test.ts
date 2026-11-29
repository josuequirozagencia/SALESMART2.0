import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { checkUpload } from '../../src/modules/attachments/attachment-rules';
import { onWhiteBackground } from '../../src/modules/qr/evolution-image';

/** Un PNG de 4×4 de un color, con el alfa que se pida (sin alfa: PNG de 3 canales). */
const png = (alpha: number | null): Promise<Buffer> =>
  sharp({ create: { width: 4, height: 4, channels: alpha === null ? 3 : 4, background: alpha === null ? { r: 0, g: 0, b: 0 } : { r: 0, g: 0, b: 0, alpha } } }).png().toBuffer();
const firstPixel = async (b: Buffer): Promise<number[]> => [...(await sharp(b).raw().toBuffer()).subarray(0, 3)];

describe('imagen para WhatsApp por QR', () => {
  it('un PNG con transparencia sale como JPEG sobre BLANCO (no negro)', async () => {
    const out = await onWhiteBackground(await png(0));
    expect((await sharp(out).metadata()).format).toBe('jpeg');
    expect(await firstPixel(out)).toEqual([255, 255, 255]);
  });

  it('lo semitransparente se mezcla con el blanco', async () => {
    const [r] = await firstPixel(await onWhiteBackground(await png(0.5)));
    expect(r).toBeGreaterThan(110);
    expect(r).toBeLessThan(145);
  });

  it('lo opaco no se toca: PNG sin alfa, PNG con alfa completo, JPEG y lo que no se puede leer', async () => {
    const jpeg = await sharp(await png(null)).jpeg().toBuffer();
    for (const b of [await png(null), await png(1), jpeg, Buffer.from('x'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2])]) expect((await onWhiteBackground(b)).equals(b)).toBe(true);
  });

  it('«como archivo» convierte fotos y videos en documento; a lo demás no le cambia el tipo', async () => {
    const bytes = await png(0);
    expect(checkUpload('image/png', bytes)).toMatchObject({ ok: true, kind: 'image' });
    expect(checkUpload('image/png', bytes, true)).toMatchObject({ ok: true, kind: 'document', mime: 'image/png' });
    expect(checkUpload('image/jpeg', await sharp(bytes).jpeg().toBuffer(), true)).toMatchObject({ ok: true, kind: 'document' });
    expect(checkUpload('video/mp4', Buffer.from('0000ftypmp42', 'latin1'), true)).toMatchObject({ ok: true, kind: 'document' });
    expect(checkUpload('audio/ogg', Buffer.from('OggS....'), true)).toMatchObject({ ok: true, kind: 'audio' });
    expect(checkUpload('image/png', Buffer.from('%PDF-1.4'), true)).toMatchObject({ ok: false, code: 'type_mismatch' });
  });
});
