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

  const gows = (p: Record<string, unknown>, info: Record<string, unknown>) =>
    parseWahaWebhook({ event: 'message.any', session: 's', payload: { fromMe: false, to: null, body: 'hola', ...p, _data: { Info: info } } });

  it('GOWS: lo que se escribe desde el teléfono entra en el chat del cliente, con su teléfono (RecipientAlt) y sin tomar el propio (SenderAlt)', () => {
    const parsed = gows({ id: 'true_88640357179513@lid_3EB0AA11', from: '88640357179513@lid', fromMe: true }, { Chat: '88640357179513@lid', SenderAlt: '593900000001@s.whatsapp.net', RecipientAlt: '593939900348@s.whatsapp.net', PushName: 'La propia línea' });
    const msg = parsed.events[0]?.event.messages[0];
    expect(msg).toMatchObject({ externalId: '3EB0AA11', from: '+593939900348', origin: 'device' });
    const sinAlterno = gows({ id: 'true_88640357179513@lid_3EB0AA12', from: '88640357179513@lid', fromMe: true }, { Chat: '88640357179513@lid', SenderAlt: '593900000001@s.whatsapp.net' });
    expect(sinAlterno.events[0]?.event.messages[0]).toMatchObject({ from: null, lid: '88640357179513@lid' });
  });

  it('GOWS: lo que se escribe desde el teléfono a un grupo se ignora (to trae el identificador propio, no el grupo)', () => {
    const parsed = gows({ id: 'true_1203630@g.us_3EB0AA13_88640357179513@lid', from: '1203630@g.us', to: '88640357179513@lid', fromMe: true }, { Chat: '1203630@g.us', IsGroup: true });
    expect(parsed.events).toHaveLength(0);
    expect(parsed.ignoredReason).toBe('group');
  });

  it('GOWS: toma el nombre de perfil de _data.Info.PushName', () => {
    const parsed = gows({ id: 'false_88640357179513@lid_3EB0AA14', from: '88640357179513@lid' }, { Chat: '88640357179513@lid', SenderAlt: '593939900348@s.whatsapp.net', PushName: 'Ana Ruiz' });
    expect(parsed.events[0]?.event.messages[0]).toMatchObject({ from: '+593939900348', profileName: 'Ana Ruiz' });
  });

  it('lee una ubicación compartida (aunque `body` traiga la miniatura) y una tarjeta de contacto', () => {
    const where = gows({ id: 'false_88640357179513@lid_3EB0AA20', from: '88640357179513@lid', body: '/9j/miniatura', location: { latitude: '-2.6333', longitude: '-80.3833', name: 'Playas' } }, { Chat: '88640357179513@lid', SenderAlt: '593939900348@s.whatsapp.net' }).events[0]?.event.messages[0];
    expect(where).toMatchObject({ kind: 'location', text: null, extra: { location: { latitude: -2.6333, longitude: -80.3833, name: 'Playas' } } });
    const card = gows({ id: 'false_88640357179513@lid_3EB0AA21', from: '88640357179513@lid', body: '', vCards: ['BEGIN:VCARD'] }, { Chat: '88640357179513@lid' }).events[0]?.event.messages[0];
    expect(card?.kind).toBe('contacts');
  });

  it('guarda el mismo identificador que al enviar, también en los estados de entrega', () => {
    const parsed = parseWahaWebhook({ event: 'message.ack', session: 's', payload: { id: 'true_88640357179513@lid_3EB0AA15', ack: 3 } });
    expect(parsed.events[0]?.event.statuses[0]?.externalId).toBe('3EB0AA15');
  });

  it('un audio escuchado (ack 4) cuenta como leído', () => {
    const parsed = parseWahaWebhook({ event: 'message.ack', session: 's', payload: { id: 'true_88640357179513@lid_3EB0AA30', ack: 4 } });
    expect(parsed.events[0]?.event.statuses[0]).toMatchObject({ externalId: '3EB0AA30', state: 'read' });
  });
});
