import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { FakeThumbnailer, NoThumbnailer, ThumbnailError, ToolThumbnailer, THUMB_WIDTH, thumbnailKindOf } from '../../src/modules/attachments';

const errorOf = async (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

/** Un PDF de una página, escrito a mano (con su tabla de referencias) para no depender de otra herramienta. */
function tinyPdf(): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>', '<< /Length 44 >>\nstream\n1 0 0 rg 20 20 260 360 re f\nendstream'];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe('miniaturas: puerto', () => {
  it('qué se puede miniaturizar: videos y PDF, nada más', () => {
    expect(thumbnailKindOf('video', 'video/mp4')).toBe('video');
    expect(thumbnailKindOf('document', 'application/pdf')).toBe('pdf');
    expect(thumbnailKindOf('document', 'application/vnd.ms-excel')).toBeNull();
    expect(thumbnailKindOf('image', 'image/png')).toBeNull();
    expect(thumbnailKindOf('audio', 'audio/ogg')).toBeNull();
  });

  it('fake: un JPEG de verdad; roto = failed; sin herramienta = unavailable; «ninguno» siempre unavailable', async () => {
    const f = new FakeThumbnailer();
    const jpeg = await f.make('video', Buffer.from('x'));
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect((await sharp(jpeg).metadata()).width).toBeLessThanOrEqual(THUMB_WIDTH);
    expect(((await errorOf(f.make('pdf', Buffer.from('FAKE-BROKEN-THUMB')))) as ThumbnailError).code).toBe('failed');
    f.down = true;
    expect(((await errorOf(f.make('pdf', Buffer.from('x')))) as ThumbnailError).code).toBe('unavailable');
    expect(((await errorOf(new NoThumbnailer().make())) as ThumbnailError).code).toBe('unavailable');
  });

  it('herramienta ausente = unavailable; un programa que no es la herramienta = failed', async () => {
    expect(((await errorOf(new ToolThumbnailer('/no/existe/ffmpeg', '/no/existe/pdftoppm').make('video', Buffer.from('x')))) as ThumbnailError).code).toBe('unavailable');
    expect(((await errorOf(new ToolThumbnailer(process.execPath, process.execPath).make('pdf', Buffer.from('x')))) as ThumbnailError).code).toBe('failed');
  });

  // Con las herramientas de verdad (la CI las exige con REQUIRE_FFMPEG=1; en una máquina sin ellas se omite)
  const has = (cmd: string, arg: string): boolean => spawnSync(cmd, [arg], { stdio: 'ignore' }).status === 0;
  const real = has('ffmpeg', '-version') && has('pdftoppm', '-v');
  it.skipIf(!real && process.env['REQUIRE_FFMPEG'] !== '1')('ffmpeg y pdftoppm reales: un video y un PDF dan un JPEG de 512 px sin metadatos; un archivo corrupto falla', async () => {
    const t = new ToolThumbnailer('ffmpeg', 'pdftoppm');
    const video = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=1280x720:d=2', '-f', 'lavfi', '-i', 'anullsrc', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { maxBuffer: 20_000_000 });
    expect(video.status).toBe(0);
    for (const [kind, input] of [['video', video.stdout], ['pdf', tinyPdf()]] as const) {
      const jpeg = await t.make(kind, input);
      const meta = await sharp(jpeg).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.width).toBeLessThanOrEqual(THUMB_WIDTH);
      expect(meta.exif).toBeUndefined();
    }
    for (const kind of ['video', 'pdf'] as const) expect(((await errorOf(t.make(kind, Buffer.from('esto no es un archivo válido')))) as ThumbnailError).code).toBe('failed');
  });
});
