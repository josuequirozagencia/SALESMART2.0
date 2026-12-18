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
