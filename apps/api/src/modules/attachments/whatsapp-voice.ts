/**
 * La nota de voz tal como la graba el propio WhatsApp. Puro, sin ffmpeg.
 *
 * Por WhatsApp QR el archivo llega al teléfono EXACTAMENTE como lo enviamos: nadie lo vuelve a codificar por el camino. Un OGG/Opus válido, pero con la forma que le da ffmpeg (48 kHz de banda completa,
 * un cuadro de 20 ms por paquete y la firma «Lavf»), se entrega y se oye en WhatsApp Web, y en algunos teléfonos da error al abrirlo. WhatsApp graba en 16 kHz, agrupa seis cuadros de 20 ms por paquete
 * (Opus «código 3», RFC 6716 §3.2.5) y firma «WhatsApp» sin comentarios. Aquí se reescribe el contenedor con esa forma; el audio en sí no se toca.
 */
const VENDOR = 'WhatsApp';
const FRAMES_PER_PACKET = 6;
const PACKETS_PER_PAGE = 8;
/** 20 ms a 48 kHz: la posición de un OGG/Opus se cuenta siempre a 48 kHz, sea cual sea la frecuencia grabada. */
const FRAME_SAMPLES = 960;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

export function oggCrc(page: Buffer): number {
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
}

/** Los paquetes de un OGG de una sola pista y la posición final. null = no es un OGG completo. */
export function readOgg(b: Buffer): { packets: Buffer[]; granule: bigint } | null {
  const packets: Buffer[] = [];
  let partial: Buffer[] = [];
  let granule = 0n;
  let at = 0;
  while (at < b.length) {
    if (at + 27 > b.length || b.toString('latin1', at, at + 4) !== 'OggS') return null;
    const segments = b[at + 26]!;
    let data = at + 27 + segments;
    if (data > b.length) return null;
    const position = b.readBigInt64LE(at + 6);
    if (position >= 0n) granule = position;
    for (let i = 0; i < segments; i++) {
      const size = b[at + 27 + i]!;
      if (data + size > b.length) return null;
      partial.push(b.subarray(data, data + size));
      data += size;
      if (size < 255) {
        packets.push(Buffer.concat(partial));
        partial = [];
      }
    }
    at = data;
  }
  return partial.length === 0 ? { packets, granule } : null;
}

function writePage(packets: readonly Buffer[], granule: bigint, serial: number, sequence: number, flags: number): Buffer {
  const lacing = packets.flatMap((p) => [...new Array<number>(Math.floor(p.length / 255)).fill(255), p.length % 255]);
  const page = Buffer.concat([Buffer.alloc(27), Buffer.from(lacing), ...packets]);
  page.write('OggS', 0, 'latin1');
  page[5] = flags;
  page.writeBigInt64LE(granule, 6);
  page.writeUInt32LE(serial, 14);
  page.writeUInt32LE(sequence, 18);
  page[26] = lacing.length;
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/** El largo de un cuadro dentro de un paquete (RFC 6716 §3.2.1): un byte hasta 251, dos desde 252. */
const frameLength = (n: number): Buffer => (n < 252 ? Buffer.from([n]) : Buffer.from([252 + (n & 3), (n - 252 - (n & 3)) >> 2]));

/** Varios cuadros en un solo paquete de largo variable (código 3). */
function pack(toc: number, frames: readonly Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([toc | 3, 0x80 | frames.length]), ...frames.slice(0, -1).map((f) => frameLength(f.length)), ...frames]);
}

/** ¿Ya la grabó WhatsApp (por ejemplo, un audio reenviado)? Entonces se envía tal cual. */
export function isNativeVoice(b: Buffer): boolean {
  const at = b.subarray(0, 1024).indexOf('OpusTags', 0, 'latin1');
  return at >= 0 && b.length >= at + 12 + VENDOR.length && b.readUInt32LE(at + 8) === VENDOR.length && b.toString('latin1', at + 12, at + 12 + VENDOR.length) === VENDOR;
}

/**
 * Reescribe un OGG/Opus mono de cuadros de 20 ms con la forma de una nota de voz de WhatsApp. Devuelve null si el archivo no es lo que se espera (dañado, estéreo, otra duración de cuadro): quien llama
 * decide qué hacer, nunca sale un archivo a medias.
 */
export function asNativeVoice(b: Buffer): Buffer | null {
  const ogg = readOgg(b);
  if (!ogg || ogg.packets.length < 3) return null;
  const [head, tags, ...audio] = ogg.packets as [Buffer, Buffer, ...Buffer[]];
  if (head.length < 19 || head.toString('latin1', 0, 8) !== 'OpusHead' || head[9] !== 1 || tags.toString('latin1', 0, 8) !== 'OpusTags') return null;

  const groups: { toc: number; frames: Buffer[] }[] = [];
  for (const p of audio) {
    const toc = p[0];
    // Solo paquetes de un cuadro (código 0), mono y de 20 ms: SILK (0–11), híbrido (12–15) o CELT (16–31)
    if (toc === undefined || (toc & 7) !== 0) return null;
    const config = toc >> 3;
    if (!(config < 12 ? config % 4 === 1 : config < 16 ? config % 2 === 1 : config % 4 === 3)) return null;
    const last = groups[groups.length - 1];
    if (last && last.toc === toc && last.frames.length < FRAMES_PER_PACKET) last.frames.push(p.subarray(1));
    else groups.push({ toc, frames: [p.subarray(1)] });
  }

  const vendor = Buffer.alloc(12 + VENDOR.length + 4);
  vendor.write('OpusTags', 0, 'latin1');
  vendor.writeUInt32LE(VENDOR.length, 8);
  vendor.write(VENDOR, 12, 'latin1');
  const serial = b.readUInt32LE(14);
  const pages = [writePage([head], 0n, serial, 0, 2), writePage([vendor], 0n, serial, 1, 0)];
  let frames = 0;
  for (let i = 0; i < groups.length; i += PACKETS_PER_PAGE) {
    const chunk = groups.slice(i, i + PACKETS_PER_PAGE);
    frames += chunk.reduce((n, g) => n + g.frames.length, 0);
    const end = i + PACKETS_PER_PAGE >= groups.length;
    // La última página conserva la posición final del original: así se recorta el relleno del último cuadro
    pages.push(writePage(chunk.map((g) => pack(g.toc, g.frames)), end ? ogg.granule : BigInt(frames * FRAME_SAMPLES), serial, pages.length, end ? 4 : 0));
  }
  return Buffer.concat(pages);
}
