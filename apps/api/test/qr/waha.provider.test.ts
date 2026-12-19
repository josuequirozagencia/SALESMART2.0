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
