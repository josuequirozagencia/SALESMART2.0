/**
 * El nombre de archivo que se le manda a Evolution (dominio puro).
 *
 * Evolution 2.3.7 ignora el `mimetype` que recibe y lo vuelve a calcular a partir de la EXTENSIÓN del nombre. Sin una extensión reconocida (por ejemplo un archivo de la biblioteca renombrado «UÑAS») el
 * tipo queda como el texto «false»: WhatsApp acepta el mensaje (un check) y no lo entrega nunca. Por eso el nombre sale SIEMPRE con la extensión que corresponde al contenido.
 */

/** Las extensiones válidas de cada tipo que se puede enviar; la primera es la que se añade cuando falta. */
const EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  // Una foto enviada como archivo (documento) conserva su formato
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'video/mp4': ['mp4'],
  'video/3gpp': ['3gp', '3gpp'],
  'application/pdf': ['pdf'],
  'application/msword': ['doc'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'text/plain': ['txt', 'csv'],
};

/** Terminaciones de imagen que se reemplazan por «.jpg» (para no dejar «foto.png.jpg»). */
const IMAGE_ENDING = /\.(jpe?g|png|webp|gif|heic|heif)$/i;

export function evolutionFile(kind: 'image' | 'video' | 'document', mimeType: string, filename: string | null): { fileName: string | undefined; mimeType: string } {
  const name = (filename ?? '').trim();
  // Evolution convierte TODA imagen a JPEG antes de enviarla: el nombre y el tipo deben decir JPEG
  if (kind === 'image') return { fileName: `${name.replace(IMAGE_ENDING, '') || 'imagen'}.jpg`, mimeType: 'image/jpeg' };
  const valid = EXTENSIONS[mimeType.toLowerCase()];
  if (!valid) return { fileName: name || undefined, mimeType };
  const lower = name.toLowerCase();
  if (valid.some((ext) => lower.endsWith(`.${ext}`) && lower.length > ext.length + 1)) return { fileName: name, mimeType };
  return { fileName: `${name || (kind === 'video' ? 'video' : 'documento')}.${valid[0]!}`, mimeType };
}
