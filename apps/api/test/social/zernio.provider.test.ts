// ADR-82 82.1 — Contrato del puerto social y adaptador de Zernio contra un servidor simulado (SIN VALIDAR contra Zernio real).
import { describe, expect, it } from 'vitest';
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

