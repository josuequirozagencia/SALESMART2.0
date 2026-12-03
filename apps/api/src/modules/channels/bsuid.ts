/**
 * BSUID (ADR-81): el identificador de una persona para un negocio en WhatsApp oficial. Es el código ISO del país, un punto y hasta 128 letras o dígitos; el «padre» (portafolios vinculados) lleva `ENT.`.
 * Lo que no tenga esa forma se ignora.
 */
export const BSUID_RE = /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/;

export const bsuidOf = (v: unknown): string | null => (typeof v === 'string' && BSUID_RE.test(v) ? v : null);

/** El identificador de una conversación cuando sirve como teléfono de destino; un BSUID no lo es (hasta que se envíe por identificador, 81.2). */
export const phonePeer = (peer: string | null): string | null => (peer && !BSUID_RE.test(peer) ? peer : null);
