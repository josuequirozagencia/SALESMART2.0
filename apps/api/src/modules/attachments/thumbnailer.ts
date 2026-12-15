import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

/**
 * Miniaturas de la Biblioteca (ADR-75, enmienda): un fotograma de los videos (ffmpeg) y la primera página de los PDF (`pdftoppm`, de poppler-utils). Puerto + real + uno de mentira + «ninguno»,
 * igual que el conversor de audio. Los archivos los suben clientes y no son de fiar: cada herramienta corre como PROCESO HIJO con parámetros fijos (nunca armados con el nombre del archivo), sin red
 * ni variables de entorno, en un directorio temporal propio que se borra siempre, con tiempo máximo y tope de salida. Lo que sale de la herramienta NUNCA se sirve tal cual: sharp lo vuelve a
 * codificar a JPEG de 512 px de ancho y sin metadatos.
 */
export class ThumbnailError extends Error {
  constructor(
    readonly code: 'unavailable' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'ThumbnailError';
  }
}

export type ThumbnailKind = 'video' | 'pdf';

/** Qué miniatura se puede sacar de un archivo de la biblioteca (por su tipo ya validado por contenido); null = ninguna. */
export function thumbnailKindOf(kind: string, mime: string): ThumbnailKind | null {
  if (kind === 'video') return 'video';
  if (kind === 'document' && mime === 'application/pdf') return 'pdf';
  return null;
}

export interface Thumbnailer {
  readonly name: 'ffmpeg' | 'fake' | 'none';
  /** JPEG de 512 px de ancho, sin metadatos. Lanza `ThumbnailError`: `unavailable` si no hay herramienta, `failed` si el archivo no se pudo leer. */
  make(kind: ThumbnailKind, input: Buffer): Promise<Buffer>;
}

export const THUMBNAILER = Symbol('THUMBNAILER');

export const THUMB_WIDTH = 512;
const THUMB_QUALITY = 78;
const TIMEOUT_MS = 20_000;
/** Único dato de entorno que ven las herramientas: dónde buscar programas (nada de claves ni de la configuración de la API). */
const TOOL_PATH = '/usr/local/bin:/usr/bin:/bin';
const MAX_TOOL_OUTPUT = 12 * 1024 * 1024;

export class NoThumbnailer implements Thumbnailer {
  readonly name = 'none' as const;
  make(): Promise<Buffer> {
    return Promise.reject(new ThumbnailError('unavailable', 'Las miniaturas no están disponibles en este servidor'));
  }
}

/** Para pruebas: devuelve un JPEG válido y pequeño; `FAKE-BROKEN-THUMB` en el contenido simula un archivo ilegible y `down` que no hay herramienta. */
export class FakeThumbnailer implements Thumbnailer {
  readonly name = 'fake' as const;
  down = false;
  readonly made: Array<{ kind: ThumbnailKind; bytes: number }> = [];
  async make(kind: ThumbnailKind, input: Buffer): Promise<Buffer> {
    if (this.down) throw new ThumbnailError('unavailable', 'Las miniaturas no están disponibles');
    if (input.toString('latin1').includes('FAKE-BROKEN-THUMB')) throw new ThumbnailError('failed', 'No se pudo leer el archivo');
    this.made.push({ kind, bytes: input.length });
    return normalize(await sharp({ create: { width: 640, height: 360, channels: 3, background: kind === 'pdf' ? '#d33' : '#36c' } }).jpeg().toBuffer());
  }
}

/** Reduce a 512 px de ancho (sin ampliar), JPEG sin metadatos. Cualquier cosa que sharp no lea como imagen es un fallo del archivo. */
async function normalize(raw: Buffer): Promise<Buffer> {
  try {
    return await sharp(raw, { failOn: 'error', limitInputPixels: 64_000_000 }).rotate().resize({ width: THUMB_WIDTH, withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: THUMB_QUALITY, mozjpeg: true }).toBuffer();
  } catch {
    throw new ThumbnailError('failed', 'La imagen generada no es válida');
  }
}

/** Corre un programa con parámetros fijos y entorno mínimo; devuelve lo que escribió en la salida estándar (vacío = fallo). */
function runTool(path: string, args: string[], cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const out: Buffer[] = [];
    let size = 0;
    const child = spawn(path, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { PATH: TOOL_PATH } });
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new ThumbnailError('failed', 'La miniatura tardó demasiado'))), TIMEOUT_MS);
    child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new ThumbnailError(e.code === 'ENOENT' ? 'unavailable' : 'failed', e.code === 'ENOENT' ? 'La herramienta de miniaturas no está instalada' : 'No se pudo generar la miniatura'))));
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_TOOL_OUTPUT) return finish(() => reject(new ThumbnailError('failed', 'La miniatura generada es demasiado grande')));
      out.push(d);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0 && size > 0) return finish(() => resolve(Buffer.concat(out)));
      finish(() => reject(new ThumbnailError('failed', 'No se pudo generar la miniatura')));
    });
  });
}

/** ffmpeg para videos y `pdftoppm` para PDF, más sharp para dejar todo igual. */
export class ToolThumbnailer implements Thumbnailer {
  readonly name = 'ffmpeg' as const;
  constructor(
    private readonly ffmpegPath: string,
    private readonly pdftoppmPath: string,
  ) {}

  async make(kind: ThumbnailKind, input: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'ss-thumb-'));
    try {
      const file = join(dir, kind === 'video' ? 'in.bin' : 'in.pdf');
      await writeFile(file, input, { mode: 0o600 });
      const raw = kind === 'video' ? await this.frame(file, dir) : await runTool(this.pdftoppmPath, ['-jpeg', '-singlefile', '-f', '1', '-l', '1', '-scale-to', String(THUMB_WIDTH * 2), file], dir);
      return await normalize(raw);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Un fotograma a 1 s; si el video es más corto, el primero. Solo lee el archivo local (ni listas ni direcciones). */
  private async frame(file: string, dir: string): Promise<Buffer> {
    const base = ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-an', '-sn'];
    const tail = ['-frames:v', '1', '-map_metadata', '-1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
    try {
      return await runTool(this.ffmpegPath, [...base, '-ss', '1', '-i', file, ...tail], dir);
    } catch (e) {
      if (!(e instanceof ThumbnailError) || e.code === 'unavailable') throw e;
      return runTool(this.ffmpegPath, [...base, '-i', file, ...tail], dir);
    }
  }
}
