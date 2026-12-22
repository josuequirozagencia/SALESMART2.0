import { afterEach, describe, expect, it, vi } from 'vitest';
import { QrSessionError } from '../../src/modules/qr/qr-session.port';
import { WahaProvider } from '../../src/modules/qr/waha.provider';

const credentials = { baseUrl: 'https://waha.example.test', apiKey: 'secret-test-key' };

describe('WahaProvider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('crea una sesión con eventos entrantes y de estado y la inicia', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await new WahaProvider().createInstance(credentials, { instance: 'ss-demo', webhookUrl: 'https://app.example.test/hook/token' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://waha.example.test/api/sessions');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      name: 'ss-demo',
      config: { webhooks: [{ url: 'https://app.example.test/hook/token', events: expect.arrayContaining(['message', 'message.any', 'message.ack', 'session.status']) }] },
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://waha.example.test/api/sessions/ss-demo/start');
  });

  it('traduce el estado de WAHA y protege la llamada con la clave de API', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ name: 'ss-demo', status: 'WORKING' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new WahaProvider().state(credentials, 'ss-demo')).resolves.toBe('open');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-Api-Key': credentials.apiKey });
  });

  it('lee el número y el perfil de la sesión abierta; sin `me` o con un @lid no inventa nada', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'ss-demo', status: 'WORKING', me: { id: '593999999999@c.us', pushName: 'Negocio' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'ss-demo', status: 'SCAN_QR_CODE' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'ss-demo', status: 'WORKING', me: { id: '88640357179513@lid' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const waha = new WahaProvider();
    await expect(waha.identity(credentials, 'ss-demo')).resolves.toEqual({ phone: '+593999999999', profileName: 'Negocio' });
    await expect(waha.identity(credentials, 'ss-demo')).resolves.toBeNull();
    await expect(waha.identity(credentials, 'ss-demo')).resolves.toBeNull();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://waha.example.test/api/sessions/ss-demo');
  });

  it('no descarga archivos de otros dominios', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(new WahaProvider().downloadMedia(credentials, 'https://attacker.test/file', 1024)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pide al servidor configurado los archivos que WAHA anuncia como localhost, sin mandar la clave a otro host', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(new Uint8Array(3), { status: 200, headers: { 'content-type': 'audio/ogg; codecs=opus' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new WahaProvider().downloadMedia(credentials, 'http://localhost:3000/api/files/ss-demo/a.oga', 1024)).resolves.toMatchObject({ mimeType: 'audio/ogg' });
    await new WahaProvider().downloadMedia(credentials, 'https://attacker.test/api/files/../secret', 1024);
    await new WahaProvider().downloadMedia(credentials, 'https://attacker.test/api/files/x', 1024);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(['https://waha.example.test/api/files/ss-demo/a.oga', 'https://waha.example.test/api/files/x']);
  });

  it('guarda solo el id del mensaje enviado y reconstruye el completo para editarlo', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'true_593939900348@c.us_3EB0AA16' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const sent = await new WahaProvider().sendText(credentials, 'ss-demo', { to: '593939900348', text: 'hola' });
    expect(sent.externalId).toBe('3EB0AA16');
    await new WahaProvider().editText(credentials, 'ss-demo', { externalId: sent.externalId, remoteJid: sent.remoteJid!, text: 'hola!' });
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(encodeURIComponent('true_593939900348@c.us_3EB0AA16'));
  });

  it('envía la nota de voz OGG diciendo su códec y pide convertir cualquier otro audio', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'true_593939900348@c.us_3EB0AA17' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const media = { to: '593939900348', kind: 'audio' as const, bytes: Buffer.from('x'), filename: null, caption: null };
    await new WahaProvider().sendMedia(credentials, 'ss-demo', { ...media, mimeType: 'audio/ogg' });
    await new WahaProvider().sendMedia(credentials, 'ss-demo', { ...media, mimeType: 'audio/mp4' });
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(String(c[1]?.body)) as { file: { mimetype: string }; convert?: boolean });
    expect(bodies[0]).toMatchObject({ file: { mimetype: 'audio/ogg; codecs=opus' } });
    expect(bodies[0]?.convert).toBeUndefined();
    expect(bodies[1]).toMatchObject({ file: { mimetype: 'audio/mp4' }, convert: true });
  });

  it('pide la foto de perfil del contacto', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ profilePictureURL: 'https://pps.whatsapp.net/a.jpg' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new WahaProvider().fetchProfilePicture(credentials, 'ss-demo', '593939900348')).resolves.toBe('https://pps.whatsapp.net/a.jpg');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://waha.example.test/api/contacts/profile-picture?contactId=593939900348%40c.us&session=ss-demo');
  });

  it('lee el historial de todos los chats por páginas, sin descargar archivos, y avisa si quedó más del tope', async () => {
    const msg = (i: number) => ({ id: `false_593939900348@c.us_M${i}`, from: '593939900348@c.us', fromMe: false, body: `hola ${i}`, timestamp: 1797604475 + i });
    const page = (from: number, n: number) => new Response(JSON.stringify(Array.from({ length: n }, (_, i) => msg(from + i))), { status: 200 });
    const fetchMock = vi.fn().mockResolvedValueOnce(page(0, 200)).mockResolvedValueOnce(page(200, 3));
    vi.stubGlobal('fetch', fetchMock);
    const all = await new WahaProvider().listRecentMessages(credentials, 'ss-demo', { sinceMs: 1_797_604_000_000, maxRecords: 1000 });
    expect(all).toMatchObject({ truncated: false });
    expect(all.records).toHaveLength(203);
    expect(all.records[0]).toMatchObject({ key: { id: 'M0', remoteJid: '593939900348@s.whatsapp.net', fromMe: false }, message: { conversation: 'hola 0' } });
    const url = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(url.pathname).toBe('/api/ss-demo/chats/all/messages');
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '200', offset: '200', sortOrder: 'desc', downloadMedia: 'false', 'filter.timestamp.gte': '1797604000' });
    fetchMock.mockReset().mockResolvedValueOnce(page(0, 200));
    const cut = await new WahaProvider().listRecentMessages(credentials, 'ss-demo', { sinceMs: 0, maxRecords: 150 });
    expect(cut.truncated).toBe(true);
    expect(cut.records).toHaveLength(150);
  });

  it('añade a una sesión ya creada los avisos que le faltan, sin cambiar la dirección; si ya los tiene no la toca', async () => {
    const hook = { url: 'https://app.example.test/v1/integrations/qr/webhook/r1?token=t', events: ['message', 'message.any', 'message.ack', 'message.reaction', 'session.status'] };
    const session = (events: string[]) => new Response(JSON.stringify({ name: 'ss-demo', config: { webhooks: [{ ...hook, events }] } }), { status: 200 });
    const fetchMock = vi.fn().mockResolvedValueOnce(session(hook.events)).mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new WahaProvider().syncEvents(credentials, 'ss-demo')).resolves.toBe(true);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PUT');
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { config: { webhooks: Array<{ url: string; events: string[] }> } };
    expect(body.config.webhooks[0]?.url).toBe(hook.url);
    expect(body.config.webhooks[0]?.events).toEqual(expect.arrayContaining(['message.edited', 'message.revoked', 'presence.update']));
    fetchMock.mockReset().mockResolvedValueOnce(session(body.config.webhooks[0]!.events));
    await expect(new WahaProvider().syncEvents(credentials, 'ss-demo')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('edita y elimina en el chat @c.us aunque el envío se anotó como @s.whatsapp.net (conexión que venía de Evolution)', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    await new WahaProvider().deleteForEveryone(credentials, 'ss-demo', { remoteJid: '593939900348@s.whatsapp.net', externalId: '3EB0AA' });
    expect(decodeURIComponent(String(fetchMock.mock.calls[0]?.[0]))).toBe('https://waha.example.test/api/ss-demo/chats/593939900348@c.us/messages/true_593939900348@c.us_3EB0AA');
  });

  /** Un WAHA de mentira: la sesión va por los estados dados (el último se repite) y anota lo que se le pide. */
  const sessionWith = (statuses: string[]) => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string, init?: { method?: string }) => {
      const path = String(url).replace(credentials.baseUrl, '');
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path.includes('/auth/qr')) return new Response(JSON.stringify({ mimetype: 'image/png', data: 'AAAA' }), { status: 200 });
      if (init?.method === 'POST') return new Response(null, { status: 201 });
      return new Response(JSON.stringify({ name: 'ss-demo', status: statuses.length > 1 ? statuses.shift() : statuses[0] }), { status: 200 });
    }));
    return calls;
  };
  const posts = (calls: string[]) => calls.filter((c) => c.startsWith('POST'));

  it('con el QR vencido (sesión FAILED) reinicia la sesión y entrega un código nuevo', async () => {
    const calls = sessionWith(['FAILED', 'STARTING', 'SCAN_QR_CODE']);
    await expect(new WahaProvider(0, 5).requestQr(credentials, 'ss-demo')).resolves.toEqual({ base64: 'data:image/png;base64,AAAA', state: 'connecting' });
    expect(posts(calls)).toEqual(['POST /api/sessions/ss-demo/restart']);
  });

  it('si reiniciar no basta, borra la vinculación vieja y arranca de cero', async () => {
    const calls = sessionWith(['FAILED', 'FAILED', 'SCAN_QR_CODE']);
    await expect(new WahaProvider(0, 5).requestQr(credentials, 'ss-demo')).resolves.toMatchObject({ state: 'connecting', base64: 'data:image/png;base64,AAAA' });
    expect(posts(calls)).toEqual(['POST /api/sessions/ss-demo/restart', 'POST /api/sessions/ss-demo/logout', 'POST /api/sessions/ss-demo/start']);
  });

  it('no reinicia una sesión que espera el escaneo ni una abierta, y si no llega a ofrecer código responde sin error', async () => {
    let calls = sessionWith(['SCAN_QR_CODE']);
    await new WahaProvider(0, 3).requestQr(credentials, 'ss-demo');
    expect(posts(calls)).toEqual([]);
    calls = sessionWith(['WORKING']);
    await expect(new WahaProvider(0, 3).requestQr(credentials, 'ss-demo')).resolves.toEqual({ base64: null, state: 'open' });
    expect(posts(calls)).toEqual([]);
    calls = sessionWith(['STARTING']);
    await expect(new WahaProvider(0, 3).requestQr(credentials, 'ss-demo')).resolves.toEqual({ base64: null, state: 'connecting' });
    expect(calls.some((c) => c.includes('/auth/qr'))).toBe(false);
  });

  it('limita el tamaño de medios descargados', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array(20), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new WahaProvider().downloadMedia(credentials, 'https://waha.example.test/api/files/1', 10)).resolves.toBeNull();
  });

  it('traduce una clave rechazada sin exponer detalles de la respuesta', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('sensitive server detail', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await new WahaProvider().state(credentials, 'ss-demo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QrSessionError);
    expect(error).toMatchObject({ code: 'not_configured' });
    expect((error as Error).message).not.toContain('sensitive');
  });
});
