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
