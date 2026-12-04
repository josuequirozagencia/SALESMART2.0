/**
 * ¿Lo escribió una persona en ese momento? Es lo único que Meta deja salir en Messenger e Instagram pasadas las 24 h (ADR-82). Un programado lo escribió una persona, pero ANTES: no cuenta.
 */
export const typedByPerson = (m: { senderType: string; meta: Record<string, unknown> }): boolean => m.senderType === 'human' && m.meta['scheduled'] !== true;
