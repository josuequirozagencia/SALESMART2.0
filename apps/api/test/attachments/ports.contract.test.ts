// Contratos de los puertos de M5.6d (ADR-50): almacenamiento, antivirus y conversor de audio. Cada adaptador real se prueba contra un servidor simulado
// (S3 por HTTP, clamd por TCP) y debe comportarse igual que su fake. NINGUNO se ha probado todavía contra el servicio real.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { createServer as createTcp, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClamAvScanner, EICAR, FakeScanner, NoScanner, ScanError, type VirusScanner } from '../../src/modules/attachments/scanner';
import { FakeStorage } from '../../src/modules/attachments/storage.fake';
import { StorageError, type StorageAdapter } from '../../src/modules/attachments/storage.port';
import { S3Storage } from '../../src/modules/attachments/storage.s3';
import { FakeTranscoder, FfmpegTranscoder, NoTranscoder, TranscodeError, type AudioTranscoder } from '../../src/modules/attachments/transcoder';
import { asNativeVoice, isNativeVoice, readOgg } from '../../src/modules/attachments/whatsapp-voice';

const SECRET = 'clave-secreta-de-prueba-0123456789abcdef';
const ACCESS = 'AKIAPRUEBA0123456789';
const KEY = 'org/0190a000-0000-7000-8000-000000000001/attachments/0190a000-0000-7000-8000-0000000000aa';

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

// ═════════════════════════════════════════════════════════════════════════════
// Almacenamiento
// ═════════════════════════════════════════════════════════════════════════════
const store = new Map<string, { body: Buffer; type: string }>();
let s3Mode: 'ok' | 'denied' | 'down' | 'unauthorized' | 'nobucket' = 'ok';
let s3: HttpServer;
let s3Origin = '';

function s3Handler(): HttpServer {
  return createHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const key = decodeURIComponent(url.pathname).replace(/^\/bucket-de-prueba\//, '');
      const xml = (status: number, code: string): void => {
        res.writeHead(status, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
      };
      if (s3Mode === 'denied') return xml(403, 'AccessDenied');
      if (s3Mode === 'down') return xml(500, 'InternalError');
      if (s3Mode === 'unauthorized') return xml(401, 'Unauthorized');
      if (s3Mode === 'nobucket') return xml(404, 'NoSuchBucket');
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, Number(url.searchParams.get('max-keys') ?? 1000));
        res.writeHead(200, { 'content-type': 'application/xml' });
        return void res.end(`<?xml version="1.0"?><ListBucketResult><Name>bucket-de-prueba</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
      }
      if (req.method === 'POST' && url.searchParams.has('delete')) {
        for (const m of Buffer.concat(chunks).toString('utf8').matchAll(/<Key>([^<]*)<\/Key>/g)) store.delete(m[1] ?? '');
        res.writeHead(200, { 'content-type': 'application/xml' });
        return void res.end('<?xml version="1.0"?><DeleteResult></DeleteResult>');
      }
      if (req.method === 'PUT') {
        store.set(key, { body: Buffer.concat(chunks), type: String(req.headers['content-type'] ?? '') });
        res.writeHead(200, { etag: '"abc"' });
        return void res.end();
      }
      if (req.method === 'GET') {
        const o = store.get(key);
        if (!o) return xml(404, 'NoSuchKey');
        res.writeHead(200, { 'content-type': o.type, 'content-length': o.body.length });
        return void res.end(o.body);
      }
      if (req.method === 'DELETE') {
        store.delete(key);
        res.writeHead(204);
        return void res.end();
      }
      res.writeHead(405);
      res.end();
    });
  });
}

beforeAll(async () => {
  s3 = s3Handler();
  await new Promise<void>((r) => s3.listen(0, '127.0.0.1', r));
  s3Origin = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => {
    s3.closeAllConnections();
    s3.close(() => r());
  });
});

function storageContract(name: string, make: () => StorageAdapter, opts: { signedHost: () => string }): void {
  describe(`contrato StorageAdapter · ${name}`, () => {
    it('guarda y lee el mismo contenido', async () => {
      const s = make();
      const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0, 255]);
      await s.put(KEY, body, 'image/jpeg');
      expect((await s.get(KEY)).equals(body)).toBe(true);
    });

    it('sube un archivo del disco y se lee igual; el archivo local queda intacto', async () => {
      const s = make();
      const dir = await mkdtemp(join(tmpdir(), 'ss-put-'));
      try {
        const path = join(dir, 'paquete.zip');
        const body = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
        await writeFile(path, body);
        await s.putFile(`${KEY}-archivo`, path, 'application/zip');
        expect((await s.get(`${KEY}-archivo`)).equals(body)).toBe(true);
        expect((await readFile(path)).equals(body)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('deleteByPrefix borra TODO lo que cuelga del prefijo y nada más (ni el vecino de nombre parecido), y countByPrefix lo comprueba', async () => {
      const s = make();
      const P = 'org/0190a000-0000-7000-8000-0000000000f1/';
      const mine = [`${P}attachments/a`, `${P}exports/e1/parte-001.zip`, `${P}b`];
      const others = ['org/0190a000-0000-7000-8000-0000000000f10/x', 'org/0190a000-0000-7000-8000-0000000000f2/y'];
      for (const k of [...mine, ...others]) await s.put(k, Buffer.from('x'), 'text/plain');
      expect(await s.countByPrefix(P)).toBe(3);
      expect(await s.deleteByPrefix(P)).toBe(3);
      expect(await s.countByPrefix(P)).toBe(0);
      expect(await s.deleteByPrefix(P)).toBe(0); // idempotente
      for (const k of mine) expect(((await errorOf(s.get(k))) as StorageError).code).toBe('not_found');
      for (const k of others) expect((await s.get(k)).toString()).toBe('x');
    });

    it('deleteByPrefix y countByPrefix rechazan prefijos peligrosos (vacío, sin barra final, raíz o con ..)', async () => {
      const s = make();
      await s.put(`${KEY}-vivo`, Buffer.from('x'), 'text/plain');
      for (const bad of ['', 'org', 'org/', '/', '../', 'org/../', 'org//x/']) {
        expect(await errorOf(s.deleteByPrefix(bad)), `«${bad}»`).toBeInstanceOf(StorageError);
        expect(await errorOf(s.countByPrefix(bad)), `«${bad}»`).toBeInstanceOf(StorageError);
      }
      expect((await s.get(`${KEY}-vivo`)).toString()).toBe('x');
    });

    it('leer lo que no existe es not_found', async () => {
      const s = make();
      const e = await errorOf(s.get(`${KEY}-no-existe`));
      expect(e).toBeInstanceOf(StorageError);
      expect((e as StorageError).code).toBe('not_found');
    });

    it('borrar quita el archivo y borrar uno que no existe no es un error', async () => {
      const s = make();
      await s.put(`${KEY}-borrar`, Buffer.from('x'), 'text/plain');
      await s.delete(`${KEY}-borrar`);
      expect(((await errorOf(s.get(`${KEY}-borrar`))) as StorageError).code).toBe('not_found');
      await expect(s.delete(`${KEY}-borrar`)).resolves.toBeUndefined();
    });

    it('la URL firmada apunta a la clave, caduca y dice si se muestra o se descarga; nunca lleva el secreto', async () => {
      const s = make();
      const inline = await s.signedUrl(KEY, { expiresInSeconds: 300, contentType: 'image/jpeg', disposition: 'inline', filename: 'foto.jpg' });
      const download = await s.signedUrl(KEY, { expiresInSeconds: 300, contentType: 'application/pdf', disposition: 'attachment', filename: 'Lista de precios ñandú.pdf' });
      for (const url of [inline, download]) {
        expect(url.startsWith(opts.signedHost())).toBe(true);
        expect(url).toContain(KEY);
        expect(url).not.toContain(SECRET);
      }
      expect(decodeURIComponent(inline)).toContain('inline');
      expect(decodeURIComponent(download)).toContain('attachment');
      expect(download).toMatch(/300|expires/i);
      // dos peticiones distintas dan firmas distintas cuando hay firma real (disposición y tipo forman parte de ella)
      expect(inline).not.toBe(download);
    });
  });
}

storageContract('fake', () => new FakeStorage(), { signedHost: () => 'https://fake-storage.test/' });
storageContract('S3 compatible (servidor simulado)', () => new S3Storage({ endpoint: s3Origin, region: 'us-east-1', bucket: 'bucket-de-prueba', accessKeyId: ACCESS, secretAccessKey: SECRET }), { signedHost: () => `${s3Origin}/bucket-de-prueba/` });

describe('S3Storage · errores', () => {
  const adapter = (endpoint = s3Origin): S3Storage => new S3Storage({ endpoint, region: 'us-east-1', bucket: 'bucket-de-prueba', accessKeyId: ACCESS, secretAccessKey: SECRET });

  it('credenciales rechazadas → not_configured (con el mensaje de dónde arreglarlo), sin filtrar las claves', async () => {
    s3Mode = 'denied';
    try {
      const e = (await errorOf(adapter().put(KEY, Buffer.from('x'), 'text/plain'))) as StorageError;
      expect(e).toBeInstanceOf(StorageError);
      expect(e.code).toBe('not_configured');
      expect(e.message).toContain('Proveedores');
      expect(`${e.message} ${e.stack ?? ''}`).not.toContain(SECRET);
      expect(`${e.message} ${e.stack ?? ''}`).not.toContain(ACCESS);
    } finally {
      s3Mode = 'ok';
    }
  });

  it('R2 responde 401 («Unauthorized») cuando la llave no vale: también es not_configured, no «no respondió»', async () => {
    s3Mode = 'unauthorized';
    try {
      const e = (await errorOf(adapter().put(KEY, Buffer.from('x'), 'text/plain'))) as StorageError;
      expect(e.code).toBe('not_configured');
      expect(e.message).toContain('credenciales');
    } finally {
      s3Mode = 'ok';
    }
  });

  it('un bucket que no existe (o al que la llave no llega) es not_configured con su propio mensaje, no «el archivo no existe»', async () => {
    s3Mode = 'nobucket';
    try {
      const e = (await errorOf(adapter().put(KEY, Buffer.from('x'), 'text/plain'))) as StorageError;
      expect(e.code).toBe('not_configured');
      expect(e.message).toContain('bucket');
      expect(e.detail).toContain('NoSuchBucket');
    } finally {
      s3Mode = 'ok';
    }
  });

  it('el detalle para el registro dice qué respondió el almacenamiento y NO lleva las claves; el mensaje para la persona no lo lleva', async () => {
    s3Mode = 'down';
    try {
      const e = (await errorOf(adapter().get(KEY))) as StorageError;
      expect(e.code).toBe('unavailable');
      expect(e.detail).toMatch(/http=500/);
      expect(`${e.detail} ${e.message}`).not.toContain(SECRET);
      expect(`${e.detail} ${e.message}`).not.toContain(ACCESS);
      expect(e.message).toBe('El almacenamiento no respondió');
    } finally {
      s3Mode = 'ok';
    }
  });

  it('el servicio caído (500) o sin conexión → unavailable', async () => {
    s3Mode = 'down';
    try {
      expect(((await errorOf(adapter().get(KEY))) as StorageError).code).toBe('unavailable');
    } finally {
      s3Mode = 'ok';
    }
    expect(((await errorOf(adapter('http://127.0.0.1:1').get(KEY))) as StorageError).code).toBe('unavailable');
  });

  it('guarda el tipo de contenido que se le indica', async () => {
    await adapter().put(`${KEY}-tipo`, Buffer.from('%PDF-1.4'), 'application/pdf');
    expect(store.get(`${KEY}-tipo`)?.type).toBe('application/pdf');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Antivirus (ClamAV por TCP)
// ═════════════════════════════════════════════════════════════════════════════
let clam: TcpServer;
let clamPort = 0;
let clamMode: 'ok' | 'error' | 'garbage' = 'ok';
const clamReceived: number[] = [];
const clamCommands: string[] = [];

/** clamd simulado: entiende `zINSTREAM\0`, lee trozos con su largo (4 bytes) hasta el largo 0 y responde. */
function clamHandler(socket: Socket): void {
  let buf = Buffer.alloc(0);
  let started = false;
  let total = 0;
  let content = Buffer.alloc(0);
  socket.on('error', () => undefined);
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!started) {
      const nul = buf.indexOf(0);
      if (nul < 0) return;
      clamCommands.push(buf.subarray(0, nul).toString('latin1'));
      buf = buf.subarray(nul + 1);
      started = true;
    }
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (len === 0) {
        clamReceived.push(total);
        const reply = clamMode === 'error' ? 'INSTREAM size limit exceeded. ERROR' : clamMode === 'garbage' ? 'lo que sea' : content.includes(Buffer.from(EICAR, 'latin1')) ? 'stream: Eicar-Test-Signature FOUND' : 'stream: OK';
        socket.end(`${reply}\0`);
        return;
      }
      if (buf.length < 4 + len) return;
      content = Buffer.concat([content, buf.subarray(4, 4 + len)]);
      total += len;
      buf = buf.subarray(4 + len);
    }
  });
}

beforeAll(async () => {
  clam = createTcp(clamHandler);
  await new Promise<void>((r) => clam.listen(0, '127.0.0.1', r));
  clamPort = (clam.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((r) => clam.close(() => r()));
});

function scannerContract(name: string, make: () => VirusScanner): void {
  describe(`contrato VirusScanner · ${name}`, () => {
    it('un archivo limpio sale limpio', async () => {
      expect(await make().scan(Buffer.from('%PDF-1.4 contenido normal'))).toEqual({ status: 'clean' });
    });
    it('la cadena de prueba EICAR se detecta, con el nombre de la firma', async () => {
      const r = await make().scan(Buffer.from(EICAR, 'latin1'));
      expect(r.status).toBe('infected');
      if (r.status === 'infected') expect(r.signature.length).toBeGreaterThan(0);
    });
    it('EICAR escondida dentro de un archivo más grande también se detecta', async () => {
      const big = Buffer.concat([Buffer.alloc(200_000, 0x41), Buffer.from(EICAR, 'latin1'), Buffer.alloc(100_000, 0x42)]);
      expect((await make().scan(big)).status).toBe('infected');
    });
  });
}
scannerContract('fake', () => new FakeScanner());
scannerContract('ClamAV (clamd simulado)', () => new ClamAvScanner('127.0.0.1', clamPort));

describe('ClamAvScanner · protocolo y errores', () => {
  it('manda zINSTREAM y el archivo completo en trozos con su largo (un archivo de 200 KB llega entero)', async () => {
    clamMode = 'ok';
    clamReceived.length = 0;
    clamCommands.length = 0;
    await new ClamAvScanner('127.0.0.1', clamPort).scan(Buffer.alloc(200_000, 7));
    expect(clamCommands).toEqual(['zINSTREAM']);
    expect(clamReceived).toEqual([200_000]);
  });

  it('un error de clamd, una respuesta rara o ningún servidor son ScanError (el archivo NO se da por limpio)', async () => {
    clamMode = 'error';
    expect(await errorOf(new ClamAvScanner('127.0.0.1', clamPort).scan(Buffer.from('x')))).toBeInstanceOf(ScanError);
    clamMode = 'garbage';
    expect(await errorOf(new ClamAvScanner('127.0.0.1', clamPort).scan(Buffer.from('x')))).toBeInstanceOf(ScanError);
    clamMode = 'ok';
    expect(await errorOf(new ClamAvScanner('127.0.0.1', 1).scan(Buffer.from('x')))).toBeInstanceOf(ScanError);
  });

  it('el fake caído también lanza ScanError y «sin antivirus» deja el archivo sin revisar (skipped), nunca limpio', async () => {
    const f = new FakeScanner();
    f.down = true;
    expect(await errorOf(f.scan(Buffer.from('x')))).toBeInstanceOf(ScanError);
    expect(await new NoScanner().scan()).toEqual({ status: 'skipped' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Conversor de audio
// ═════════════════════════════════════════════════════════════════════════════
describe('AudioTranscoder', () => {
  const code = async (t: AudioTranscoder, input = Buffer.from('audio')): Promise<string> => {
    const e = await errorOf(t.toOggOpus(input));
    return e instanceof TranscodeError ? e.code : 'ok';
  };

  it('el fake devuelve un OGG (empieza por OggS) y el audio roto o sin conversor se distinguen', async () => {
    const f = new FakeTranscoder();
    const out = await f.toOggOpus(Buffer.from('audio'));
    expect(out.subarray(0, 4).toString('latin1')).toBe('OggS');
    expect(await code(f, Buffer.from('FAKE-BROKEN-AUDIO'))).toBe('failed');
    f.down = true;
    expect(await code(f)).toBe('unavailable');
  });

  it('sin conversor configurado: unavailable', async () => {
    expect(await code(new NoTranscoder())).toBe('unavailable');
  });

  it('copia M4A: el fake devuelve un MP4 (ftyp); roto, sin conversor y ffmpeg ausente o que falla se distinguen igual', async () => {
    const m4a = async (t: AudioTranscoder, input = Buffer.from('audio')): Promise<string> => {
      const e = await errorOf(t.oggToM4a(input));
      return e instanceof TranscodeError ? e.code : 'ok';
    };
    expect((await new FakeTranscoder().oggToM4a(Buffer.from('audio'))).subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect(await m4a(new FakeTranscoder(), Buffer.from('FAKE-BROKEN-AUDIO'))).toBe('failed');
    expect(await m4a(new NoTranscoder())).toBe('unavailable');
    expect(await m4a(new FfmpegTranscoder('/ruta/que/no/existe/ffmpeg'))).toBe('unavailable');
    expect(await m4a(new FfmpegTranscoder(process.execPath))).toBe('failed');
  });

  // Con ffmpeg de verdad (la CI lo exige con REQUIRE_FFMPEG=1; en una máquina sin él se omite)
  const real = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  it.skipIf(!real && process.env['REQUIRE_FFMPEG'] !== '1')('ffmpeg real: una nota de voz OGG/Opus sale como M4A reproducible; lo que no es OGG se rechaza', async () => {
    const ogg = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'], { maxBuffer: 5_000_000 });
    expect(ogg.status).toBe(0);
    const t = new FfmpegTranscoder('ffmpeg');
    const out = await t.oggToM4a(ogg.stdout);
    expect(out.subarray(4, 8).toString('latin1')).toBe('ftyp');
    // «faststart»: el índice va antes de los datos, para que se pueda reproducir mientras se descarga
    expect(out.indexOf('moov')).toBeLessThan(out.indexOf('mdat'));
    // Una lista de reproducción disfrazada de audio no se interpreta
    expect(await errorOf(t.oggToM4a(Buffer.from('#EXTM3U\nhttp://127.0.0.1:1/x.ts\n')))).toBeInstanceOf(TranscodeError);
    // Lo que graba un teléfono Android (WebM/Opus) sale como la nota de voz OGG que WhatsApp entiende
    const webm = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'], { maxBuffer: 5_000_000 });
    expect(webm.status).toBe(0);
    expect((await t.toOggOpus(webm.stdout)).subarray(0, 4).toString('latin1')).toBe('OggS');
    // El grabador sigue convirtiendo a OGG como antes
    expect((await t.toOggOpus(out)).subarray(0, 4).toString('latin1')).toBe('OggS');
  });

  it.skipIf(!real && process.env['REQUIRE_FFMPEG'] !== '1')('ffmpeg real: la nota de voz para QR sale con la forma de WhatsApp desde WebM, M4A con el índice al final, MP3 y OGG de 48 kHz', async () => {
    const t = new FfmpegTranscoder('ffmpeg');
    const dir = mkdtempSync(join(tmpdir(), 'ss-prueba-'));
    try {
      for (const [ext, codec] of [['webm', 'libopus'], ['m4a', 'aac'], ['mp3', 'libmp3lame'], ['ogg', 'libopus']] as const) {
        const path = join(dir, `a.${ext}`);
        expect(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ar', '48000', '-c:a', codec, path]).status, ext).toBe(0);
        const out = await t.toWhatsAppVoice(readFileSync(path));
        const ogg = readOgg(out)!;
        expect(ogg.packets[0]!.readUInt32LE(12), ext).toBe(16000);
        expect(isNativeVoice(out), ext).toBe(true);
        expect(ogg.packets.slice(2, -1).filter((p) => (p[0]! & 3) === 3).length, ext).toBeGreaterThan(20);
        // Se decodifica entera y sin un solo aviso, y dura lo mismo
        const check = spawnSync('ffmpeg', ['-hide_banner', '-v', 'warning', '-i', 'pipe:0', '-f', 's16le', '-ar', '16000', '-ac', '1', 'pipe:1'], { input: out, maxBuffer: 5_000_000 });
        expect(check.stderr.toString(), ext).toBe('');
        expect(Math.abs(check.stdout.length / 32000 - 3), ext).toBeLessThan(0.15);
        // Lo que ya tiene la forma de WhatsApp (un audio reenviado) no se toca
        expect(await t.toWhatsAppVoice(out), ext).toBe(out);
      }
      expect(await errorOf(t.toWhatsAppVoice(Buffer.from('esto no es audio')))).toBeInstanceOf(TranscodeError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('la forma de WhatsApp: un OGG cortado, estéreo o que no es OGG no se reescribe', () => {
    expect(asNativeVoice(Buffer.from('no es un ogg'))).toBeNull();
    expect(asNativeVoice(Buffer.from('OggS'))).toBeNull();
    expect(isNativeVoice(Buffer.from('OggS'))).toBe(false);
  });

  it('ffmpeg que no existe en el servidor: unavailable; un programa que falla: failed (nunca se cuelga ni lanza otra cosa)', async () => {
    expect(await code(new FfmpegTranscoder('/ruta/que/no/existe/ffmpeg'))).toBe('unavailable');
    // node recibe los argumentos de ffmpeg, no los entiende y sale con error
    expect(await code(new FfmpegTranscoder(process.execPath))).toBe('failed');
  });
});
