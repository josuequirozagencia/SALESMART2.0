import http from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EvolutionProvider } from '../../src/modules/qr/evolution.provider';
import { FAKE_QR_KEY, FakeQrSession } from '../../src/modules/qr/qr-session.fake';
import { isRetryableQr, QrSessionError, type QrCredentials, type QrSessionProvider } from '../../src/modules/qr/qr-session.port';

/**
 * Contract test común del puerto de sesión por QR (M9.6): lo cumplen el fake y el adaptador de Evolution (este contra un servidor HTTP simulado con las rutas y las formas del spike del 2026-10-27).
 * Cada implementación se prepara con `harness`; lo que ocurre «en WhatsApp» (la sesión se abre, se cae) lo decide la prueba con `openSession` y `dropSession`.
 */
interface Harness {
  readonly provider: QrSessionProvider;
  readonly creds: QrCredentials;
  readonly badCreds: QrCredentials;
  openSession(instance: string): void;
  dropSession(instance: string): void;
  /** «WhatsApp» tiene esta foto para este número. */
  givePicture(phone: string, url: string): void;
  /** «Evolution» tiene guardados estos mensajes (forma de un `messages.upsert`) para esta instancia. */
  giveMessages(instance: string, records: Array<Record<string, unknown>>): void;
}

// ---- servidor de Evolution simulado --------------------------------------------------------------------------------------------------------
const KEY = 'evo-global-key-for-tests';
const states = new Map<string, 'open' | 'connecting' | 'close'>();
const pictures = new Map<string, string>();
const storedMessages = new Map<string, Array<Record<string, unknown>>>();
/** Los cuerpos de los mensajes que el servidor simulado recibió (para comprobar lo que el adaptador manda). */
const sentBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
let seq = 0;
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers['apikey'] !== KEY) return send(401, { status: 401, error: 'Unauthorized', response: { message: 'Unauthorized' } });
      const url = new URL(req.url ?? '/', 'http://x');
      const [, a, b, name] = url.pathname.split('/');
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      if (a === 'instance' && b === 'create') {
        states.set(String(body['instanceName']), 'connecting');
        return send(201, { instance: { instanceName: body['instanceName'], status: 'created' } });
      }
      const inst = name ? decodeURIComponent(name) : '';
      const known = states.has(inst);
      if (!known) return send(404, { status: 404, error: 'Not Found', response: { message: [`The "${inst}" instance does not exist`] } });
      if (a === 'instance' && b === 'connect') return send(200, states.get(inst) === 'open' ? { instance: { instanceName: inst, state: 'open' } } : { pairingCode: null, code: '2@x', base64: 'data:image/png;base64,QRQR', count: 1 });
      if (a === 'instance' && b === 'connectionState') return send(200, { instance: { instanceName: inst, state: states.get(inst) } });
      if (a === 'instance' && b === 'logout') return states.set(inst, 'close'), send(200, { status: 'SUCCESS', error: false, response: { message: 'Instance logged out' } });
      if (a === 'instance' && b === 'delete') return states.delete(inst), send(200, { status: 'SUCCESS' });
      if (a === 'chat' && b === 'fetchProfilePictureUrl') {
        if (states.get(inst) !== 'open') return send(400, { status: 400, error: 'Bad Request', response: { message: ['Connection Closed'] } });
        return send(201, { wuid: `${String(body['number'])}@s.whatsapp.net`, profilePictureUrl: pictures.get(String(body['number'])) ?? null });
      }
      if (a === 'chat' && b === 'findMessages') {
        const fromMe = ((body['where'] as { key?: { fromMe?: boolean } } | undefined)?.key?.fromMe) === true;
        const all = (storedMessages.get(inst) ?? []).filter((r) => (r['key'] as { fromMe: boolean }).fromMe === fromMe).sort((x, y) => Number(y['messageTimestamp']) - Number(x['messageTimestamp']));
        const size = Number(body['offset'] ?? 50);
        const page = Number(body['page'] ?? 1);
        return send(200, { messages: { total: all.length, pages: Math.ceil(all.length / size), currentPage: page, records: all.slice((page - 1) * size, page * size) } });
      }
      if (a === 'chat' && (b === 'updateMessage' || b === 'deleteMessageForEveryone')) {
        sentBodies.push({ path: `${req.method} ${url.pathname}`, body });
        if (states.get(inst) !== 'open') return send(400, { status: 400, error: 'Bad Request', response: { message: ['Connection Closed'] } });
        return send(201, { key: { id: '3EB0SIMPROTOCOL' } });
      }
      if (a === 'message') {
        sentBodies.push({ path: url.pathname, body });
        if (states.get(inst) !== 'open') return send(400, { status: 400, error: 'Bad Request', response: { message: ['Connection Closed'] } });
        seq += 1;
        return send(201, { key: { remoteJid: `${String(body['number'])}@s.whatsapp.net`, fromMe: true, id: `3EB0SIM${String(seq).padStart(12, '0')}` }, status: 'PENDING', messageType: 'conversation' });
      }
      return send(404, { status: 404, error: 'Not Found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const harnesses: Array<[string, () => Harness]> = [
  [
    'fake',
    () => {
      const provider = new FakeQrSession();
      return { provider, creds: { baseUrl: 'http://fake', apiKey: FAKE_QR_KEY }, badCreds: { baseUrl: 'http://fake', apiKey: 'otra' }, openSession: (i) => provider.setState(i, 'open'), dropSession: (i) => provider.setState(i, 'closed'), givePicture: (p, u) => void provider.pictures.set(p, u), giveMessages: (i, r) => void provider.stored.set(i, r) };
    },
  ],
  [
    'evolution (servidor simulado)',
    () => ({ provider: new EvolutionProvider(), creds: { baseUrl: base, apiKey: KEY }, badCreds: { baseUrl: base, apiKey: 'otra' }, openSession: (i) => void states.set(i, 'open'), dropSession: (i) => void states.set(i, 'close'), givePicture: (p, u) => void pictures.set(p, u), giveMessages: (i, r) => void storedMessages.set(i, r) }),
  ],
];

describe.each(harnesses)('puerto de sesión por QR: %s', (_name, make) => {
  const hook = 'https://app.ejemplo.com/v1/integrations/qr/webhook/RUTA?token=SECRETO-DEL-WEBHOOK';
  let n = 0;
  const fresh = async (h: Harness): Promise<string> => {
    n += 1;
    const instance = `ss-contract-${_name.length}-${n}-${Date.now()}`;
    await h.provider.createInstance(h.creds, { instance, webhookUrl: hook });
    return instance;
  };

  it('crear la instancia deja la sesión «connecting» y pide un QR con imagen; con la sesión abierta no hay QR', async () => {
    const h = make();
    const i = await fresh(h);
    expect(await h.provider.state(h.creds, i)).toBe('connecting');
    const qr = await h.provider.requestQr(h.creds, i);
    expect(qr.state).toBe('connecting');
    expect(qr.base64).toMatch(/^data:image\/png;base64,.+/);
    h.openSession(i);
    expect(await h.provider.state(h.creds, i)).toBe('open');
    expect(await h.provider.requestQr(h.creds, i)).toMatchObject({ base64: null, state: 'open' });
  });

  it('con la sesión abierta se envía texto y un archivo, y cada mensaje recibe su propio identificador', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const a = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'Hola' });
    const b = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'Otra vez' });
    expect(a.externalId).toBeTruthy();
    expect(b.externalId).not.toBe(a.externalId);
    const img = await h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'image', bytes: Buffer.from('png'), mimeType: 'image/png', filename: null, caption: 'mira' });
    const doc = await h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'document', bytes: Buffer.from('pdf'), mimeType: 'application/pdf', filename: 'a.pdf', caption: null });
    const aud = await h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'audio', bytes: Buffer.from('ogg'), mimeType: 'audio/ogg', filename: null, caption: null });
    expect(new Set([a.externalId, b.externalId, img.externalId, doc.externalId, aud.externalId]).size).toBe(5);
  });

  it('una respuesta citada (replyTo) sale igual que un texto y devuelve su identificador (v13 S3.3)', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const a = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'Sí, a las 10', replyTo: { externalId: 'WAID-CITADO-1', fromMe: false, text: '¿Atienden mañana?' } });
    const b = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'Gracias', replyTo: { externalId: 'WAID-CITADO-2', fromMe: true, text: null } });
    expect(a.externalId).toBeTruthy();
    expect(b.externalId).not.toBe(a.externalId);
  });

  it('la foto de perfil: la dirección si el número la tiene, null si no; con la sesión caída falla «session_down» y con una clave mala «not_configured»', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    h.givePicture('593990000020', 'https://pps.whatsapp.net/v/foto.jpg');
    expect(await h.provider.fetchProfilePicture(h.creds, i, '593990000020')).toBe('https://pps.whatsapp.net/v/foto.jpg');
    expect(await h.provider.fetchProfilePicture(h.creds, i, '593990000021')).toBeNull();
    await expect(h.provider.fetchProfilePicture(h.badCreds, i, '593990000020')).rejects.toMatchObject({ code: 'not_configured' });
    await expect(h.provider.fetchProfilePicture(h.creds, 'no-existe-0000', '593990000020')).rejects.toMatchObject({ code: 'not_found' });
    h.dropSession(i);
    await expect(h.provider.fetchProfilePicture(h.creds, i, '593990000020')).rejects.toMatchObject({ code: 'session_down' });
  });

  it('ponerse al día (v19 B3): devuelve entrantes y escritos desde el teléfono dentro del periodo, los más nuevos primero, con tope y aviso de truncado', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const now = Math.floor(Date.now() / 1000);
    const rec = (id: string, ageH: number, fromMe: boolean): Record<string, unknown> => ({ key: { id, fromMe, remoteJid: '593990000030@s.whatsapp.net' }, message: { conversation: 'x' }, messageTimestamp: now - ageH * 3600 });
    const grp = rec('G', 1, false);
    (grp['key'] as { remoteJid: string }).remoteJid = '120363424375113025@g.us';
    const est = rec('S', 1, false);
    (est['key'] as { remoteJid: string }).remoteJid = 'status@broadcast';
    h.giveMessages(i, [rec('A', 1, false), rec('B', 5, false), rec('C', 30, false), rec('D', 2, true), rec('E', 90, false), grp, est]);
    const r = await h.provider.listRecentMessages(h.creds, i, { sinceMs: Date.now() - 48 * 3_600_000, maxRecords: 100 });
    expect(r.truncated).toBe(false);
    expect(r.records.map((x) => (x['key'] as { id: string }).id).sort()).toEqual(['A', 'B', 'C', 'D']);
    const cut = await h.provider.listRecentMessages(h.creds, i, { sinceMs: Date.now() - 48 * 3_600_000, maxRecords: 2 });
    expect(cut.records).toHaveLength(3); // 2 entrantes (el tope vale por sentido) + 1 escrito desde el teléfono; los grupos y estados no cuentan
    expect(cut.truncated).toBe(true);
    expect(await h.provider.listRecentMessages(h.creds, i, { sinceMs: Date.now(), maxRecords: 10 })).toMatchObject({ records: [], truncated: false });
    await expect(h.provider.listRecentMessages(h.badCreds, i, { sinceMs: 0, maxRecords: 1 })).rejects.toMatchObject({ code: 'not_configured' });
    await expect(h.provider.listRecentMessages(h.creds, 'no-existe-0000', { sinceMs: 0, maxRecords: 1 })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('un archivo sin extensión en el nombre se envía igual (Evolution calcula el tipo a partir del nombre)', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const before = sentBodies.length;
    const send = (kind: 'image' | 'video' | 'document', mimeType: string, filename: string | null) => h.provider.sendMedia(h.creds, i, { to: '593990000002', kind, bytes: Buffer.from('x'), mimeType, filename, caption: null });
    await send('image', 'image/jpeg', 'UÑAS');
    await send('image', 'image/png', 'favicon.png');
    await send('video', 'video/mp4', 'Demostración');
    await send('document', 'application/pdf', 'Lista de precios');
    if (_name.startsWith('fake')) return;
    expect(sentBodies.slice(before).map((s) => [s.body['fileName'], s.body['mimetype']])).toEqual([
      ['UÑAS.jpg', 'image/jpeg'],
      ['favicon.jpg', 'image/jpeg'],
      ['Demostración.mp4', 'video/mp4'],
      ['Lista de precios.pdf', 'application/pdf'],
    ]);
  });

  it('un PNG con transparencia sale sobre blanco como imagen e intacto como documento', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const transparent = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const before = sentBodies.length;
    await h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'image', bytes: transparent, mimeType: 'image/png', filename: 'logo.png', caption: null });
    await h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'document', bytes: transparent, mimeType: 'image/png', filename: 'logo', caption: null });
    if (_name.startsWith('fake')) return;
    const [photo, file] = sentBodies.slice(before).map((s) => s.body);
    expect(photo).toMatchObject({ mediatype: 'image', fileName: 'logo.jpg', mimetype: 'image/jpeg' });
    expect([...(await sharp(Buffer.from(String(photo!['media']), 'base64')).raw().toBuffer()).subarray(0, 3)]).toEqual([255, 255, 255]);
    expect(file).toMatchObject({ mediatype: 'document', fileName: 'logo.png', mimetype: 'image/png', media: transparent.toString('base64') });
  });

  it('un sticker no se puede enviar por QR', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    await expect(h.provider.sendMedia(h.creds, i, { to: '593990000002', kind: 'sticker', bytes: Buffer.from('x'), mimeType: 'image/webp', filename: null, caption: null })).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('un envío devuelve el chat donde quedó, y con eso se puede editar el texto y eliminar para todos', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const sent = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'Cuesta 10' });
    expect(sent.remoteJid).toBe('593990000002@s.whatsapp.net');
    const target = { externalId: sent.externalId, remoteJid: sent.remoteJid! };
    const before = sentBodies.length;
    await expect(h.provider.editText(h.creds, i, { ...target, text: 'Cuesta 12' })).resolves.toBeUndefined();
    await expect(h.provider.deleteForEveryone(h.creds, i, target)).resolves.toBeUndefined();
    if (_name.startsWith('fake')) return;
    const key = { id: sent.externalId, fromMe: true, remoteJid: sent.remoteJid };
    expect(sentBodies.slice(before)).toEqual([
      { path: `POST /chat/updateMessage/${i}`, body: { number: sent.remoteJid, key, text: 'Cuesta 12' } },
      { path: `DELETE /chat/deleteMessageForEveryone/${i}`, body: key },
    ]);
  });

  it('editar y eliminar fallan igual que un envío: sesión caída, clave mala o instancia que no existe, sin el texto en el error', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    const target = { externalId: 'WAID-1', remoteJid: '593990000002@s.whatsapp.net' };
    await expect(h.provider.editText(h.badCreds, i, { ...target, text: 'x' })).rejects.toMatchObject({ code: 'not_configured' });
    await expect(h.provider.deleteForEveryone(h.creds, 'no-existe-0000', target)).rejects.toMatchObject({ code: 'not_found' });
    h.dropSession(i);
    const e = (await h.provider.editText(h.creds, i, { ...target, text: 'texto-privado' }).catch((x: unknown) => x)) as QrSessionError;
    expect(e.code).toBe('session_down');
    expect(e.message).not.toMatch(/593990000002|texto-privado/);
    await expect(h.provider.deleteForEveryone(h.creds, i, target)).rejects.toMatchObject({ code: 'session_down' });
  });

  it('con la sesión caída el envío falla «session_down» y ESO se puede reintentar (el mensaje espera)', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    h.dropSession(i);
    const e = await h.provider.sendText(h.creds, i, { to: '593990000002', text: 'secreto del cliente' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(QrSessionError);
    expect((e as QrSessionError).code).toBe('session_down');
    expect(isRetryableQr((e as QrSessionError).code)).toBe(true);
    expect(await h.provider.state(h.creds, i)).not.toBe('open');
  });

  it('cerrar la sesión la deja fuera de «open»', async () => {
    const h = make();
    const i = await fresh(h);
    h.openSession(i);
    await h.provider.logout(h.creds, i);
    expect(await h.provider.state(h.creds, i)).not.toBe('open');
  });

  it('una clave equivocada → not_configured; una instancia que no existe → not_found; borrar una que no existe NO falla', async () => {
    const h = make();
    const i = await fresh(h);
    await expect(h.provider.state(h.badCreds, i)).rejects.toMatchObject({ code: 'not_configured' });
    await expect(h.provider.requestQr(h.creds, 'no-existe-0000')).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.provider.sendText(h.creds, 'no-existe-0000', { to: '593990000002', text: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.provider.deleteInstance(h.creds, 'no-existe-0000')).resolves.toBeUndefined();
    await h.provider.deleteInstance(h.creds, i);
    await expect(h.provider.state(h.creds, i)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('los errores nunca llevan la clave, el teléfono, el texto ni la dirección del webhook', async () => {
    const h = make();
    const i = await fresh(h);
    const errors = await Promise.all([
      h.provider.state(h.badCreds, i).catch((x: unknown) => x),
      h.provider.sendText(h.creds, i, { to: '593990000002', text: 'texto-privado' }).catch((x: unknown) => x), // sesión sin abrir
      h.provider.requestQr(h.creds, 'no-existe-0000').catch((x: unknown) => x),
    ]);
    for (const e of errors) {
      expect(e).toBeInstanceOf(QrSessionError);
      expect((e as Error).message).not.toMatch(/593990000002|texto-privado|evo-global-key|fake-qr-key|SECRETO-DEL-WEBHOOK|otra/);
    }
  });
});

describe('adaptador de Evolution: la cita viaja como `quoted` (v13 S3.3; forma de la API v2, sin validar contra un servidor real)', () => {
  it('con replyTo manda quoted con el id, de quién era y su texto; sin replyTo no manda nada de más', async () => {
    const p = new EvolutionProvider();
    const creds = { baseUrl: base, apiKey: KEY };
    const instance = `ss-quoted-${Date.now()}`;
    await p.createInstance(creds, { instance, webhookUrl: 'https://app.ejemplo.com/h' });
    states.set(instance, 'open');
    sentBodies.length = 0;
    await p.sendText(creds, instance, { to: '593990000002', text: 'Respuesta', replyTo: { externalId: 'WAID-X', fromMe: false, text: 'Pregunta del cliente' } });
    await p.sendText(creds, instance, { to: '593990000002', text: 'Sin cita' });
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]!.path).toBe(`/message/sendText/${instance}`);
    expect(sentBodies[0]!.body).toEqual({ number: '593990000002', text: 'Respuesta', quoted: { key: { id: 'WAID-X', fromMe: false, remoteJid: '593990000002@s.whatsapp.net' }, message: { conversation: 'Pregunta del cliente' } } });
    expect(sentBodies[1]!.body).toEqual({ number: '593990000002', text: 'Sin cita' });
  });
});

describe('adaptador de Evolution: lo que el servidor simulado no puede probar', () => {
  it('un servidor que no responde → unavailable (y se puede reintentar), sin la dirección en el mensaje', async () => {
    const e = (await new EvolutionProvider().state({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }, 'x').catch((x: unknown) => x)) as QrSessionError;
    expect(e.code).toBe('unavailable');
    expect(isRetryableQr(e.code)).toBe(true);
    expect(e.message).not.toMatch(/127\.0\.0\.1/);
  });
});
