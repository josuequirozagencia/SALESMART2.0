/**
 * La transparencia de una imagen que sale por WhatsApp QR.
 *
 * Evolution 2.3.7 convierte TODA imagen a JPEG antes de enviarla y el JPEG no admite transparencia: lo transparente sale NEGRO. Por eso, antes de entregársela, un PNG con transparencia se pone sobre
 * fondo blanco. El archivo guardado no cambia; quien necesite conservar la transparencia lo envía como archivo (documento), que Evolution no convierte.
 */
import sharp from 'sharp';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/** Los bytes que se le entregan a Evolution para una imagen: un JPEG sobre blanco si es un PNG con zonas transparentes; si no, los mismos. Una imagen que no se puede leer pasa tal cual. */
export async function onWhiteBackground(bytes: Buffer): Promise<Buffer> {
  if (!bytes.subarray(0, 4).equals(PNG_SIGNATURE)) return bytes;
  try {
    if ((await sharp(bytes).stats()).isOpaque) return bytes;
    return await sharp(bytes).flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer();
  } catch {
    return bytes;
  }
}
