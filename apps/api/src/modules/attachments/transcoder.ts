import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asNativeVoice, isNativeVoice } from './whatsapp-voice';

/**
 * Conversión de audio a OGG/Opus (M5.6d, ADR-50): los navegadores graban en WebM/Opus (o MP4/AAC en Safari) y WhatsApp pide OGG/Opus para las notas de voz. Puerto +
 * ffmpeg + uno de mentira + «ninguno». Sin conversor, las grabaciones que no vengan ya en un formato de WhatsApp se rechazan con una explicación.
 */
export class TranscodeError extends Error {
  constructor(
    readonly code: 'unavailable' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'TranscodeError';
  }
}

export interface AudioTranscoder {
  readonly name: 'ffmpeg' | 'fake' | 'none';
  /** Convierte el audio a OGG/Opus mono. Lanza `TranscodeError`: `unavailable` si no hay conversor, `failed` si el audio no se pudo leer. */
  toOggOpus(input: Buffer): Promise<Buffer>;
  /** Nota de voz con la forma exacta que graba WhatsApp (16 kHz), para el canal QR (ver `whatsapp-voice`). La que ya la tiene vuelve igual. Mismos errores. */
  toWhatsAppVoice(input: Buffer): Promise<Buffer>;
  /** Copia en M4A (AAC) de un audio OGG, para los navegadores que no reproducen OGG (iPhone con iOS anterior al 18.4). Solo acepta OGG. Mismos errores. */
  oggToM4a(input: Buffer): Promise<Buffer>;
}

export const AUDIO_TRANSCODER = Symbol('AUDIO_TRANSCODER');

export class NoTranscoder implements AudioTranscoder {
  readonly name = 'none' as const;
  toOggOpus(): Promise<Buffer> {
    return Promise.reject(new TranscodeError('unavailable', 'La conversión de audio no está disponible en este servidor'));
  }
  oggToM4a(): Promise<Buffer> {
    return this.toOggOpus();
  }
  toWhatsAppVoice(): Promise<Buffer> {
    return this.toOggOpus();
  }
}

/** Conversor de mentira: el resultado empieza por «OggS» y conserva el audio original; `down` simula que no hay conversor. */
export class FakeTranscoder implements AudioTranscoder {
  readonly name = 'fake' as const;
  down = false;
  readonly converted: number[] = [];
  toOggOpus(input: Buffer): Promise<Buffer> {
    if (this.down) return Promise.reject(new TranscodeError('unavailable', 'La conversión de audio no está disponible'));
    if (input.toString('latin1').includes('FAKE-BROKEN-AUDIO')) return Promise.reject(new TranscodeError('failed', 'No se pudo leer el audio'));
    this.converted.push(input.length);
    return Promise.resolve(Buffer.concat([Buffer.from('OggS'), Buffer.from([0, 2, 0, 0]), input]));
  }
  toWhatsAppVoice(input: Buffer): Promise<Buffer> {
    return this.toOggOpus(input);
  }
  readonly toM4a: number[] = [];
  oggToM4a(input: Buffer): Promise<Buffer> {
    if (this.down) return Promise.reject(new TranscodeError('unavailable', 'La conversión de audio no está disponible'));
    if (input.toString('latin1').includes('FAKE-BROKEN-AUDIO')) return Promise.reject(new TranscodeError('failed', 'No se pudo leer el audio'));
    this.toM4a.push(input.length);
    return Promise.resolve(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), input]));
  }
}

const MAX_OUTPUT = 20 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/**
 * ffmpeg como proceso hijo: el audio entra por la entrada estándar y el OGG/Opus sale por la salida estándar (nada toca el disco). Parámetros fijos, nunca construidos
 * con datos de la persona. Con tiempo máximo y tope de salida. La copia en M4A y la nota de voz para QR usan un archivo temporal (el M4A no se puede escribir ni, a veces, leer por una tubería): se
 * borra siempre. Como ese audio lo manda un cliente, se obliga a leerlo como OGG y solo desde la tubería (ni listas ni direcciones que el archivo quiera abrir).
 */
export class FfmpegTranscoder implements AudioTranscoder {
  readonly name = 'ffmpeg' as const;
  constructor(private readonly path: string) {}

  toOggOpus(input: Buffer): Promise<Buffer> {
    return this.run(['-i', 'pipe:0', '-vn', '-map_metadata', '-1', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-f', 'ogg', 'pipe:1'], input, true);
  }

  async toWhatsAppVoice(input: Buffer): Promise<Buffer> {
    if (isNativeVoice(input)) return input;
    // De un archivo y no de la tubería: un M4A o MP4 con el índice al final no se puede leer sin volver atrás
    const dir = await mkdtemp(join(tmpdir(), 'ss-voz-'));
    try {
      const source = join(dir, 'entrada');
      await writeFile(source, input);
      const ogg = await this.run(['-protocol_whitelist', 'file,pipe', '-i', source, '-vn', '-map_metadata', '-1', '-map_chapters', '-1', '-c:a', 'libopus', '-application', 'voip', '-frame_duration', '20', '-b:a', '24k', '-ar', '16000', '-ac', '1', '-avoid_negative_ts', 'make_zero', '-f', 'ogg', 'pipe:1'], Buffer.alloc(0), true);
      const voice = asNativeVoice(ogg);
      if (!voice) throw new TranscodeError('failed', 'No se pudo preparar la nota de voz');
      return voice;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async oggToM4a(input: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'ss-audio-'));
    try {
      const out = join(dir, 'audio.m4a');
      await this.run(['-protocol_whitelist', 'pipe,file', '-f', 'ogg', '-i', 'pipe:0', '-vn', '-map_metadata', '-1', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-movflags', '+faststart', '-fs', String(MAX_OUTPUT), '-f', 'mp4', '-y', out], input, false);
      const bytes = await readFile(out).catch(() => Buffer.alloc(0));
      if (bytes.length === 0) throw new TranscodeError('failed', 'No se pudo convertir el audio');
      return bytes;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Corre ffmpeg con parámetros fijos. `toStdout`: el resultado sale por la salida estándar (y no puede estar vacío). */
  private run(params: string[], input: Buffer, toStdout: boolean): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const args = ['-hide_banner', '-loglevel', 'error', ...params];
      let settled = false;
      const out: Buffer[] = [];
      let size = 0;
      const child = spawn(this.path, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new TranscodeError('failed', 'La conversión del audio tardó demasiado'))), TIMEOUT_MS);
      child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new TranscodeError(e.code === 'ENOENT' ? 'unavailable' : 'failed', e.code === 'ENOENT' ? 'La conversión de audio no está disponible en este servidor' : 'No se pudo convertir el audio'))));
      child.stdout.on('data', (d: Buffer) => {
        size += d.length;
        if (size > MAX_OUTPUT) return finish(() => reject(new TranscodeError('failed', 'El audio convertido es demasiado grande')));
        out.push(d);
      });
      child.on('close', (code) => {
        if (settled) return;
        if (code === 0 && (size > 0 || !toStdout)) return finish(() => resolve(Buffer.concat(out)));
        finish(() => reject(new TranscodeError('failed', 'No se pudo convertir el audio')));
      });
      child.stdin.on('error', () => undefined); // si ffmpeg cierra antes de leerlo todo, lo dice el código de salida
      child.stdin.end(input);
    });
  }
}
