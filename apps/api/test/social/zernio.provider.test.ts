// ADR-82 82.1 — Contrato del puerto social y adaptador de Zernio contra un servidor simulado (SIN VALIDAR contra Zernio real).
import { describe, expect, it } from 'vitest';
import { FAKE_TEMPLATES } from '../../src/modules/channels';
import { FakeSocialProvider, SocialError, ZernioProvider } from '../../src/modules/social';
import { KEY, REDIRECT, socialProviderContract } from './social.contract';

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

/** Un Zernio de mentira, escrito según su documentación: perfiles, enlace de conexión, cuentas y desconexión. */
function simulatedZernio() {
  const profiles = new Map<string, { externalId: string; name: string }>();
  let accounts: Array<Record<string, unknown>> = [];
  const seen: Seen[] = [];
  let seq = 0;
  let forced: Response | null = null;
  const sentByKey = new Map<string, unknown>();
  // Las plantillas como las lista Zernio: tipos en mayúsculas y sin `parameter_format`
  const templates: Array<Record<string, unknown>> = FAKE_TEMPLATES.filter((t) => t.status === 'approved').map((t) => ({
    id: t.externalId,
    name: t.name,
    language: t.language,
    status: 'APPROVED',
    category: t.category.toUpperCase(),
    components: [{ type: 'BODY', text: t.body!.text }],
  }));
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    seen.push({ method, path: url.pathname, query: url.searchParams, headers, body });
    await Promise.resolve();
    if (forced) {
      const f = forced;
      forced = null;
      return f;
    }
    if (headers['authorization'] !== `Bearer ${KEY}`) return json(401, { error: 'Unauthorized' });
    const path = url.pathname.replace('/api/v1', '');
    if (method === 'POST' && path === '/profiles') {
      const externalId = String(body!['externalId']);
      const existing = [...profiles].find(([, p]) => p.externalId === externalId);
      if (existing) return json(409, { error: 'ya existe', code: 'profile_external_id_conflict', details: { existingProfileId: existing[0] } });
      const id = `prof${++seq}`;
      profiles.set(id, { externalId, name: String(body!['name']) });
      return json(201, { message: 'ok', profile: { _id: id, name: body!['name'], externalId } });
    }
    const connect = /^\/connect\/(\w+)$/.exec(path);
    if (method === 'GET' && connect) {
      const profileId = url.searchParams.get('profileId')!;
      if (!profiles.has(profileId)) return json(404, { error: 'no', type: 'not_found' });
      return json(200, { authUrl: `https://www.facebook.com/dialog/oauth?p=${connect[1]}&profileId=${profileId}`, state: 'x' });
    }
    // Devuelve TODO a propósito: el adaptador debe quedarse solo con las del perfil pedido
    if (method === 'GET' && path === '/accounts') return json(200, { accounts, hasAnalyticsAccess: false });
    const del = /^\/accounts\/([\w-]+)$/.exec(path);
    if (method === 'DELETE' && del) {
      const before = accounts.length;
      accounts = accounts.filter((a) => a['_id'] !== del[1]);
      return before === accounts.length ? json(404, { error: 'no', code: 'account_not_found' }) : json(200, { message: 'ok' });
    }
    if (path === '/whatsapp/templates' && method === 'GET') return json(200, { success: true, templates });
    if (path === '/whatsapp/templates' && method === 'POST') {
      if (templates.some((t) => t['name'] === body!['name'] && t['language'] === body!['language'])) {
        return json(502, { error: 'Meta rejected the request', code: 'platform_api_error', platformError: { error_user_msg: 'Ya existe contenido en este idioma' } });
      }
      const t = { id: `tpl${++seq}`, name: body!['name'], language: body!['language'], status: 'PENDING', category: body!['category'], components: body!['components'] };
      templates.push(t);
      return json(200, { success: true, template: { id: t.id, name: t.name, status: t.status, category: t.category, language: t.language } });
    }
    if (method === 'POST' && path === '/inbox/conversations') {
      return json(201, { success: true, data: { messageId: `mid${++seq}`, conversationId: `conv-${String(body!['participantId'])}` } });
    }
    if (method === 'POST' && /^\/inbox\/conversations\/[^/]+\/messages$/.test(path)) {
      const key = headers['idempotency-key']!;
      const before = sentByKey.get(key);
      if (before) return json(200, before);
      const mid = `mid${++seq}`;
      const two = Boolean(body!['attachmentUrl'] && body!['message']);
      const out = { success: true, data: { messageId: mid, ...(two ? { messageIds: [mid, `${mid}t`] } : {}) } };
      sentByKey.set(key, out);
      return json(200, out);
    }
    // API v2 (extensión 2026-12): SOLO la plantilla con archivo en el encabezado pasa por aquí; sus errores llegan en `{error:{code}}`, no en `code` plano
    if (method === 'POST' && path === '/v2/messages') {
      const key = `v2:${headers['idempotency-key']!}`;
      const before = sentByKey.get(key);
      if (before) return json(200, before);
      const mid = `mid${++seq}`;
      const out = { success: true, data: { messageId: mid } };
      sentByKey.set(key, out);
      return json(200, out);
    }
    return json(404, { error: 'ruta desconocida' });
  }) as typeof fetch;

  return {
    provider: new ZernioProvider({ fetch: fetchImpl }),
    seen,
    add: (a: Record<string, unknown>) => accounts.push(a),
    fail: (status: number, body: unknown = {}, headers: Record<string, string> = {}) => {
      forced = json(status, body, headers);
    },
    answer: (r: Response) => {
      forced = r;
    },
    authorize: (authUrl: string): Promise<string> => {
      const u = new URL(authUrl);
      const id = `acc${++seq}`;
      accounts.push({ _id: id, profileId: u.searchParams.get('profileId'), platform: u.searchParams.get('p'), platformUserId: 'page-1', username: 'mi.pagina', displayName: 'Mi página', isActive: true, needsReconnection: false });
      return Promise.resolve(id);
    },
  };
}

describe('ADR-82 · contrato del puerto social', () => {
  it('lo cumple el proveedor simulado', async () => {
    await socialProviderContract(() => {
      const fake = new FakeSocialProvider();
      return { provider: fake, authorize: (url) => Promise.resolve(fake.authorize(url).accountId) };
    });
  });

  it('lo cumple el adaptador de Zernio contra un servidor simulado', async () => {
    await socialProviderContract(() => {
      const z = simulatedZernio();
      return { provider: z.provider, authorize: z.authorize };
    });
  });
});

describe('ADR-82 · adaptador de Zernio', () => {
  it('la clave viaja solo en la cabecera; el perfil lleva identificador y nombre opacos con llave de idempotencia', async () => {
    const z = simulatedZernio();
    const externalId = '01890000-0000-7000-8000-000000000009';
    await z.provider.createProfile(KEY, { externalId, name: `ss-${externalId}` });
    const [call] = z.seen;
    expect(call).toMatchObject({ method: 'POST', path: '/api/v1/profiles', body: { name: `ss-${externalId}`, externalId } });
    expect(call!.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(call!.headers['idempotency-key']).toBe(externalId);
    expect(`${call!.path}?${call!.query.toString()}${JSON.stringify(call!.body)}`).not.toContain(KEY);
  });

  it('en Facebook e Instagram pide SOLO mensajería; en WhatsApp no pide recortes y manda el tipo de alta', async () => {
    const z = simulatedZernio();
    const { profileId } = await z.provider.createProfile(KEY, { externalId: 'e1', name: 'ss-e1' });
    await z.provider.connectUrl(KEY, { platform: 'instagram', profileId, redirectUrl: REDIRECT, reconnectAccountId: 'acc9' });
    expect(Object.fromEntries(z.seen.at(-1)!.query)).toEqual({ profileId, redirect_url: REDIRECT, scopes: 'messaging', reconnectAccountId: 'acc9' });
    await z.provider.connectUrl(KEY, { platform: 'whatsapp', profileId, redirectUrl: REDIRECT });
    expect(Object.fromEntries(z.seen.at(-1)!.query)).toEqual({ profileId, redirect_url: REDIRECT, onboarding: 'business_app' });
    await z.provider.connectUrl(KEY, { platform: 'whatsapp', profileId, redirectUrl: REDIRECT, whatsappOnboarding: 'api' });
    expect(z.seen.at(-1)!.query.get('onboarding')).toBe('api');
  });

  it('descarta cuentas de otro perfil, sin identificador válido o con la ruta manipulada; entiende profileId como texto u objeto', async () => {
    const z = simulatedZernio();
    z.add({ _id: 'bien1', profileId: 'p1', platform: 'facebook' });
    z.add({ _id: 'bien2', profileId: { _id: 'p1', name: 'x' }, platform: 'instagram', needsReconnection: true, isActive: false });
    z.add({ _id: 'ajena', profileId: 'p2', platform: 'facebook' });
    z.add({ _id: '../x', profileId: 'p1', platform: 'facebook' });
    const list = await z.provider.listAccounts(KEY, 'p1');
    expect(list.map((a) => a.accountId)).toEqual(['bien1', 'bien2']);
    expect(list[1]).toMatchObject({ needsReconnect: true, active: false, username: null });
    await expect(z.provider.disconnectAccount(KEY, '../profiles/p1')).rejects.toMatchObject({ code: 'rejected' });
  });

  it('una respuesta sin la lista de cuentas NO se lee como «no hay cuentas», y un enlace que no es https se rechaza', async () => {
    const z = simulatedZernio();
    z.answer(new Response('<html>', { status: 200 }));
    await expect(z.provider.listAccounts(KEY, 'p1')).rejects.toMatchObject({ code: 'unavailable' });
    z.fail(200, { authUrl: 'http://inseguro.example/oauth' });
    await expect(z.provider.connectUrl(KEY, { platform: 'facebook', profileId: 'p1', redirectUrl: REDIRECT })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it.each([
    [401, {}, 'unauthorized'],
    [402, { code: 'PAYMENT_REQUIRED' }, 'payment_required'],
    [403, { code: 'platform_account_limit' }, 'payment_required'],
    [403, {}, 'rejected'],
    [404, {}, 'not_found'],
    [422, {}, 'rejected'],
    [500, {}, 'unavailable'],
  ])('un %i se traduce a «%s»… sin el texto del proveedor', async (status, body, code) => {
    const z = simulatedZernio();
    z.fail(status, { error: 'texto con datos del cliente +593999', ...body });
    const e = await z.provider.listAccounts(KEY, 'p1').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SocialError);
    expect(e).toMatchObject({ code });
    expect((e as Error).message).not.toContain('593999');
  });

  it('respeta Retry-After en un 429 y trata un fallo de red como «no disponible»', async () => {
    const z = simulatedZernio();
    z.fail(429, {}, { 'retry-after': '42' });
    await expect(z.provider.listAccounts(KEY, 'p1')).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 42 });
    z.fail(429, { details: { retryAfterSeconds: 7 } });
    await expect(z.provider.listAccounts(KEY, 'p1')).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 7 });
    const down = new ZernioProvider({ fetch: (() => Promise.reject(new Error(`ECONNRESET ${KEY}`))) as typeof fetch });
    const e = await down.listAccounts(KEY, 'p1').catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'unavailable' });
    expect((e as Error).message).not.toContain(KEY);
  });
});

describe('ADR-82 82.4a · plantillas por Zernio', () => {
  const draft = { name: 'con_todo', language: 'es', category: 'marketing' as const, header: { text: 'Hola {{1}}', example: 'Ana' }, body: { text: 'Tu código es {{1}} hoy.', examples: ['A1'] }, footer: 'Barbería', buttons: [{ type: 'quick_reply' as const, text: 'Sí', url: null, phone: null }, { type: 'url' as const, text: 'Ver', url: 'https://ejemplo.test/x', phone: null }, { type: 'phone' as const, text: 'Llamar', url: null, phone: '+593987654321' }] };

  it('crea con la cuenta, la categoría en mayúsculas, los tipos en minúsculas y los ejemplos', async () => {
    const z = simulatedZernio();
    await z.provider.createTemplate(KEY, 'acc1', draft);
    expect(z.seen.at(-1)).toMatchObject({ method: 'POST', path: '/api/v1/whatsapp/templates' });
    expect(z.seen.at(-1)!.body).toEqual({
      accountId: 'acc1',
      name: 'con_todo',
      language: 'es',
      category: 'MARKETING',
      components: [
        { type: 'header', format: 'text', text: 'Hola {{1}}', example: { header_text: ['Ana'] } },
        { type: 'body', text: 'Tu código es {{1}} hoy.', example: { body_text: [['A1']] } },
        { type: 'footer', text: 'Barbería' },
        { type: 'buttons', buttons: [{ type: 'quick_reply', text: 'Sí' }, { type: 'url', text: 'Ver', url: 'https://ejemplo.test/x' }, { type: 'phone_number', text: 'Llamar', phone_number: '+593987654321' }] },
      ],
    });
  });

  it('un rechazo de Meta (4xx reenviado o 502 con explicación) llega con su motivo; un 502 sin ella es una caída; la clave de plataforma mala no se lee como rechazo', async () => {
    const z = simulatedZernio();
    const fail = async (status: number, body: unknown) => {
      z.fail(status, body);
      return z.provider.createTemplate(KEY, 'acc1', draft).catch((e: unknown) => e as SocialError);
    };
    expect(await fail(400, { error: 'x', platformError: { error_user_title: 'Nombre en uso' } })).toMatchObject({ code: 'rejected', detail: 'Nombre en uso' });
    expect(await fail(400, { error: 'components[0].text is required' })).toMatchObject({ code: 'rejected', detail: 'components[0].text is required' });
    expect(await fail(502, { error: 'x', platformError: { error_user_msg: 'Texto\nno permitido' } })).toMatchObject({ code: 'rejected', detail: 'Texto no permitido' });
    expect(await fail(502, { error: 'gateway' })).toMatchObject({ code: 'unavailable' });
    expect(await fail(401, { error: 'bad key', platformError: { message: 'no' } })).toMatchObject({ code: 'unauthorized' });
    expect(await fail(429, {})).toMatchObject({ code: 'rate_limited' });
  });

  it('una lista con forma inesperada no se lee como «no hay plantillas»; las variables con nombre se reconocen', async () => {
    const z = simulatedZernio();
    z.fail(200, { success: true });
    await expect(z.provider.listTemplates(KEY, 'acc1')).rejects.toMatchObject({ code: 'unavailable' });
    z.answer(new Response(JSON.stringify({ templates: [{ id: '1', name: 'con_nombre', language: 'es', status: 'IN_APPEAL', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{cliente}}' }] }] }), { status: 200 }));
    expect(await z.provider.listTemplates(KEY, 'acc1')).toMatchObject([{ parameterFormat: 'named', status: 'pending' }]);
  });

  it('la plantilla viaja en `template.elements` con la llave de idempotencia, sin texto', async () => {
    const z = simulatedZernio();
    const base = { accountId: 'acc1', conversationId: 'conv-1', attachment: null, replyToId: null, humanAgent: false, idempotencyKey: 'k1' };
    const template = { name: 'promo', language: 'es', components: [{ type: 'button' as const, subType: 'url' as const, index: 1, parameters: [{ name: null, text: 'abc' }] }] };
    await z.provider.sendMessage(KEY, { ...base, text: null, template });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', template: { elements: [{ name: 'promo', language: 'es', components: [{ type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'abc' }] }] }] } });
    expect(z.seen.at(-1)!.headers['idempotency-key']).toBe('k1');
    await expect(z.provider.sendMessage(KEY, { ...base, text: 'Hola', template })).rejects.toMatchObject({ code: 'rejected' });
  });
});

describe('ADR-82 82.3 · enviar por Zernio', () => {
  const base = { accountId: 'acc1', conversationId: 'conv-1:abc', text: 'Hola', attachment: null, replyToId: null, humanAgent: false, idempotencyKey: 'llave-1' };

  it('manda la cuenta, el texto y la llave de idempotencia; la etiqueta «agente humano» y la cita solo cuando se piden', async () => {
    const z = simulatedZernio();
    await z.provider.sendMessage(KEY, base);
    expect(z.seen.at(-1)).toMatchObject({ method: 'POST', path: '/api/v1/inbox/conversations/conv-1%3Aabc/messages' });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', message: 'Hola' });
    expect(z.seen.at(-1)!.headers['idempotency-key']).toBe('llave-1');
    await z.provider.sendMessage(KEY, { ...base, humanAgent: true, replyToId: 'wamid.1', idempotencyKey: 'llave-2' });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', message: 'Hola', replyTo: 'wamid.1', messagingType: 'MESSAGE_TAG', messageTag: 'HUMAN_AGENT' });
  });

  it('un archivo va como enlace con su tipo; si salen dos mensajes devuelve ambos identificadores', async () => {
    const z = simulatedZernio();
    const sent = await z.provider.sendMessage(KEY, { ...base, attachment: { url: 'https://r2.ejemplo.test/a?firma=1', type: 'file', name: 'lista.pdf' } });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', message: 'Hola', attachmentUrl: 'https://r2.ejemplo.test/a?firma=1', attachmentType: 'file', attachmentName: 'lista.pdf' });
    await z.provider.sendMessage(KEY, { ...base, text: null, attachment: { url: 'https://r2.ejemplo.test/v?firma=1', type: 'audio', name: null, voiceNote: true }, idempotencyKey: 'llave-voz' });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', attachmentUrl: 'https://r2.ejemplo.test/v?firma=1', attachmentType: 'audio', voiceNote: true });
    expect(sent.messageIds).toHaveLength(2);
    z.fail(200, { success: true, data: { messageId: 'solo', partialFailure: { reason: 'text' } } });
    expect(await z.provider.sendMessage(KEY, { ...base, idempotencyKey: 'llave-3' })).toEqual({ messageIds: ['solo'], textFailed: true });
  });

  it('una conversación o una cuenta con forma rara no llegan a salir', async () => {
    const z = simulatedZernio();
    for (const bad of [{ conversationId: '../profiles' }, { conversationId: 'a/b' }, { accountId: 'a?b' }]) await expect(z.provider.sendMessage(KEY, { ...base, ...bad })).rejects.toMatchObject({ code: 'rejected' });
    expect(z.seen).toEqual([]);
  });

  it.each([
    [409, { code: 'not_thread_owner' }, 'thread_not_owned'],
    [409, {}, 'in_progress'],
    [422, { code: 'attachment_fetch_failed' }, 'attachment_fetch'],
    [400, { code: 'platform_api_error' }, 'rejected'],
    [401, {}, 'unauthorized'],
    [402, {}, 'payment_required'],
    [429, {}, 'rate_limited'],
    [503, {}, 'unavailable'],
  ])('al enviar, un %i se traduce a «%s» sin el texto del proveedor', async (status, body, code) => {
    const z = simulatedZernio();
    z.fail(status, { error: 'texto con datos del cliente +593999', ...body });
    const e = await z.provider.sendMessage(KEY, base).catch((x: unknown) => x);
    expect(e).toMatchObject({ code });
    expect((e as Error).message).not.toContain('593999');
  });

  it('una respuesta correcta sin identificador se trata como pasajera (se reintenta con la misma llave)', async () => {
    const z = simulatedZernio();
    z.fail(200, { success: true, data: {} });
    await expect(z.provider.sendMessage(KEY, base)).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('ADR-85 · abrir una conversación por Zernio', () => {
  const base = { accountId: 'acc1', participantId: '593987000123', idempotencyKey: 'llave-abrir', template: { name: 'aviso', language: 'es', components: [{ type: 'header' as const, subType: null, index: null, parameters: [{ name: null, text: 'Marta' }] }, { type: 'body' as const, subType: null, index: null, parameters: [{ name: null, text: 'viernes' }, { name: null, text: '10:00' }] }, { type: 'button' as const, subType: 'url' as const, index: 0, parameters: [{ name: null, text: 'abc' }] }] } };

  it('manda la cuenta, el teléfono, la plantilla y sus variables en una sola lista y en orden; sin variables no manda la lista', async () => {
    const z = simulatedZernio();
    expect(await z.provider.startConversation(KEY, base)).toMatchObject({ conversationId: 'conv-593987000123' });
    expect(z.seen.at(-1)).toMatchObject({ method: 'POST', path: '/api/v1/inbox/conversations' });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', participantId: '593987000123', templateName: 'aviso', templateLanguage: 'es', templateParams: ['Marta', 'viernes', '10:00', 'abc'] });
    await z.provider.startConversation(KEY, { ...base, template: { name: 'aviso', language: 'es', components: [] } });
    expect(z.seen.at(-1)!.body).toEqual({ accountId: 'acc1', participantId: '593987000123', templateName: 'aviso', templateLanguage: 'es' });
  });

  it('una respuesta sin conversación es un resultado dudoso; sin identificador del mensaje se acepta; los rechazos no repiten el texto del proveedor', async () => {
    const z = simulatedZernio();
    z.fail(201, { success: true, data: { messageId: 'm1' } });
    await expect(z.provider.startConversation(KEY, base)).rejects.toMatchObject({ code: 'unavailable' });
    z.fail(201, { success: true, data: { conversationId: 'c1' } });
    expect(await z.provider.startConversation(KEY, base)).toEqual({ conversationId: 'c1', messageId: null });
    z.fail(400, { error: 'falta un dato de +593999', code: 'INVALID_TEMPLATE_PARAMS' });
    const e = await z.provider.startConversation(KEY, base).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'rejected' });
    expect((e as Error).message).not.toContain('593999');
  });
});

// Extensión 2026-12 (ADR-82, 82.4a): una plantilla con archivo en el encabezado usa la API v2 de Zernio (`POST /v2/messages`), que la v1 no tiene (docs/ZERNIO_PLANTILLAS_MEDIA_FASE_A_INFORME.md).
// Forma reconstruida de la documentación pública de Zernio: SIN VALIDAR contra la cuenta real.
describe('ADR-82 · extensión v2 · plantilla con archivo en el encabezado', () => {
  const base = { accountId: 'acc1', conversationId: 'conv-1', text: null, attachment: null, replyToId: null, humanAgent: false, idempotencyKey: 'llave-v2' };
  const template = { name: 'catalogo_imagen', language: 'es', components: [] as const };

  it('usa la API v2 con el archivo como componente de encabezado (link), no la v1', async () => {
    const z = simulatedZernio();
    const sent = await z.provider.sendMessage(KEY, { ...base, template: { ...template, headerMedia: { kind: 'image' as const, url: 'https://r2.ejemplo.test/foto.jpg?firma=1', filename: null } } });
    expect(z.seen).toHaveLength(1);
    expect(z.seen.at(-1)).toMatchObject({ method: 'POST', path: '/v2/messages' });
    expect(z.seen.at(-1)!.body).toEqual({
      accountId: 'acc1',
      conversationId: 'conv-1',
      template: { name: 'catalogo_imagen', language: 'es', components: [{ type: 'header', parameters: [{ type: 'image', image: { link: 'https://r2.ejemplo.test/foto.jpg?firma=1' } }] }] },
    });
    expect(z.seen.at(-1)!.headers['idempotency-key']).toBe('llave-v2');
    expect(sent.messageIds).toHaveLength(1);
    expect(sent.textFailed).toBe(false);
  });

  it('un documento lleva su nombre de archivo; un video no', async () => {
    const z = simulatedZernio();
    await z.provider.sendMessage(KEY, { ...base, template: { ...template, headerMedia: { kind: 'document' as const, url: 'https://r2.ejemplo.test/doc.pdf?firma=1', filename: 'catalogo.pdf' } } });
    const body1 = z.seen.at(-1)!.body as { template: { components: unknown[] } };
    expect(body1.template.components[0]).toEqual({ type: 'header', parameters: [{ type: 'document', document: { link: 'https://r2.ejemplo.test/doc.pdf?firma=1', filename: 'catalogo.pdf' } }] });
    await z.provider.sendMessage(KEY, { ...base, idempotencyKey: 'llave-video', template: { ...template, headerMedia: { kind: 'video' as const, url: 'https://r2.ejemplo.test/v.mp4?firma=1', filename: 'no-se-manda.mp4' } } });
    const body2 = z.seen.at(-1)!.body as { template: { components: unknown[] } };
    expect(body2.template.components[0]).toEqual({ type: 'header', parameters: [{ type: 'video', video: { link: 'https://r2.ejemplo.test/v.mp4?firma=1' } }] });
  });

  it('repetir la misma llave no vuelve a construir otro envío distinto: devuelve la misma respuesta', async () => {
    const z = simulatedZernio();
    const input = { ...base, template: { ...template, headerMedia: { kind: 'image' as const, url: 'https://r2.ejemplo.test/foto.jpg?firma=1', filename: null } } };
    const first = await z.provider.sendMessage(KEY, input);
    const second = await z.provider.sendMessage(KEY, input);
    expect(second).toEqual(first);
  });

  it('un error con la forma `{error:{code}}` de la API v2 se traduce igual que la v1, sin su texto', async () => {
    const z = simulatedZernio();
    z.answer(new Response(JSON.stringify({ error: { code: 'unauthorized', type: 'auth_error', message: 'texto con datos +593999', retryable: false } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    const e = await z.provider.sendMessage(KEY, { ...base, template: { ...template, headerMedia: { kind: 'image' as const, url: 'https://x.test/a.jpg', filename: null } } }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'unauthorized' });
    expect((e as Error).message).not.toContain('593999');
  });

  it('un 429 de la v2 respeta Retry-After; un 5xx es «no disponible»', async () => {
    const z = simulatedZernio();
    z.answer(new Response(JSON.stringify({ error: { code: 'rate_limited' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '12' } }));
    const e1 = await z.provider.sendMessage(KEY, { ...base, template: { ...template, headerMedia: { kind: 'image' as const, url: 'https://x.test/a.jpg', filename: null } } }).catch((x: unknown) => x);
    expect(e1).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 12 });
    z.answer(new Response(JSON.stringify({ error: { code: 'internal' } }), { status: 502, headers: { 'content-type': 'application/json' } }));
    const e2 = await z.provider.sendMessage(KEY, { ...base, idempotencyKey: 'llave-5xx', template: { ...template, headerMedia: { kind: 'image' as const, url: 'https://x.test/a.jpg', filename: null } } }).catch((x: unknown) => x);
    expect(e2).toMatchObject({ code: 'unavailable' });
  });

  it('una plantilla SIN archivo en el encabezado sigue yendo por la v1 (regresión)', async () => {
    const z = simulatedZernio();
    await z.provider.sendMessage(KEY, { ...base, template });
    expect(z.seen.at(-1)!.path).toBe('/api/v1/inbox/conversations/conv-1/messages');
  });
});
