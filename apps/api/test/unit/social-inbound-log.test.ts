// V30 — El renglón del registro de cada aviso de Zernio: el resultado va en el texto y lo que puede estar perdiendo mensajes sale como advertencia.
import { describe, expect, it } from 'vitest';
import { redactPii } from '../../src/logger';
import { accountTail, socialNoticeLine, type SocialInboundDetail, type SocialInboundOutcome } from '../../src/modules/social/social-inbound-log';

describe('registro de los avisos de Zernio', () => {
  const cases: Array<[SocialInboundOutcome, SocialInboundDetail | undefined, 'info' | 'warn', string]> = [
    ['stored', undefined, 'info', 'aviso de Zernio: stored'],
    ['duplicate', undefined, 'info', 'aviso de Zernio: duplicate'],
    ['test', undefined, 'info', 'aviso de Zernio: test'],
    ['disconnected', undefined, 'info', 'aviso de Zernio: disconnected'],
    ['unknown_account', 'sin_ruta', 'warn', 'aviso de Zernio: unknown_account(sin_ruta)'],
    ['unknown_account', 'ruta_sin_ficha', 'warn', 'aviso de Zernio: unknown_account(ruta_sin_ficha)'],
    ['unknown_account', 'cuenta_desconectada', 'warn', 'aviso de Zernio: unknown_account(cuenta_desconectada)'],
    ['mismatch', undefined, 'warn', 'aviso de Zernio: mismatch'],
    ['ignored', 'malformed', 'warn', 'aviso de Zernio: ignored(malformed)'],
    ['ignored', 'no_phone', 'warn', 'aviso de Zernio: ignored(no_phone)'],
    ['ignored', 'unsupported', 'info', 'aviso de Zernio: ignored(unsupported)'],
    ['ignored', 'receipt', 'info', 'aviso de Zernio: ignored(receipt)'],
    ['ignored', 'group', 'info', 'aviso de Zernio: ignored(group)'],
    ['ignored', 'sin_canal', 'info', 'aviso de Zernio: ignored(sin_canal)'],
    ['ignored', 'sin_mensaje', 'info', 'aviso de Zernio: ignored(sin_mensaje)'],
  ];
  it.each(cases)('%s %s', (outcome, detail, level, message) => {
    expect(socialNoticeLine(outcome, detail)).toEqual({ level, message });
  });

  it('el final del id de la cuenta sobrevive al redactor, aunque sea todo cifras', () => {
    for (const id of ['6b14570ad5f3ef2eff7698c0', '111111111111111111111111', '6b145850432d53efaaf16e19']) {
      expect(redactPii({ account_tail: accountTail(id) })).toEqual({ account_tail: id.slice(-8) });
    }
  });
});
