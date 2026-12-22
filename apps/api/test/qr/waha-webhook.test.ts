import { describe, expect, it } from 'vitest';
import { parseWahaWebhook } from '../../src/modules/qr/waha-webhook';

describe('parseWahaWebhook · el número de la sesión', () => {
  const status = (extra: Record<string, unknown>, st = 'WORKING') => parseWahaWebhook({ event: 'session.status', session: 'ss-demo', payload: { name: 'ss-demo', status: st, ...(extra['payload'] as object | undefined) }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'payload')) });

  it('toma el teléfono y el nombre de `me` del sobre del aviso', () => {
    expect(status({ me: { id: '593999999999@c.us', pushName: 'Negocio' } }).connection).toMatchObject({ state: 'open', phone: '+593999999999', profileName: 'Negocio' });
  });

  it('también de `me` dentro del payload, y con el sufijo de dispositivo', () => {
    expect(status({ payload: { me: { id: '593999999999:12@c.us' } } }).connection).toMatchObject({ state: 'open', phone: '+593999999999' });
  });

  it('un `me` que solo trae el código @lid, o ninguno, no inventa un teléfono', () => {
    expect(status({ me: { id: '88640357179513@lid', pushName: 'X' } }).connection).toMatchObject({ state: 'open', phone: null });
    expect(status({}).connection).toMatchObject({ state: 'open', phone: null });
    expect(status({ me: { id: '593999999999@c.us' } }, 'STARTING').connection).toMatchObject({ state: 'connecting' });
  });
});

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

  const INFO = { Chat: '88640357179513@lid', SenderAlt: '593939900348@s.whatsapp.net' };
  const inbound = (extra: Record<string, unknown>, engine: Record<string, unknown> = {}, now?: Date) =>
    parseWahaWebhook({ event: 'message', session: 's', payload: { id: 'false_88640357179513@lid_3EB0AA40', from: '88640357179513@lid', fromMe: false, body: 'Quiero información', timestamp: 1797604475, ...extra, _data: { Info: INFO, ...engine } } }, now);

  it('lee el anuncio de Meta del dato del motor (GOWS escribe sourceID y sourceURL), con su miniatura', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64');
    const parsed = inbound({}, { Message: { extendedTextMessage: { text: 'Quiero información', contextInfo: { externalAdReply: { sourceID: '120210000000001', sourceURL: 'https://fb.me/x', title: 'Curso', body: 'Inscríbete', ctwaClid: 'clid-123', sourceApp: 'instagram', thumbnail: jpeg } } } } });
    expect(parsed.events[0]?.event.messages[0]?.referral).toMatchObject({ sourceId: '120210000000001', sourceUrl: 'https://fb.me/x', headline: 'Curso', body: 'Inscríbete', ctwaClid: 'clid-123', platform: 'instagram', thumbnailUrl: null });
    expect(parsed.adThumbnail).toMatchObject({ sourceId: '120210000000001', mime: 'image/jpeg' });
    expect(JSON.stringify(parsed.events[0]?.raw)).not.toContain(jpeg);
  });

  it('el anuncio envuelto (mensaje temporal) también se lee; sin bytes de miniatura queda su dirección', () => {
    const parsed = inbound({}, { Message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'hola', contextInfo: { externalAdReply: { sourceId: '9', ctwaClid: 'c', thumbnailURL: 'https://scontent.fbcdn.net/a.jpg' } } } } } } });
    expect(parsed.events[0]?.event.messages[0]?.referral).toMatchObject({ sourceId: '9', ctwaClid: 'c', thumbnailUrl: 'https://scontent.fbcdn.net/a.jpg' });
    expect(parsed.adThumbnail).toBeNull();
  });

  it('una respuesta que cita trae el mensaje citado', () => {
    const parsed = inbound({ replyTo: { id: '3EB0AA01' } });
    expect(parsed.events[0]?.event.messages[0]).toMatchObject({ text: 'Quiero información', replyToExternalId: '3EB0AA01' });
  });

  it('message.edited corrige el original en el chat del cliente, no es un mensaje nuevo', () => {
    const parsed = parseWahaWebhook({ event: 'message.edited', session: 's', payload: { id: 'false_88640357179513@lid_3EB0EDIT', from: '88640357179513@lid', fromMe: false, body: 'Texto corregido', editedMessageId: '3EB0AA40', timestamp: 1797604500, _data: { Info: INFO } } });
    expect(parsed.events[0]?.event.messages).toHaveLength(0);
    expect(parsed.events[0]?.event.edits?.[0]).toMatchObject({ targetExternalId: '3EB0AA40', text: 'Texto corregido', fromMe: false });
    expect(parsed.events[0]?.event.edits?.[0]?.chatIds).toContain('88640357179513@lid');
    expect(parsed.events[0]?.event.edits?.[0]?.deleted).toBeUndefined();
  });

  it('message.revoked del cliente marca el original como borrado; el de la propia línea se ignora', () => {
    const revoked = (fromMe: boolean) => parseWahaWebhook({ event: 'message.revoked', session: 's', payload: { revokedMessageId: '3EB0AA40', before: null, after: { id: `${fromMe}_88640357179513@lid_3EB0DEL`, from: '88640357179513@lid', fromMe, timestamp: 1797604500 }, _data: { Info: INFO } } });
    expect(revoked(false).events[0]?.event.edits?.[0]).toMatchObject({ targetExternalId: '3EB0AA40', deleted: true, fromMe: false, text: null });
    expect(revoked(true).events).toHaveLength(0);
  });

  it('un aviso de protocolo que llega como mensaje no crea un mensaje nuevo', () => {
    const parsed = inbound({ body: 'Texto corregido' }, { Message: { protocolMessage: { type: 14 } } });
    expect(parsed.events).toHaveLength(0);
    expect(parsed.ignoredReason).toBe('unsupported');
  });

  it('un archivo que WAHA no entrega (historial) conserva su tipo según el dato del motor', () => {
    const parsed = inbound({ body: '', hasMedia: true, media: null }, { Message: { documentMessage: { mimetype: 'application/pdf', fileName: 'oferta.pdf' } } });
    expect(parsed.events[0]?.event.messages[0]).toMatchObject({ kind: 'document', media: { mimeType: 'application/pdf', filename: 'oferta.pdf' } });
  });

  it('un audio escuchado (ack 4) cuenta como leído', () => {
    const parsed = parseWahaWebhook({ event: 'message.ack', session: 's', payload: { id: 'true_88640357179513@lid_3EB0AA30', ack: 4 } });
    expect(parsed.events[0]?.event.statuses[0]).toMatchObject({ externalId: '3EB0AA30', state: 'read' });
  });
});
