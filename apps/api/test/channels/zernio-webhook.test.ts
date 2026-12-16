// ADR-82 82.2 — Lector de los avisos de Zernio (funciones puras) y descarga de sus archivos. La forma viene de la documentación de Zernio y del spike de Messenger.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseZernioMessage, readZernioEnvelope, verifyZernioSignature, zernioDisconnectionIntentional } from '../../src/modules/channels';
import { allowedMediaUrl, downloadSocialMedia, SocialError } from '../../src/modules/social';

const AT = new Date('2026-12-03T15:00:00Z');

const notice = (o: { event?: string; platform?: string; message?: Record<string, unknown>; conversation?: Record<string, unknown>; metadata?: Record<string, unknown> } = {}) => {
  const event = o.event ?? 'message.received';
  const platform = o.platform ?? 'facebook';
  return {
    id: 'evt-1',
    event,
    timestamp: AT.toISOString(),
    profiles: [{ id: 'perfil1', externalId: '01890000-0000-7000-8000-000000000001' }],
    account: { accountId: 'cuenta1', platform },
    conversation: { id: 'conv1', participantId: '700000001', participantName: 'Pedro', ...o.conversation },
    message: { id: 'msg1', conversationId: 'conv1', platform, platformMessageId: 'm_abc', direction: event === 'message.received' ? 'incoming' : 'outgoing', text: 'Hola', attachments: [], sender: { id: event === 'message.received' ? '700000001' : 'cuenta1', name: 'Pedro' }, sentAt: AT.toISOString(), ...o.message },
    ...(o.metadata ? { metadata: o.metadata } : {}),
  };
};
const first = (body: unknown) => parseZernioMessage(body, AT).events[0]!.messages[0]!;

describe('firma y sobre', () => {
  it('solo vale la firma HMAC-SHA256 del cuerpo exacto con el secreto', () => {
    const raw = Buffer.from('{"a":1}');
    const good = createHmac('sha256', 's3cr3t').update(raw).digest('hex');
    expect(verifyZernioSignature(raw, good, 's3cr3t')).toBe(true);
    expect(verifyZernioSignature(raw, good.toUpperCase(), 's3cr3t')).toBe(true);
    expect(verifyZernioSignature(Buffer.from('{"a": 1}'), good, 's3cr3t')).toBe(false);
    expect(verifyZernioSignature(raw, good, 'otro')).toBe(false);
    for (const bad of [undefined, '', 'sha256=' + good, 'zz', good.slice(2)]) expect(verifyZernioSignature(raw, bad, 's3cr3t')).toBe(false);
    expect(verifyZernioSignature(raw, createHmac('sha256', '').update(raw).digest('hex'), '')).toBe(false);
  });

  it('lee la cuenta, los perfiles declarados y si es de prueba; sin cuenta no hay aviso', () => {
    expect(readZernioEnvelope(notice())).toEqual({ eventId: 'evt-1', event: 'message.received', accountId: 'cuenta1', profileIds: ['perfil1'], externalIds: ['01890000-0000-7000-8000-000000000001'], test: false });
    expect(readZernioEnvelope({ ...notice(), test: true })!.test).toBe(true);
    expect(readZernioEnvelope({ id: 'x', event: 'message.received' })).toBeNull();
    expect(readZernioEnvelope({ ...notice(), account: { accountId: "'; DROP" } })).toBeNull();
    expect(readZernioEnvelope('texto')).toBeNull();
  });

  it('distingue una desconexión pedida de una caída', () => {
    expect(zernioDisconnectionIntentional({ account: { disconnectionType: 'intentional' } })).toBe(true);
    expect(zernioDisconnectionIntentional({ account: { disconnectionType: 'unintentional' } })).toBe(false);
    expect(zernioDisconnectionIntentional({})).toBe(false);
  });
});

describe('mensajes', () => {
  it('Messenger: el cliente se identifica por la conversación, sin teléfono; a quien se responde es la conversación', () => {
    const p = parseZernioMessage(notice(), AT);
    expect(p.ignored).toBeNull();
    expect(p.events[0]!.phoneNumberId).toBe('cuenta1');
    expect(p.events[0]!.messages[0]).toMatchObject({ externalId: 'm_abc', from: null, social: { kind: 'fb_sender', value: '700000001' }, fromRaw: 'conv1', profileName: 'Pedro', kind: 'text', text: 'Hola', extra: { zernio_message_id: 'msg1' } });
    expect(p.events[0]!.messages[0]!.origin).toBeUndefined();
    expect(first(notice({ platform: 'instagram' }))).toMatchObject({ social: { kind: 'ig_sender' } });
  });

  it('lo que sale de la cuenta es de salida «external» y el cliente sigue siendo la otra parte', () => {
    expect(first(notice({ event: 'message.sent' }))).toMatchObject({ origin: 'external', social: { value: '700000001' } });
    // En un saliente el remitente es la cuenta de la empresa: sin participante no se adivina
    expect(parseZernioMessage(notice({ event: 'message.sent', conversation: { participantId: undefined } }), AT)).toEqual({ events: [], ignored: 'malformed' });
  });

  it('WhatsApp: teléfono y BSUID; sin ninguno se cuenta como sin teléfono; los grupos se ignoran', () => {
    const wa = first(notice({ platform: 'whatsapp', conversation: { participantId: '593987001122' }, message: { sender: { id: '593987001122', phoneNumber: '+593987001122', businessScopedUserId: 'EC.1234567890' } } }));
    expect(wa).toMatchObject({ from: '+593987001122', bsuid: 'EC.1234567890' });
    expect(wa.social).toBeUndefined();
    expect(parseZernioMessage(notice({ platform: 'whatsapp', conversation: { participantId: 'xx' }, message: { sender: { id: 'xx' } } }), AT).ignored).toBe('no_phone');
    expect(parseZernioMessage(notice({ platform: 'whatsapp', conversation: { participantId: '120363000@g.us' } }), AT).ignored).toBe('group');
    expect(parseZernioMessage(notice({ conversation: { isGroup: true } }), AT).ignored).toBe('group');
  });

  it('otras redes, otros avisos y formas raras no producen mensajes', () => {
    expect(parseZernioMessage(notice({ platform: 'tiktok' }), AT).ignored).toBe('unsupported');
    expect(parseZernioMessage(notice({ event: 'comment.received' }), AT).ignored).toBe('unsupported');
    expect(parseZernioMessage(notice({ message: { direction: 'outgoing' } }), AT).ignored).toBe('malformed');
    expect(parseZernioMessage(notice({ message: { id: undefined, platformMessageId: undefined } }), AT).ignored).toBe('malformed');
    expect(parseZernioMessage(null, AT).ignored).toBe('malformed');
  });

  it('archivos: uno por mensaje, el texto va con el primero, la nota de voz se marca y un enlace no https se descarta', () => {
    const p = parseZernioMessage(notice({ message: { attachments: [{ type: 'image', url: 'https://scontent.fbcdn.net/a.jpg' }, { type: 'audio', url: 'https://cdn.fbsbx.com/b.ogg', payload: { voice: true } }, { type: 'video', url: 'http://sin-cifrar.test/c.mp4' }] } }), AT);
    const ms = p.events[0]!.messages;
    expect(ms.map((m) => [m.externalId, m.kind, m.text])).toEqual([['m_abc', 'image', 'Hola'], ['m_abc#2', 'audio', null], ['m_abc#3', 'video', null]]);
    expect(ms[0]!.media).toMatchObject({ id: 'zernio:msg1:0', url: 'https://scontent.fbcdn.net/a.jpg' });
    expect(ms[1]!.extra).toMatchObject({ voice_note: true });
    expect(ms[2]!.media).toBeNull();
  });

  it('un mensaje solo con archivo no trae texto; una publicación compartida y un pedido dicen qué son', () => {
    expect(first(notice({ message: { text: undefined, attachments: [{ type: 'image', url: 'https://scontent.fbcdn.net/a.jpg' }] } }))).toMatchObject({ kind: 'image', text: null });
    expect(first(notice({ message: { text: undefined, attachments: [{ type: 'share', url: 'https://www.instagram.com/p/x' }] } }))).toMatchObject({ kind: 'unsupported', extra: { notice: 'share' } });
    expect(first(notice({ platform: 'whatsapp', conversation: { participantId: '593987001122' }, message: { text: undefined, metadata: { order: {} } } }))).toMatchObject({ kind: 'unsupported', extra: { notice: 'order' } });
    expect(first(notice({ message: { text: undefined } }))).toMatchObject({ kind: 'unsupported', text: null });
  });

  it('el anuncio y la cita viajan solo en el primer mensaje; un saliente no atribuye anuncio', () => {
    const metadata = { quotedMessageId: 'm_previo', referral: { ad_id: '1200001', source: 'ADS', ctwa_clid: 'clid-1', ads_context_data: { ad_title: 'Promo', photo_url: 'https://scontent.fbcdn.net/t.jpg' } } };
    expect(first(notice({ metadata }))).toMatchObject({ replyToExternalId: 'm_previo', referral: { sourceId: '1200001', headline: 'Promo', ctwaClid: 'clid-1', platform: 'facebook', thumbnailUrl: 'https://scontent.fbcdn.net/t.jpg' } });
    expect(first(notice({ event: 'message.sent', metadata })).referral).toBeUndefined();
    expect(first(notice({ metadata: { referral: { source: 'SHORTLINK' } } })).referral).toBeUndefined();
  });

  it('la miniatura del anuncio sale del fotograma del video o, si es de imagen, de la imagen (referral o metadata de Zernio)', () => {
    const thumb = (metadata: Record<string, unknown>) => first(notice({ platform: 'whatsapp', conversation: { participantId: '593987001122' }, metadata })).referral?.thumbnailUrl;
    expect(thumb({ referral: { source_id: '1200002', source_type: 'ad', image_url: 'https://scontent.fbcdn.net/img.jpg' } })).toBe('https://scontent.fbcdn.net/img.jpg');
    expect(thumb({ referral: { source_id: '1200003', source_type: 'ad', video_url: 'https://video.fbcdn.net/v.mp4', thumbnail_url: 'https://scontent.fbcdn.net/frame.jpg', image_url: 'https://scontent.fbcdn.net/img.jpg' } })).toBe('https://scontent.fbcdn.net/frame.jpg');
    expect(thumb({ referral: { source_id: '1200004', source_type: 'ad' }, ctwa_image_url: 'https://scontent.fbcdn.net/ctwa.jpg' })).toBe('https://scontent.fbcdn.net/ctwa.jpg');
    expect(thumb({ referral: { source_id: '1200005', source_type: 'ad', image_url: 'http://inseguro.test/a.jpg' } })).toBeNull();
  });
});

describe('descarga de archivos', () => {
  it('solo https de los dominios de Zernio y de Meta, sin puerto ni usuario', () => {
    for (const ok of ['https://zernio.com/api/v1/whatsapp/media/1', 'https://api.zernio.com/x', 'https://scontent.xx.fbcdn.net/a', 'https://cdn.fbsbx.com/a', 'https://x.cdninstagram.com/a']) expect(allowedMediaUrl(ok), ok).toBeTruthy();
    for (const bad of ['http://zernio.com/x', 'https://zernio.com.malo.test/x', 'https://malozernio.com/x', 'https://127.0.0.1/x', 'https://a:b@zernio.com/x', 'https://zernio.com:8443/x', 'no es una dirección']) expect(allowedMediaUrl(bad), bad).toBeFalsy();
  });

  const reply = (status: number, headers: Record<string, string> = {}, body = 'abc') => new Response(status >= 300 && status < 400 ? null : body, { status, headers });

  it('la clave solo viaja a Zernio, y cada redirección se vuelve a revisar', async () => {
    const seen: Array<[string, string | null]> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push([String(url), new Headers(init?.headers).get('authorization')]);
      return seen.length === 1 ? reply(302, { location: 'https://scontent.fbcdn.net/final.jpg' }) : reply(200, { 'content-type': 'image/jpeg; charset=binary' });
    }) as typeof fetch;
    const file = await downloadSocialMedia('sk_clave', 'https://zernio.com/api/v1/whatsapp/media/1', 100, fetchImpl);
    expect(file.bytes.toString()).toBe('abc');
    expect(file.mimeType).toBe('image/jpeg');
    expect(seen).toEqual([['https://zernio.com/api/v1/whatsapp/media/1', 'Bearer sk_clave'], ['https://scontent.fbcdn.net/final.jpg', null]]);
  });

  it('una redirección fuera de la lista, un archivo grande y un enlace vencido fallan sin descargar', async () => {
    const fails = async (response: Response, url = 'https://scontent.fbcdn.net/a', max = 100) => downloadSocialMedia('k', url, max, (async () => response) as typeof fetch).then(() => null, (e: unknown) => (e instanceof SocialError ? e.code : 'otro'));
    expect(await fails(reply(302, { location: 'https://malo.test/x' }))).toBe('media_blocked');
    expect(await fails(reply(200), 'https://malo.test/x')).toBe('media_blocked');
    expect(await fails(reply(200, {}, 'x'.repeat(200)))).toBe('media_too_large');
    expect(await fails(reply(403))).toBe('media_unavailable');
  });
});

describe('estados de entrega (ADR-82, 82.3)', () => {
  // La forma de `message.read` es la observada con una cuenta real de Messenger (2026-12-04), sin datos; `delivered` y `failed` vienen de la documentación (sin validar)
  const status = (event: string, o: { direction?: string; platformMessageId?: string | null; error?: unknown } = {}) => ({
    id: 'evt-9',
    event,
    statusAt: '2026-12-04T10:00:00.000Z',
    timestamp: AT.toISOString(),
    account: { accountId: 'cuenta1', platform: 'facebook' },
    conversation: { id: 'conv1' },
    message: { id: 'msg1', platform: 'facebook', direction: o.direction ?? 'outgoing', ...(o.platformMessageId === null ? {} : { platformMessageId: o.platformMessageId ?? 'm_abc' }) },
    ...(o.error ? { error: o.error } : {}),
  });

  it('entregado, leído y no entregado llegan como estado del mensaje nuestro, con la hora del aviso', () => {
    for (const [event, state] of [['message.delivered', 'delivered'], ['message.read', 'read'], ['message.failed', 'failed']] as const) {
      const parsed = parseZernioMessage(status(event), AT);
      expect(parsed.events[0]).toMatchObject({ phoneNumberId: 'cuenta1', messages: [], statuses: [{ externalId: 'm_abc', state, at: new Date('2026-12-04T10:00:00.000Z') }] });
    }
  });

  it('de un fallo solo queda el código: nunca el texto del proveedor', () => {
    const [s] = parseZernioMessage(status('message.failed', { error: { code: 131047, message: 'Se escribió a +593999000111' } }), AT).events[0]!.statuses;
    expect(s!.error).toEqual({ code: '131047', title: 'la red social no pudo entregar el mensaje' });
    const [odd] = parseZernioMessage(status('message.failed', { error: { code: 'texto con espacios y +593' } }), AT).events[0]!.statuses;
    expect(odd!.error!.code).toBe('sin_codigo');
  });

  it('el acuse de un mensaje que NOS enviaron, o sin identificador, se ignora', () => {
    expect(parseZernioMessage(status('message.read', { direction: 'incoming' }), AT)).toMatchObject({ events: [], ignored: 'receipt' });
    expect(parseZernioMessage(status('message.read', { platformMessageId: null }), AT)).toMatchObject({ events: [], ignored: 'malformed' });
  });
});
