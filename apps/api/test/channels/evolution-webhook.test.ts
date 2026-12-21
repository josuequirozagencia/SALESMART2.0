import { describe, expect, it } from 'vitest';
import { adThumbnailOf, parseEvolutionWebhook, phoneFromJid, redactEvolutionPayload, verifyEvolutionToken } from '../../src/modules/channels/evolution-webhook';

/**
 * Los avisos de abajo reproducen la FORMA de los eventos reales que capturó el spike del 2026-10-27 (Evolution v2.3.7, `spikes/whatsapp-qr/INFORME.md`), con teléfonos, nombres,
 * claves y archivos sustituidos por datos de ejemplo. Los campos de protobuf que no se usan (hashes, claves de medios, `messageContextInfo`…) se omiten.
 */
const NOW = new Date('2026-10-27T18:00:00.000Z');
const CHIP = '593990000001';
const CLIENT = '593990000002';
const SECRETS = { destination: 'http://receptor.interno:4000/hook?token=TOKEN-SECRETO-0123456789', apikey: 'APIKEY-SECRETA-0123456789', server_url: 'https://evolution.ejemplo.com', date_time: '2026-10-27T15:00:00.000Z', sender: `${CHIP}@s.whatsapp.net` };
const evt = (event: string, data: unknown, extra: Record<string, unknown> = {}) => ({ event, instance: 'spike-test', data, ...SECRETS, ...extra });
const key = (id: string, over: Record<string, unknown> = {}) => ({ remoteJid: `${CLIENT}@s.whatsapp.net`, remoteJidAlt: `${CLIENT}@s.whatsapp.net`, fromMe: false, id, participant: '', addressingMode: 'lid', ...over });
const upsert = (id: string, message: Record<string, unknown>, over: Record<string, unknown> = {}, keyOver: Record<string, unknown> = {}) =>
  evt('messages.upsert', { key: key(id, keyOver), pushName: 'Cliente Prueba', status: 'DELIVERY_ACK', message, messageType: Object.keys(message)[0], messageTimestamp: 1793143471, instanceId: 'i-1', source: 'android', ...over });

describe('mensajes entrantes (messages.upsert)', () => {
  it('un texto: id, teléfono E.164, nombre del perfil y hora del mensaje', () => {
    const p = parseEvolutionWebhook(upsert('3A5DDA30C62991A6C847', { conversation: 'Hola' }), NOW);
    expect(p.instance).toBe('spike-test');
    expect(p.ignored).toBe(0);
    expect(p.events).toHaveLength(1);
    const m = p.events[0]!.event;
    expect(m.phoneNumberId).toBe('spike-test');
    expect(m.messages).toEqual([{ externalId: '3A5DDA30C62991A6C847', from: `+${CLIENT}`, fromRaw: `${CLIENT}@s.whatsapp.net`, profileName: 'Cliente Prueba', kind: 'text', text: 'Hola', media: null, extra: {}, sentAt: new Date(1793143471 * 1000) }]);
  });

  it('un texto largo o con cita llega como extendedTextMessage', () => {
    const p = parseEvolutionWebhook(upsert('ID-EXT-0000000001', { extendedTextMessage: { text: 'Te respondo esto', contextInfo: { stanzaId: 'ORIGINAL-1', quotedMessage: { conversation: 'texto citado' } } } }), NOW);
    expect(p.events[0]!.event.messages[0]).toMatchObject({ kind: 'text', text: 'Te respondo esto' });
  });

  it('una imagen: tipo, pie, mimetype y el archivo SEPARADO del evento (no se guarda dentro del aviso)', () => {
    const b64 = 'A'.repeat(5000);
    const p = parseEvolutionWebhook(upsert('IMG-0000000000000001', { imageMessage: { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', caption: 'mira esto', fileLength: { low: 3750 } }, base64: b64 }), NOW);
    const msg = p.events[0]!.event.messages[0]!;
    expect(msg).toMatchObject({ kind: 'image', text: 'mira esto', media: { id: 'IMG-0000000000000001', mimeType: 'image/jpeg', filename: null } });
    expect(p.inlineMedia.get('IMG-0000000000000001')).toBe(b64);
    expect(JSON.stringify(p.events[0]!.raw)).not.toContain(b64);
    expect(JSON.stringify(p.events[0]!.raw)).toContain('[archivo: 5000 caracteres]');
  });

  it('una nota de voz: audio con segundos y marca de nota de voz', () => {
    const p = parseEvolutionWebhook(upsert('AUD-0000000000000001', { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 3, ptt: true, fileLength: { low: 7637 } }, base64: 'T2dn' }), NOW);
    expect(p.events[0]!.event.messages[0]).toMatchObject({ kind: 'audio', text: null, media: { mimeType: 'audio/ogg; codecs=opus' }, extra: { seconds: 3, voice_note: true } });
    expect(p.inlineMedia.has('AUD-0000000000000001')).toBe(true);
  });

  it('un documento: nombre del archivo, páginas y mimetype', () => {
    const p = parseEvolutionWebhook(upsert('DOC-0000000000000001', { documentMessage: { mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', title: 'Propuesta', fileName: 'Propuesta.docx', pageCount: 1 }, base64: 'UEsD' }), NOW);
    expect(p.events[0]!.event.messages[0]).toMatchObject({ kind: 'document', media: { filename: 'Propuesta.docx' }, extra: { pages: 1 } });
  });

  it('un sticker animado y un video', () => {
    const s = parseEvolutionWebhook(upsert('STK-0000000000000001', { stickerMessage: { mimetype: 'image/webp', isAnimated: true }, base64: 'UklG' }), NOW);
    expect(s.events[0]!.event.messages[0]).toMatchObject({ kind: 'sticker', extra: { animated: true } });
    const v = parseEvolutionWebhook(upsert('VID-0000000000000001', { videoMessage: { mimetype: 'video/mp4', caption: 'video', seconds: 12 }, base64: 'AAAA' }), NOW);
    expect(v.events[0]!.event.messages[0]).toMatchObject({ kind: 'video', text: 'video', extra: { seconds: 12 } });
  });

  it('ubicación, contactos y respuestas a botones; lo demás llega como «unsupported»', () => {
    const loc = parseEvolutionWebhook(upsert('LOC-0000000000000001', { locationMessage: { degreesLatitude: -2.17, degreesLongitude: -79.92, name: 'Oficina' } }), NOW);
    expect(loc.events[0]!.event.messages[0]).toMatchObject({ kind: 'location', extra: { location: { latitude: -2.17, longitude: -79.92, name: 'Oficina', address: null } } });
    expect(parseEvolutionWebhook(upsert('CON-0000000000000001', { contactsArrayMessage: { contacts: [{}, {}] } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'contacts', extra: { contacts_count: 2 } });
    expect(parseEvolutionWebhook(upsert('BTN-0000000000000001', { buttonsResponseMessage: { selectedDisplayText: 'Sí' } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'interactive', text: 'Sí' });
    expect(parseEvolutionWebhook(upsert('TPL-0000000000000001', { templateButtonReplyMessage: { selectedId: 'x', selectedDisplayText: 'Quiero info' } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'interactive', text: 'Quiero info' });
    const msg = parseEvolutionWebhook(upsert('INT-0000000000000001', { interactiveMessage: { header: { title: 'Hola' }, body: { text: 'Elige una opción' }, footer: { text: 'Gracias' }, nativeFlowMessage: { buttons: [{ name: 'quick_reply' }] } } }), NOW).events[0]!.event.messages[0];
    expect(msg).toMatchObject({ kind: 'interactive', text: 'Hola\nElige una opción\nGracias' });
    // Sin ningún texto no inventa nada: queda un mensaje interactivo vacío, que la bandeja rotula
    expect(parseEvolutionWebhook(upsert('INT-0000000000000002', { interactiveMessage: { nativeFlowMessage: {} } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'interactive', text: null });
    expect(parseEvolutionWebhook(upsert('UNK-0000000000000001', { pollCreationMessage: { name: '¿?' } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'unsupported', text: null });
  });

  it('una reacción NO es un mensaje: trae el id del mensaje reaccionado y el emoji; quitarla deja el emoji vacío', () => {
    const p = parseEvolutionWebhook(upsert('REA-0000000000000001', { reactionMessage: { key: { remoteJid: '154640482095149@lid', fromMe: false, id: 'DOC-0000000000000001' }, text: '👍' } }), NOW);
    expect(p.events[0]!.event.messages).toEqual([]);
    expect(p.events[0]!.event.reactions).toEqual([{ targetExternalId: 'DOC-0000000000000001', emoji: '👍', at: new Date(1793143471 * 1000) }]);
    const off = parseEvolutionWebhook(upsert('REA-0000000000000002', { reactionMessage: { key: { id: 'DOC-0000000000000001' }, text: '' } }), NOW);
    expect(off.events[0]!.event.reactions[0]!.emoji).toBeNull();
    expect(parseEvolutionWebhook(upsert('REA-0000000000000003', { reactionMessage: { text: '👍' } }), NOW).ignored).toBe(1);
  });

  it('el identificador con sufijo de dispositivo o solo @lid: se usa remoteJidAlt; sin teléfono resoluble el mensaje entra con su código @lid (ADR-73)', () => {
    const dev = parseEvolutionWebhook(upsert('DEV-0000000000000001', { conversation: 'hola' }, {}, { remoteJid: `${CLIENT}:50@s.whatsapp.net` }), NOW);
    expect(dev.events[0]!.event.messages[0]!.from).toBe(`+${CLIENT}`);
    const lid = parseEvolutionWebhook(upsert('LID-0000000000000001', { conversation: 'hola' }, {}, { remoteJid: '257720267587711@lid' }), NOW);
    expect(lid.events[0]!.event.messages[0]!.from).toBe(`+${CLIENT}`); // por remoteJidAlt
    const lost = parseEvolutionWebhook(upsert('LID-0000000000000002', { conversation: 'hola' }, {}, { remoteJid: '257720267587711@lid', remoteJidAlt: '257720267587711@lid' }), NOW);
    expect(lost.ignored).toBe(0);
    expect(lost.events[0]!.event.messages[0]).toMatchObject({ from: null, lid: '257720267587711@lid' });
    // con teléfono Y código, el mensaje lleva los dos (el contacto se reconoce por el teléfono y se guarda el par)
    expect(lid.events[0]!.event.messages[0]).toMatchObject({ from: `+${CLIENT}`, lid: '257720267587711@lid' });
  });

  it('grupos y estados de WhatsApp se ignoran (y se cuentan), también los que escribe el teléfono', () => {
    for (const k of [{ remoteJid: '120363424375113025@g.us', participant: `${CLIENT}@s.whatsapp.net` }, { remoteJid: 'status@broadcast' }, { remoteJid: '120363424375113025@g.us', fromMe: true }, { remoteJid: 'status@broadcast', fromMe: true }]) {
      const p = parseEvolutionWebhook(upsert('IGN-0000000000000001', { conversation: 'no' }, {}, k), NOW);
      expect(p, JSON.stringify(k)).toMatchObject({ events: [], ignored: 1 });
    }
  });

  it('sin hora válida del mensaje usa la hora de recepción; los textos no llevan NUL', () => {
    const p = parseEvolutionWebhook(upsert('NUL-0000000000000001', { conversation: 'ho\u0000la' }, { messageTimestamp: 'basura' }), NOW);
    expect(p.events[0]!.event.messages[0]).toMatchObject({ text: 'hola', sentAt: NOW });
  });
});

describe('estados de lo que enviamos (messages.update)', () => {
  const upd = (status: string, over: Record<string, unknown> = {}) => evt('messages.update', { keyId: '3EB0C056932DCAEAB1168D', remoteJid: '257720267587711@lid', fromMe: true, status, instanceId: 'i-1', messageId: 'cmv-1', ...over });

  it('SERVER_ACK → enviado, DELIVERY_ACK → entregado, READ y PLAYED → leído; con el id del mensaje y la hora de recepción', () => {
    for (const [from, to] of [['SERVER_ACK', 'sent'], ['DELIVERY_ACK', 'delivered'], ['READ', 'read'], ['PLAYED', 'read']] as const) {
      const p = parseEvolutionWebhook(upd(from), NOW);
      expect(p.events[0]!.event.statuses, from).toEqual([{ externalId: '3EB0C056932DCAEAB1168D', state: to, at: NOW, error: null }]);
    }
  });

  it('un fallo conserva un error genérico (sin datos del cliente); PENDING no es un estado de entrega', () => {
    expect(parseEvolutionWebhook(upd('ERROR'), NOW).events[0]!.event.statuses[0]).toMatchObject({ state: 'failed', error: { code: 'unknown' } });
    expect(parseEvolutionWebhook(upd('PENDING'), NOW)).toMatchObject({ events: [], ignored: 0 });
    expect(parseEvolutionWebhook(upd('ALGO_NUEVO'), NOW)).toMatchObject({ events: [], ignored: 1 });
  });

  it('el «leído» de los mensajes DEL CLIENTE (fromMe: false) no es un estado de entrega', () => {
    expect(parseEvolutionWebhook(upd('READ', { fromMe: false }), NOW)).toMatchObject({ events: [], ignored: 1 });
  });

  it('los estados llegan fuera de orden: el lector no los reordena ni los descarta (el consumidor no los deja retroceder)', () => {
    const order = ['DELIVERY_ACK', 'SERVER_ACK'].map((s) => parseEvolutionWebhook(upd(s), NOW).events[0]!.event.statuses[0]!.state);
    expect(order).toEqual(['delivered', 'sent']);
  });
});

describe('sesión y QR (connection.update, qrcode.updated)', () => {
  it('open trae el teléfono y el perfil de la sesión; connecting no es una caída', () => {
    const open = parseEvolutionWebhook(evt('connection.update', { instance: 'spike-test', wuid: `${CHIP}@s.whatsapp.net`, profileName: 'Negocio', state: 'open', statusReason: 200 }), NOW);
    expect(open.connection).toEqual({ state: 'open', reason: 200, phone: `+${CHIP}`, profileName: 'Negocio' });
    expect(parseEvolutionWebhook(evt('connection.update', { instance: 'spike-test', state: 'connecting', statusReason: 200 }), NOW).connection).toMatchObject({ state: 'connecting', phone: null });
  });

  it('cerrar la sesión desde el teléfono (close + 401) es «logged_out»; otro cierre o un QR agotado es «closed»', () => {
    expect(parseEvolutionWebhook(evt('connection.update', { state: 'close', statusReason: 401 }), NOW).connection).toMatchObject({ state: 'logged_out', reason: 401 });
    expect(parseEvolutionWebhook(evt('connection.update', { state: 'close', statusReason: 408 }), NOW).connection).toMatchObject({ state: 'closed' });
    expect(parseEvolutionWebhook(evt('connection.update', { state: 'refused', statusReason: 428 }), NOW).connection).toMatchObject({ state: 'closed', reason: 428 });
  });

  it('un QR nuevo se avisa SIN conservar su contenido; el límite de QR se detecta', () => {
    const q = parseEvolutionWebhook(evt('qrcode.updated', { qrcode: { instance: 'spike-test', code: '2@secreto-del-qr', base64: 'data:image/png;base64,AAAA', pairingCode: null } }), NOW);
    expect(q.qr).toEqual({ updated: true, limitReached: false });
    expect(JSON.stringify(q)).not.toContain('secreto-del-qr');
    expect(parseEvolutionWebhook(evt('qrcode.updated', { message: 'QR code limit reached, please login again', statusCode: 500 }), NOW).qr).toEqual({ updated: false, limitReached: true });
  });
});

describe('lo que no se usa, lo mal formado y los secretos', () => {
  it('send.message, grupos y contactos se ignoran sin error', () => {
    for (const e of ['send.message', 'groups.upsert', 'group-participants.update', 'contacts.update', 'chats.upsert']) {
      expect(parseEvolutionWebhook(evt(e, { key: key('X-00000000000001') }), NOW), e).toMatchObject({ events: [], connection: null, qr: null, ignored: 0 });
    }
  });

  it('el nombre del evento acepta MAYÚSCULAS con guion bajo (MESSAGES_UPSERT) y minúsculas con punto', () => {
    expect(parseEvolutionWebhook({ ...upsert('UP-00000000000001', { conversation: 'a' }), event: 'MESSAGES_UPSERT' }, NOW).events).toHaveLength(1);
  });

  it('un cuerpo roto nunca lanza: se descarta y se cuenta', () => {
    for (const b of [null, undefined, 'texto', 42, [], {}, { event: 'messages.upsert' }, { instance: 'x', event: 'messages.upsert', data: 'no' }, { instance: 'x', event: 'messages.upsert', data: { key: {}, message: {} } }]) {
      const p = parseEvolutionWebhook(b, NOW);
      expect(p.events, JSON.stringify(b)).toEqual([]);
      expect(p.ignored).toBeGreaterThanOrEqual(0);
    }
  });

  it('el aviso que se guarda NO lleva la apikey ni la dirección del webhook con su token', () => {
    const p = parseEvolutionWebhook(upsert('SEC-0000000000000001', { conversation: 'hola' }), NOW);
    const stored = JSON.stringify(p);
    expect(stored).not.toMatch(/APIKEY-SECRETA|TOKEN-SECRETO|receptor\.interno/);
    const red = redactEvolutionPayload(upsert('SEC-0000000000000001', { conversation: 'hola', base64: 'B'.repeat(100) }));
    expect(JSON.stringify(red)).not.toMatch(/APIKEY-SECRETA|TOKEN-SECRETO|apikey|destination|BBBB/);
    expect(JSON.stringify(red)).toContain('[archivo: 100 caracteres]');
  });

  it('el token del webhook se compara en tiempo constante y uno vacío nunca autentica', () => {
    expect(verifyEvolutionToken('a'.repeat(48), 'a'.repeat(48))).toBe(true);
    expect(verifyEvolutionToken('a'.repeat(47) + 'b', 'a'.repeat(48))).toBe(false);
    expect(verifyEvolutionToken('corto', 'a'.repeat(48))).toBe(false);
    expect(verifyEvolutionToken('', '')).toBe(false);
    expect(verifyEvolutionToken(null, 'x')).toBe(false);
    expect(verifyEvolutionToken(undefined, '')).toBe(false);
  });

  it('phoneFromJid: solo identificadores de teléfono', () => {
    expect(phoneFromJid(`${CLIENT}@s.whatsapp.net`)).toBe(`+${CLIENT}`);
    expect(phoneFromJid(`${CLIENT}:12@s.whatsapp.net`)).toBe(`+${CLIENT}`);
    for (const j of ['257720267587711@lid', '120363424375113025@g.us', 'status@broadcast', '', null, 5, '123@s.whatsapp.net', 'abc@s.whatsapp.net']) expect(phoneFromJid(j), String(j)).toBeNull();
  });
});

describe('mensajes escritos desde el teléfono (fromMe, v9)', () => {
  const mine = (id: string, message: Record<string, unknown>, over: Record<string, unknown> = {}) => upsert(id, message, { pushName: 'Negocio', status: 'SERVER_ACK', ...over }, { fromMe: true });

  it('un texto: entra como mensaje de salida (origin device) dirigido al CLIENTE, sin tomar el nombre del perfil de la línea', () => {
    const p = parseEvolutionWebhook(mine('PH-0000000000000001', { conversation: 'Te espero mañana' }), NOW);
    expect(p.ignored).toBe(0);
    expect(p.events[0]!.event.messages).toEqual([
      { externalId: 'PH-0000000000000001', from: `+${CLIENT}`, fromRaw: `${CLIENT}@s.whatsapp.net`, profileName: null, kind: 'text', text: 'Te espero mañana', media: null, extra: {}, sentAt: new Date(1793143471 * 1000), origin: 'device' },
    ]);
  });

  it('una imagen con pie y el archivo en base64: se separa del aviso igual que en los entrantes', () => {
    const p = parseEvolutionWebhook(mine('PH-IMG-000000000001', { imageMessage: { mimetype: 'image/jpeg', caption: 'mira' }, base64: 'QUJD' }), NOW);
    expect(p.events[0]!.event.messages[0]).toMatchObject({ kind: 'image', text: 'mira', origin: 'device', media: { id: 'PH-IMG-000000000001', mimeType: 'image/jpeg' } });
    expect(p.inlineMedia.get('PH-IMG-000000000001')).toBe('QUJD');
  });

  it('un mensaje del cliente NO lleva origin; un chat @lid con remoteJidAlt resuelve el teléfono del cliente', () => {
    expect(parseEvolutionWebhook(upsert('IN-0000000000000001', { conversation: 'Hola' }), NOW).events[0]!.event.messages[0]).not.toHaveProperty('origin');
    const lid = parseEvolutionWebhook(mine('PH-LID-00000000001', { conversation: 'ok' }, {}), NOW);
    expect(lid.events[0]!.event.messages[0]).toMatchObject({ from: `+${CLIENT}`, origin: 'device' });
    const onlyLid = parseEvolutionWebhook(upsert('PH-LID-00000000002', { conversation: 'ok' }, {}, { fromMe: true, remoteJid: '154640482095149@lid', remoteJidAlt: undefined }), NOW);
    expect(onlyLid.events[0]!.event.messages[0]).toMatchObject({ from: null, lid: '154640482095149@lid', origin: 'device' });
  });

  it('la reacción que pone el teléfono se sigue ignorando; la del cliente se sigue leyendo', () => {
    const rea = (fromMe: boolean) => upsert('REA-0000000000000009', { reactionMessage: { key: { remoteJid: `${CLIENT}@s.whatsapp.net`, fromMe: !fromMe, id: 'DOC-1' }, text: '👍' } }, {}, { fromMe });
    expect(parseEvolutionWebhook(rea(true), NOW)).toMatchObject({ events: [], ignored: 1 });
    expect(parseEvolutionWebhook(rea(false), NOW).events[0]!.event.reactions).toHaveLength(1);
  });

  it('un tipo que no reconocemos queda como unsupported (se registra, sin contenido)', () => {
    expect(parseEvolutionWebhook(mine('PH-UNS-000000000001', { pollCreationMessage: { name: '¿?' } }), NOW).events[0]!.event.messages[0]).toMatchObject({ kind: 'unsupported', text: null, origin: 'device' });
  });
});

describe('motivo de lo ignorado (v19 B1)', () => {
  const key = (over: Record<string, unknown> = {}) => ({ remoteJid: '593984000001@s.whatsapp.net', fromMe: false, id: 'IGN-0000000000000001', ...over });
  const body = (event: string, data: unknown) => ({ instance: 'ss-instancia-0001', event, data });
  const R = (b: unknown) => parseEvolutionWebhook(b, NOW).ignoredReason;

  it('cada descarte dice por qué: grupo, estado de WhatsApp, reacción del teléfono, sin teléfono, formato roto, acuse de lectura y evento que no usamos', () => {
    expect(R(body('messages.upsert', { key: key({ remoteJid: '120363424375113025@g.us' }), message: { conversation: 'x' } }))).toBe('group');
    expect(R(body('messages.upsert', { key: key({ remoteJid: 'status@broadcast' }), message: { conversation: 'x' } }))).toBe('status');
    expect(R(body('messages.upsert', { key: key({ fromMe: true }), message: { reactionMessage: { key: { id: 'A' }, text: '👍' } } }))).toBe('from_me');
    expect(R(body('messages.upsert', { key: key({ remoteJid: 'abc@s.whatsapp.net' }), message: { conversation: 'x' } }))).toBe('no_phone');
    expect(R(body('messages.upsert', { key: key(), message: null }))).toBe('malformed');
    expect(R(body('messages.update', { keyId: 'X', status: 'READ', fromMe: false }))).toBe('receipt');
    expect(R(body('messages.update', { keyId: 'X', status: 'ALGO_NUEVO', fromMe: true }))).toBe('unsupported');
    expect(R(body('chats.update', { id: 'x' }))).toBe('unsupported');
    expect(R('no es un objeto')).toBe('malformed');
  });

  it('lo que sí se procesa no trae motivo; «PENDING» (nuestro propio envío) tampoco cuenta como ignorado', () => {
    expect(R(body('messages.upsert', { key: key(), message: { conversation: 'Hola' }, messageTimestamp: 1_700_000_000 }))).toBeNull();
    expect(R(body('messages.update', { keyId: 'X', status: 'PENDING', fromMe: true }))).toBeNull();
    expect(R(body('connection.update', { state: 'open' }))).toBeNull();
  });
});

describe('anuncio de Meta que trae el mensaje (externalAdReply, v20 · ADR-55)', () => {
  const ad = (over: Record<string, unknown> = {}) => ({ title: 'Cupos abiertos', body: 'Escríbenos hoy', ctwaClid: 'AfcLICK-DE-PRUEBA-0001', sourceId: '120210000000000001', sourceUrl: 'https://fb.me/ejemplo', sourceApp: 'instagram', mediaType: 1, thumbnail: { '0': 255, '1': 216 }, ...over });
  const msg = (id: string, referral: Record<string, unknown> | null, fromMe = false, where: 'top' | 'inside' = 'top') =>
    parseEvolutionWebhook(
      where === 'top'
        ? upsert(id, { conversation: 'Hola, vengo del anuncio' }, referral ? { contextInfo: { externalAdReply: referral } } : {}, { fromMe })
        : upsert(id, { extendedTextMessage: { text: 'Hola', contextInfo: { externalAdReply: referral } } }, {}, { fromMe }),
      NOW,
    ).events[0]?.event.messages[0];

  it('lee click id, id del anuncio, titular, texto, dirección y la red; la miniatura NO entra al mensaje', () => {
    const m = msg('AD-0000000000001', ad());
    expect(m?.referral).toEqual({ sourceId: '120210000000000001', sourceType: 'ad', sourceUrl: 'https://fb.me/ejemplo', headline: 'Cupos abiertos', body: 'Escríbenos hoy', thumbnailUrl: null, ctwaClid: 'AfcLICK-DE-PRUEBA-0001', platform: 'instagram' });
    expect(JSON.stringify(m)).not.toMatch(/thumbnail"?:\{/);
  });

  it('también lo lee cuando va dentro del contenido del mensaje (texto extendido)', () => {
    expect(msg('AD-0000000000002', ad({ sourceApp: 'facebook' }), false, 'inside')?.referral).toMatchObject({ ctwaClid: 'AfcLICK-DE-PRUEBA-0001', platform: 'facebook' });
  });

  it('la red solo es facebook o instagram: «whatsapp» u otra cosa queda sin red; sin click id pero con id de anuncio sigue habiendo referencia (faltó en 4 de 203 avisos reales)', () => {
    expect(msg('AD-0000000000003', ad({ sourceApp: 'whatsapp' }))?.referral?.platform).toBeNull();
    const sinClid = msg('AD-0000000000004', ad({ ctwaClid: undefined }))?.referral;
    expect(sinClid).toMatchObject({ ctwaClid: null, sourceId: '120210000000000001' });
  });

  it('sin click id ni id de anuncio no hay referencia; un aviso sin anuncio no la trae; lo escrito desde el teléfono tampoco', () => {
    expect(msg('AD-0000000000005', ad({ ctwaClid: undefined, sourceId: undefined }))).not.toHaveProperty('referral');
    expect(msg('AD-0000000000006', null)).not.toHaveProperty('referral');
    expect(msg('AD-0000000000007', ad(), true)).not.toHaveProperty('referral');
  });

  it('los textos se acotan y se limpian de caracteres de control; nada de esto cambia teléfono, texto ni hora del mensaje', () => {
    const m = msg('AD-0000000000008', ad({ title: `T\u0000í\u0007tulo ${'x'.repeat(400)}`, ctwaClid: ` ${'c'.repeat(600)} ` }));
    expect(m?.referral?.headline?.length).toBeLessThanOrEqual(300);
    expect(/\p{Cc}/u.test(m?.referral?.headline ?? '')).toBe(false);
    expect(m?.referral?.ctwaClid?.length).toBeLessThanOrEqual(500);
    expect(m).toMatchObject({ from: `+${CLIENT}`, kind: 'text', text: 'Hola, vengo del anuncio' });
  });
});

describe('miniatura del anuncio (adThumbnailOf) y redacción del aviso (v20 · ADR-55)', () => {
  const withAd = (thumbnail: unknown, over: Record<string, unknown> = {}) => ({ message: { conversation: 'Hola' }, contextInfo: { externalAdReply: { sourceId: '120210000000000001', title: 'Cupos', ...(thumbnail === undefined ? {} : { thumbnail }), ...over } } });
  const jpeg = [255, 216, 255, 224, 0, 16, 74, 70];

  it('lee los bytes cuando Evolution manda una lista de números (objeto con índices, como llega) o un arreglo, y detecta el tipo por su contenido', () => {
    const obj = Object.fromEntries(jpeg.map((n, i) => [String(i), n]));
    expect(adThumbnailOf(withAd(obj))).toMatchObject({ sourceId: '120210000000000001', mime: 'image/jpeg' });
    expect(adThumbnailOf(withAd(jpeg))?.bytes.equals(Buffer.from(jpeg))).toBe(true);
    expect(adThumbnailOf(withAd([0x89, 0x50, 0x4e, 0x47, 1, 2]))?.mime).toBe('image/png');
    expect(adThumbnailOf(withAd([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')]))?.mime).toBe('image/webp');
  });

  it('también acepta base64; y lo busca dentro del contenido del mensaje', () => {
    expect(adThumbnailOf(withAd(Buffer.from(jpeg).toString('base64')))?.mime).toBe('image/jpeg');
    expect(adThumbnailOf({ message: { extendedTextMessage: { text: 'x', contextInfo: { externalAdReply: { sourceId: '9', thumbnail: jpeg } } } } })?.sourceId).toBe('9');
  });

  it('rechaza lo que no es una imagen, lo muy grande, lo que no son bytes y lo que no trae id de anuncio', () => {
    expect(adThumbnailOf(withAd([1, 2, 3, 4, 5]))).toBeNull(); // bytes que no son una imagen
    expect(adThumbnailOf(withAd(['a', 'b']))).toBeNull();
    expect(adThumbnailOf(withAd([300, 216, 255, 224]))).toBeNull(); // un valor que no es un byte
    expect(adThumbnailOf(withAd(Array.from({ length: 100_001 }, () => 255)))).toBeNull();
    expect(adThumbnailOf(withAd(jpeg, { sourceId: undefined }))).toBeNull();
    expect(adThumbnailOf(withAd(undefined))).toBeNull();
    expect(adThumbnailOf({ message: { conversation: 'sin anuncio' } })).toBeNull();
    expect(adThumbnailOf(withAd('no es base64 válido ¡!'))).toBeNull();
  });

  it('el aviso que se guarda no lleva los bytes de la miniatura (ni la del anuncio ni la de un medio), pero conserva el resto', () => {
    const out = redactEvolutionPayload({ data: { contextInfo: { externalAdReply: { sourceId: '1', thumbnail: { '0': 255 }, ctwaClid: 'C' } }, message: { imageMessage: { jpegThumbnail: 'AAAA', caption: 'foto' } } }, apikey: 'SECRETA' });
    expect(JSON.stringify(out)).not.toContain('SECRETA');
    expect(out.data.contextInfo.externalAdReply).toEqual({ sourceId: '1', thumbnail: '[miniatura]', ctwaClid: 'C' });
    expect(out.data.message.imageMessage).toEqual({ jpegThumbnail: '[miniatura]', caption: 'foto' });
  });
});

describe('avisos internos de WhatsApp, copias, correcciones y tipos explicados (ADR-54, enmienda)', () => {
  const parse = (id: string, message: Record<string, unknown>, keyOver: Record<string, unknown> = {}) => parseEvolutionWebhook(upsert(id, message, {}, keyOver), NOW);
  const first = (id: string, message: Record<string, unknown>) => parse(id, message).events[0]!.event.messages[0]!;

  it('la cabecera de un álbum, fijar, la mención en un estado y las señales técnicas no son mensajes: se cuentan como ignorados y no se guardan', () => {
    const notices: Array<Record<string, unknown>> = [
      { albumMessage: { expectedImageCount: 3, expectedVideoCount: 0 }, messageContextInfo: { messageSecret: 'x' } },
      { pinInChatMessage: { key: { id: 'A' }, type: 1 } },
      { statusMentionMessage: { message: { protocolMessage: { type: 25 } } } },
      { protocolMessage: { type: 18 }, messageContextInfo: {} },
      { protocolMessage: { type: 3, ephemeralExpiration: 0 } },
    ];
    for (const [i, message] of notices.entries()) {
      const p = parse(`NTC-000000000000${i}`, message);
      expect(p.events, Object.keys(message)[0]).toEqual([]);
      expect(p).toMatchObject({ ignored: 1, ignoredReason: 'unsupported' });
    }
  });

  it('lista cerrada: otra señal, un borrado o un aviso interno que venga con contenido se siguen mostrando como no compatibles', () => {
    // El borrado de un mensaje por el cliente marca el original (no es un mensaje nuevo)
    const borrado = parse('DEL-0000000000000001', { protocolMessage: { type: 0, key: { id: 'A' } } });
    expect(borrado.events[0]!.event).toMatchObject({ messages: [], edits: [{ targetExternalId: 'A', deleted: true, fromMe: false, text: null }] });
    expect(first('UNK-0000000000000002', { protocolMessage: { type: 5 } }).kind).toBe('unsupported');
    expect(first('UNK-0000000000000003', { algoNuevoMessage: {} }).kind).toBe('unsupported');
    expect(first('UNK-0000000000000004', { albumMessage: {}, algoNuevoMessage: {} }).kind).toBe('unsupported');
    expect(first('UNK-0000000000000005', { secretEncryptedMessage: { secretEncType: 1, targetMessageKey: { id: 'A' } } }).kind).toBe('unsupported');
    expect(first('UNK-0000000000000006', { placeholderMessage: { type: 7 } }).text).toBeNull();
    // un texto manda sobre cualquier aviso que lo acompañe
    expect(first('UNK-0000000000000007', { conversation: 'hola', albumMessage: {} })).toMatchObject({ kind: 'text', text: 'hola' });
  });

  it('las copias (HD y clip de foto en movimiento) se ignoran; un «hijo» que no es copia se lee como el contenido que lleva', () => {
    for (const paired of [2, 4, 6, 8, '6']) {
      const p = parse(`CPY-${paired}`, { associatedChildMessage: { message: { videoMessage: { mimetype: 'video/mp4', contextInfo: { pairedMediaType: paired } } } } });
      expect(p.events, String(paired)).toEqual([]);
    }
    expect(parse('CPY-ASOC', { associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } }, messageContextInfo: { messageAssociation: { associationType: 10 } } }).events).toEqual([]);
    const real = parse('CHD-0000000000000001', { associatedChildMessage: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'es otra', contextInfo: { pairedMediaType: 0 } } } }, base64: '/9j/' });
    expect(real.events[0]!.event.messages[0]).toMatchObject({ kind: 'image', text: 'es otra' });
    expect(real.inlineMedia.get('CHD-0000000000000001')).toBe('/9j/');
  });

  it('una corrección cifrada marca el original sin texto; con el texto visible lo trae; llevan quién corrigió y en qué chat', () => {
    const secret = parse('EDT-0000000000000001', { secretEncryptedMessage: { secretEncType: 2, targetMessageKey: { id: 'ORIG-1' }, encPayload: 'x' }, messageContextInfo: {} });
    expect(secret.events[0]!.event).toMatchObject({ messages: [], edits: [{ targetExternalId: 'ORIG-1', text: null, fromMe: false, chatIds: [`${CLIENT}@s.whatsapp.net`, `${CLIENT}@s.whatsapp.net`] }] });
    const plain = parse('EDT-0000000000000002', { protocolMessage: { type: 14, key: { id: 'ORIG-2' }, editedMessage: { conversation: 'Soy de Guayaquil' } } }, { fromMe: true });
    expect(plain.events[0]!.event.edits).toEqual([expect.objectContaining({ targetExternalId: 'ORIG-2', text: 'Soy de Guayaquil', fromMe: true, at: new Date(1793143471 * 1000) })]);
    expect(parse('EDT-0000000000000003', { protocolMessage: { type: 14, key: { id: 'ORIG-3' }, editedMessage: { imageMessage: { caption: 'nuevo pie' } } } }).events[0]!.event.edits![0]!.text).toBe('nuevo pie');
    const long = parse('EDT-0000000000000004', { protocolMessage: { type: 14, key: { id: 'ORIG-4' }, editedMessage: { conversation: 'a'.repeat(9000) } } });
    expect(long.events[0]!.event.edits![0]!.text).toHaveLength(8000);
    // sin a qué apunta no hay corrección: se muestra como no compatible
    expect(first('EDT-0000000000000005', { protocolMessage: { type: 14, editedMessage: { conversation: 'x' } } }).kind).toBe('unsupported');
  });

  it('un pedido del catálogo, un mensaje que solo se ve en el teléfono y una plantilla de otro negocio dicen qué son', () => {
    expect(first('ORD-0000000000000001', { orderMessage: { itemCount: 2, message: 'Quiero estos', orderId: '1', sellerJid: 'x' } })).toMatchObject({ kind: 'unsupported', text: 'Pedido del catálogo de WhatsApp (2 productos). Ábrelo en WhatsApp para ver el detalle.\nQuiero estos', extra: { notice: 'order' } });
    expect(first('PHD-0000000000000001', { placeholderMessage: { type: 0 } })).toMatchObject({ kind: 'unsupported', extra: { notice: 'view_on_phone' } });
    expect(first('TMP-0000000000000001', { templateMessage: { templateId: '1', hydratedTemplate: { hydratedTitleText: 'Oferta', hydratedContentText: 'Solo hoy', hydratedFooterText: 'Salir' } } })).toMatchObject({ kind: 'interactive', text: 'Oferta\nSolo hoy\nSalir' });
    expect(first('TMP-0000000000000002', { templateMessage: { templateId: '2', interactiveMessageTemplate: { body: { text: 'Tu cita' } } } })).toMatchObject({ kind: 'interactive', text: 'Tu cita' });
    expect(first('TMP-0000000000000003', { templateMessage: { templateId: '3' } })).toMatchObject({ kind: 'unsupported', text: null });
  });
});
