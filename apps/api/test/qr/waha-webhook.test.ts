import { describe, expect, it } from 'vitest';
import { parseWahaWebhook } from '../../src/modules/qr/waha-webhook';

describe('parseWahaWebhook', () => {
  it('resuelve el teléfono real de NOWEB cuando el chat llega solo por @lid (_data.key.remoteJidAlt)', () => {
    const body = {
      event: 'message',
      session: 'ss-demo',
      payload: {
        id: 'false_88640357179513@lid_2A82A6AAB71ACBF7E89F',
        from: '88640357179513@lid',
        fromMe: false,
        body: 'Hola',
        timestamp: 1797604475,
        _data: { key: { remoteJid: '88640357179513@lid', remoteJidAlt: '593939900348@s.whatsapp.net', fromMe: false, addressingMode: 'lid' }, pushName: 'Cliente' },
      },
    };
    const parsed = parseWahaWebhook(body);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]?.event.messages[0]?.from).toBe('+593939900348');
  });

  it('resuelve el teléfono real de GOWS (_data.Info.SenderAlt)', () => {
    const body = {
      event: 'message',
      session: 'ss-demo',
      payload: {
        id: 'false_88640357179513@lid_X',
        from: '88640357179513@lid',
        fromMe: false,
        body: 'Hola',
        timestamp: 1797604475,
        _data: { Info: { SenderAlt: '593939900348@s.whatsapp.net' } },
      },
    };
    const parsed = parseWahaWebhook(body);
    expect(parsed.events[0]?.event.messages[0]?.from).toBe('+593939900348');
  });

  it('acepta el alterno aunque venga solo con dígitos o con sufijo @c.us', () => {
    const digits = parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'a', from: '11111@lid', fromMe: false, body: 'hola', _data: { key: { remoteJidAlt: '593939900348' } } } });
    expect(digits.events[0]?.event.messages[0]?.from).toBe('+593939900348');
    const cus = parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'a', from: '11111@lid', fromMe: false, body: 'hola', _data: { key: { remoteJidAlt: '593939900348@c.us' } } } });
    expect(cus.events[0]?.event.messages[0]?.from).toBe('+593939900348');
  });

  it('sin teléfono en ningún lado, el contacto se reconoce solo por el @lid (ADR-73), sin inventar nada', () => {
    const parsed = parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'a', from: '88640357179513@lid', fromMe: false, body: 'hola' } });
    const msg = parsed.events[0]?.event.messages[0];
    expect(msg?.from).toBeNull();
    expect(msg?.lid).toBe('88640357179513@lid');
  });

  it('ignora un _data.key.remoteJidAlt que es otro @lid (no inventa un teléfono falso)', () => {
    const parsed = parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'a', from: '11111@lid', fromMe: false, body: 'hola', _data: { key: { remoteJidAlt: '22222@lid' } } } });
    const msg = parsed.events[0]?.event.messages[0];
    expect(msg?.from).toBeNull();
    expect(msg?.lid).toBe('11111@lid');
  });

  it('un chat que ya llega con teléfono real (@c.us) no necesita mirar _data', () => {
    const parsed = parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'a', from: '593939900348@c.us', fromMe: false, body: 'hola' } });
    expect(parsed.events[0]?.event.messages[0]?.from).toBe('+593939900348');
  });
});
