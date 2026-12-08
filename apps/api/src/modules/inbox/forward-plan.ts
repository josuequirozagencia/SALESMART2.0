/**
 * Qué se puede reenviar a otra conversación (menú de mensajes, Fase 2). Pura. El texto (también el de una plantilla o la respuesta a un botón) sale como texto normal; las fotos, videos,
 * audios y documentos, como una copia del archivo. Las notas internas, las ubicaciones, las tarjetas de contacto y los stickers no se reenvían.
 */
export type ForwardPlan =
  | { type: 'text'; text: string }
  | { type: 'file'; caption: string | null }
  | { type: 'none'; reason: 'unsupported' | 'empty' | 'too_long' };

const TEXT_KINDS = new Set(['text', 'template', 'interactive', 'button']);
const FILE_KINDS = new Set(['image', 'video', 'audio', 'document']);

export function forwardPlan(m: { kind: string; body: string | null }, maxLength: number): ForwardPlan {
  const body = m.body?.trim() ? m.body : null;
  if (body !== null && body.length > maxLength) return { type: 'none', reason: 'too_long' };
  if (TEXT_KINDS.has(m.kind)) return body === null ? { type: 'none', reason: 'empty' } : { type: 'text', text: body };
  // Un audio nunca lleva pie
  if (FILE_KINDS.has(m.kind)) return { type: 'file', caption: m.kind === 'audio' ? null : body };
  return { type: 'none', reason: 'unsupported' };
}
