import type { IgnoredReason } from '../channels';

/**
 * El renglón del registro de cada aviso de Zernio (ADR-82, V30). Puro. El resultado va EN EL TEXTO porque es lo único que se ve de un vistazo en el registro del servidor: todos los avisos se
 * responden con 200, así que un aviso descartado solo se distingue aquí. Nunca lleva datos del aviso: solo palabras de estas listas.
 */
export type SocialInboundOutcome = 'stored' | 'duplicate' | 'disconnected' | 'ignored' | 'unknown_account' | 'mismatch' | 'test';

/** `sin_ruta`: nadie tiene la cuenta. `ruta_sin_ficha` y `cuenta_desconectada`: la empresa de la ruta no la tiene conectada. `sin_canal`: no tiene conexión en la bandeja. `sin_mensaje`: un aviso esperado que no trae nada que guardar. */
export type SocialInboundDetail = 'sin_ruta' | 'ruta_sin_ficha' | 'cuenta_desconectada' | 'sin_canal' | 'sin_mensaje' | IgnoredReason;

export interface SocialNoticeLine {
  readonly level: 'info' | 'warn';
  readonly message: string;
}

export function socialNoticeLine(outcome: SocialInboundOutcome, detail?: SocialInboundDetail): SocialNoticeLine {
  // Lo que indica que un mensaje de un cliente puede estar perdiéndose
  const lost = outcome === 'unknown_account' || outcome === 'mismatch' || (outcome === 'ignored' && (detail === 'malformed' || detail === 'no_phone'));
  return { level: lost ? 'warn' : 'info', message: `aviso de Zernio: ${outcome}${detail ? `(${detail})` : ''}` };
}

/** Los últimos 8 caracteres del identificador de la cuenta en Zernio: bastan para encontrarla allí. Entero, el redactor de registros podría borrar sus tramos de cifras creyendo que son un teléfono. */
export const accountTail = (accountId: string): string => accountId.slice(-8);
