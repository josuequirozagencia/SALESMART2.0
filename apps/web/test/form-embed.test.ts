// M9.2 — El formulario embebible (ADR-09/54) ejecutado con el MISMO texto que sirve la API, en un documento simulado (jsdom): dibujo, validación, envío, errores, evento para el Pixel,
// redirección y aislamiento del estilo de la página. El comportamiento en un navegador real (CSP de otras páginas, Turnstile real) se prueba en el E2E y con páginas reales.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCountryCode } from '../../../packages/shared/src/countries';
import { FORM_EMBED_SCRIPT } from '../../../packages/shared/src/form-embed';
import { PHONE_COUNTRIES } from '../../../packages/shared/src/phone-countries';

const BASE = 'https://app.salesmart.test';
const TOKEN = '8a1d2e3f-0000-4000-8000-000000000001';
const DEF = {
  id: TOKEN,
  phone_prefix: '+593',
  name: 'Landing de cursos',
  fields: [
    { key: 'nombre', kind: 'text', label: 'Nombre', required: true, options: null, placeholder: 'Tu nombre' },
    { key: 'whatsapp', kind: 'phone', label: 'WhatsApp', required: true, options: null, placeholder: null },
    { key: 'correo', kind: 'email', label: 'Correo', required: false, options: null, placeholder: null },
    { key: 'interes', kind: 'select', label: 'Interés', required: true, options: ['Uñas', 'Pestañas'], placeholder: null },
    { key: 'mensaje', kind: 'long_text', label: 'Mensaje', required: false, options: null, placeholder: null },
  ],
  consent_text: 'Acepto que me contacten por WhatsApp.',
  thanks_message: '¡Gracias, te escribimos!',
  redirect_url: null,
  captcha: { provider: 'fake', site_key: 'fake' },
};

interface Sent { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | null }
let sent: Sent[] = [];
let respond: (s: Sent) => { status: number; body: unknown } = () => ({ status: 200, body: { ok: true, event_id: 'ev-1', message: '¡Gracias, te escribimos!', redirect_url: null } });
let definition: { status: number; body: unknown } = { status: 200, body: DEF };

function stubFetch(): void {
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const s: Sent = { url, method: init?.method ?? 'GET', headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string> | undefined) ?? {}).map(([k, v]) => [k.toLowerCase(), v])), body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null };
    sent.push(s);
    const r = s.method === 'GET' ? definition : respond(s);
    return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
  });
}

/** Pone la etiqueta `<script>` del cliente en la página, ejecuta el texto del embed como lo haría el navegador y espera a que dibuje. */
async function embed(attrs: Record<string, string> = {}, markup = ''): Promise<{ host: HTMLElement; shadow: ShadowRoot }> {
  document.body.innerHTML = markup;
  const s = document.createElement('script');
  s.src = `${BASE}/v1/embed/v1.js`;
  s.setAttribute('data-form', TOKEN);
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  document.body.appendChild(s);
  new Function(FORM_EMBED_SCRIPT)();
  const host = document.querySelector<HTMLElement>('[data-salesmart-form]')!;
  await vi.waitFor(() => expect(host.shadowRoot!.querySelector('form') ?? host.shadowRoot!.querySelector('.bad')).not.toBeNull());
  return { host, shadow: host.shadowRoot! };
}

const q = <T extends Element>(r: ParentNode, sel: string): T => {
  const e = r.querySelector<T>(sel);
  if (!e) throw new Error(`no hay ${sel}`);
  return e;
};
const type = (r: ParentNode, name: string, value: string): void => {
  const e = q<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(r, `[name=${name}]`);
  e.value = value;
  e.dispatchEvent(new Event('input', { bubbles: true }));
};
const check = (r: ParentNode): void => {
  const c = q<HTMLInputElement>(r, '[name=consent]');
  c.checked = true;
};
const submit = (r: ParentNode): void => {
  q<HTMLFormElement>(r, 'form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
};
function fillGood(r: ParentNode): void {
  type(r, 'nombre', 'Lucía Paredes');
  type(r, 'whatsapp', '0984217730');
  type(r, 'interes', 'Uñas');
  check(r);
}

beforeEach(() => {
  sent = [];
  definition = { status: 200, body: DEF };
  respond = () => ({ status: 200, body: { ok: true, event_id: 'ev-1', message: '¡Gracias, te escribimos!', redirect_url: null } });
  stubFetch();
  document.cookie = '_fbp=; max-age=0';
  document.cookie = '_fbc=; max-age=0';
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('el formulario embebible', () => {
  it('pide la definición pública al origen del propio script y dibuja los campos dentro de un Shadow DOM', async () => {
    const { host, shadow } = await embed();
    expect(sent[0]).toMatchObject({ method: 'GET', url: `${BASE}/v1/public/forms/${TOKEN}` });
    expect(shadow.querySelectorAll('.f')).toHaveLength(5);
    expect(q<HTMLInputElement>(shadow, '[name=whatsapp]').type).toBe('tel');
    expect(q<HTMLInputElement>(shadow, '[name=correo]').type).toBe('email');
    expect(q<HTMLSelectElement>(shadow, '[name=interes]').options).toHaveLength(3);
    expect(q<HTMLTextAreaElement>(shadow, '[name=mensaje]')).toBeTruthy();
    expect(q(shadow, '.consent').textContent).toBe('Acepto que me contacten por WhatsApp.');
    // la página no ve el formulario por su DOM normal: el estilo de la página no lo toca
    expect(host.querySelector('form')).toBeNull();
  });

  it('con data-target lo dibuja en ese contenedor; sin él, justo después de la etiqueta; no se duplica si el script se carga dos veces', async () => {
    const { host } = await embed({ 'data-target': '#aqui' }, '<div id="aqui"></div>');
    expect(host.id).toBe('aqui');
    new Function(FORM_EMBED_SCRIPT)();
    expect(document.querySelectorAll('[data-salesmart-form]')).toHaveLength(1);
    const again = await embed();
    expect(again.host.previousElementSibling?.tagName).toBe('SCRIPT');
  });

  it('textos del servidor como texto, nunca como HTML (una etiqueta con <img onerror> no se interpreta)', async () => {
    definition = { status: 200, body: { ...DEF, name: '<b>x</b>', consent_text: '<img src=x onerror=alert(1)>', fields: [{ key: 'nombre', kind: 'text', label: '<script>alert(1)</script>', required: true, options: null, placeholder: null }, DEF.fields[1]] } };
    const { shadow } = await embed();
    expect(shadow.querySelector('img')).toBeNull();
    expect(shadow.querySelector('script')).toBeNull();
    expect(q(shadow, 'label.f span').textContent).toContain('<script>alert(1)</script>');
  });

  it('valida lo mínimo antes de enviar: obligatorios y consentimiento; no manda nada hasta que esté completo', async () => {
    const { shadow } = await embed();
    submit(shadow);
    expect(sent).toHaveLength(1); // solo la lectura de la definición
    const errs = [...shadow.querySelectorAll<HTMLElement>('.err')].filter((e) => !e.hidden).map((e) => e.textContent);
    expect(errs).toEqual(['Nombre es obligatorio', 'WhatsApp es obligatorio', 'Interés es obligatorio', 'Debes aceptar el consentimiento para enviar el formulario']);
    expect(q(shadow, '[name=nombre]').getAttribute('aria-invalid')).toBe('true');
  });

  it('envía los valores con la llave de idempotencia, el event_id, la página de origen y el captcha; avisa a la página con el evento para el Pixel y muestra el agradecimiento', async () => {
    const { shadow } = await embed();
    const events: Array<{ event_id: string; form: string }> = [];
    window.addEventListener('salesmart:lead', (e) => events.push((e as CustomEvent).detail));
    fillGood(shadow);
    type(shadow, 'correo', ' lucia@example.com ');
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const post = sent[1]!;
    expect(post).toMatchObject({ method: 'POST', url: `${BASE}/v1/public/forms/${TOKEN}/submit` });
    expect(post.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(post.headers['content-type']).toBe('application/json');
    expect(post.body).toMatchObject({ values: { nombre: 'Lucía Paredes', whatsapp: '+593984217730', correo: 'lucia@example.com', interes: 'Uñas' }, consent: true, captcha_token: 'fake-pass', hp: '' });
    expect(post.body!['event_id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(post.body!['source_url']).toBe(location.href);
    expect(post.body!['values']).not.toHaveProperty('mensaje'); // lo vacío no se manda
    await vi.waitFor(() => expect(shadow.querySelector('.ok')?.textContent).toBe('¡Gracias, te escribimos!'));
    expect(shadow.querySelector('form')).toBeNull();
    expect(events).toEqual([{ event_id: 'ev-1', form: TOKEN }]);
  });

  it('si el formulario no marca «Lead», avisa del envío pero no del Lead del Pixel', async () => {
    respond = () => ({ status: 200, body: { ok: true, event_id: 'ev-9', lead: false, message: 'ok', redirect_url: null } });
    const { shadow } = await embed();
    const names: string[] = [];
    const note = (e: Event): void => { names.push(e.type); };
    for (const x of ['salesmart:lead', 'salesmart:submit']) window.addEventListener(x, note);
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(shadow.querySelector('.ok')).not.toBeNull());
    for (const x of ['salesmart:lead', 'salesmart:submit']) window.removeEventListener(x, note);
    expect(names).toEqual(['salesmart:submit']);
  });

  it('un fbclid de más de 200 caracteres viaja completo y la dirección de la página se recorta a 500', async () => {
    const clid = 'A'.repeat(300);
    history.replaceState({}, '', `/oferta?fbclid=${clid}&utm_campaign=${'x'.repeat(400)}`);
    const { shadow } = await embed();
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const body = sent[1]!.body!;
    expect((body['utm'] as Record<string, string>)['fbclid']).toBe(clid);
    expect(String(body['fbc']).endsWith(`.${clid}`)).toBe(true);
    expect(String(body['source_url'])).toHaveLength(500);
    history.replaceState({}, '', '/');
  });

  it('manda los parámetros de campaña de la dirección y las cookies de Meta (fbc a partir de fbclid si no hay cookie)', async () => {
    history.replaceState({}, '', '/oferta?utm_source=facebook&utm_campaign=octubre&fbclid=ABC123&otro=x');
    document.cookie = '_fbp=fb.1.1700000000.999';
    const { shadow } = await embed();
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const body = sent[1]!.body!;
    expect(body['utm']).toEqual({ utm_source: 'facebook', utm_campaign: 'octubre', fbclid: 'ABC123' });
    expect(String(body['fbc'])).toMatch(/^fb\.1\.\d+\.ABC123$/);
    expect(body['fbp']).toBe('fb.1.1700000000.999');
    history.replaceState({}, '', '/');
  });

  it('un reintento tras un fallo de red usa la MISMA llave y el MISMO event_id; tras un envío válido (nueva persona) cambian', async () => {
    const { shadow } = await embed();
    fillGood(shadow);
    let n = 0;
    respond = () => (++n === 1 ? { status: 500, body: { error: { code: 'INTERNAL_ERROR' } } } : { status: 200, body: { ok: true, event_id: 'ev-1', message: 'ok', redirect_url: null } });
    submit(shadow);
    await vi.waitFor(() => expect(shadow.querySelector('.bad:not([hidden])')?.textContent).toMatch(/No pudimos enviar el formulario/));
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]!.headers['idempotency-key']).toBe(sent[1]!.headers['idempotency-key']);
    expect(sent[2]!.body!['event_id']).toBe(sent[1]!.body!['event_id']);
  });

  it('un dato rechazado por el servidor se muestra junto a su campo y el siguiente intento usa otra llave', async () => {
    const { shadow } = await embed();
    fillGood(shadow);
    respond = () => ({ status: 400, body: { error: { code: 'VALIDATION_ERROR', details: [{ path: 'values.whatsapp', code: 'invalid_phone', message: 'WhatsApp: escribe un teléfono válido' }] } } });
    submit(shadow);
    await vi.waitFor(() => expect(q(shadow, '[name=whatsapp]').getAttribute('aria-invalid')).toBe('true'));
    expect([...shadow.querySelectorAll('.err')].find((e) => e.textContent === 'WhatsApp: escribe un teléfono válido')).toBeTruthy();
    respond = () => ({ status: 200, body: { ok: true, event_id: 'ev-2', message: 'ok', redirect_url: null } });
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]!.headers['idempotency-key']).not.toBe(sent[1]!.headers['idempotency-key']);
  });

  it.each([
    [403, undefined, /no está autorizado para este sitio/],
    [404, undefined, /no está disponible por ahora/],
    [429, undefined, /Demasiados intentos/],
    [400, 'CAPTCHA_FAILED', /No pudimos comprobar que eres una persona/],
  ])('el error %s del servidor se explica con un mensaje claro', async (status, code, text) => {
    const { shadow } = await embed();
    fillGood(shadow);
    respond = () => ({ status, body: code ? { error: { code } } : { error: { code: 'X' } } });
    submit(shadow);
    await vi.waitFor(() => expect(shadow.querySelector('.bad:not([hidden])')?.textContent).toMatch(text));
    expect(q<HTMLButtonElement>(shadow, 'button').disabled).toBe(false);
  });

  it('el campo trampa viaja vacío para las personas', async () => {
    const { shadow } = await embed();
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body!['hp']).toBe('');
    expect(q(shadow, '.hp').getAttribute('aria-hidden')).toBe('true');
  });

  it('si el formulario no está disponible o no está autorizado para este sitio lo dice en vez de dibujarlo', async () => {
    definition = { status: 404, body: { error: { code: 'NOT_FOUND' } } };
    const a = await embed();
    expect(a.shadow.querySelector('.bad')?.textContent).toMatch(/no está disponible por ahora/);
    expect(a.shadow.querySelector('form')).toBeNull();
    definition = { status: 403, body: { error: { code: 'ORIGIN_NOT_ALLOWED' } } };
    const b = await embed();
    expect(b.shadow.querySelector('.bad')?.textContent).toMatch(/no está autorizado para este sitio/);
  });

  it('sin la etiqueta data-form no hace nada', () => {
    document.body.innerHTML = '';
    const s = document.createElement('script');
    s.src = `${BASE}/v1/embed/v1.js`;
    document.body.appendChild(s);
    new Function(FORM_EMBED_SCRIPT)();
    expect(document.querySelector('[data-salesmart-form]')).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('el texto del embed no usa eval, innerHTML ni document.write', () => {
    expect(FORM_EMBED_SCRIPT).not.toMatch(/\beval\s*\(|new Function|innerHTML|outerHTML|document\.write|insertAdjacentHTML/);
  });
});

describe('ADR-98: opciones a la vista, casilla, fecha y diseño del botón', () => {
  const NEW = {
    ...DEF,
    fields: [
      DEF.fields[0]!, DEF.fields[1]!,
      { key: 'horario', kind: 'radio', label: '¿Qué horario prefieres?', required: true, options: ['Mañana', 'Tarde'], placeholder: null },
      { key: 'novedades', kind: 'checkbox', label: 'Quiero novedades', required: true, options: null, placeholder: null },
      { key: 'fecha', kind: 'date', label: 'Fecha', required: false, options: null, placeholder: null },
    ],
  };
  const answers = (r: ParentNode): void => {
    type(r, 'nombre', 'Lucía Paredes');
    type(r, 'whatsapp', '0984217730');
    check(r);
  };

  it('dibuja cada tipo, exige los obligatorios y manda la opción elegida, `true` en la casilla y la fecha', async () => {
    definition = { status: 200, body: NEW };
    const { shadow } = await embed();
    expect(q(shadow, 'fieldset legend').textContent).toBe('¿Qué horario prefieres? *');
    expect([...shadow.querySelectorAll<HTMLInputElement>('[name=horario]')].map((r) => [r.type, r.value])).toEqual([['radio', 'Mañana'], ['radio', 'Tarde']]);
    expect(q<HTMLInputElement>(shadow, '[name=fecha]').type).toBe('date');
    answers(shadow);
    submit(shadow);
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(0);
    const shown = [...shadow.querySelectorAll<HTMLElement>('.err')].filter((e) => !e.hidden).map((e) => e.textContent);
    expect(shown).toEqual(['¿Qué horario prefieres? es obligatorio', 'Marca esta casilla para continuar']);
    q<HTMLInputElement>(shadow, '[name=horario][value=Tarde]').checked = true;
    q<HTMLInputElement>(shadow, '[name=novedades]').checked = true;
    type(shadow, 'fecha', '2026-12-31');
    submit(shadow);
    await vi.waitFor(() => expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1));
    expect(sent.find((s) => s.method === 'POST')!.body!['values']).toEqual({ nombre: 'Lucía Paredes', whatsapp: '+593984217730', horario: 'Tarde', novedades: true, fecha: '2026-12-31' });
  });

  it('el botón usa el color, la forma y el texto del formulario, con un texto que se lee; un color inválido se ignora', async () => {
    const button = async (design: unknown): Promise<HTMLButtonElement> => {
      definition = { status: 200, body: { ...DEF, design } };
      return q<HTMLButtonElement>((await embed()).shadow, 'button[type=submit]');
    };
    const dark = await button({ button_color: '#0b7a6b', button_shape: 'pill', button_text: 'Quiero mi cupo' });
    expect(dark.textContent).toBe('Quiero mi cupo');
    expect(dark.style.backgroundColor).toMatch(/rgb\(11, 122, 107\)|#0b7a6b/);
    expect(dark.style.borderRadius).toBe('999px');
    const light = await button({ button_color: '#ffe066', button_shape: 'square', button_text: 'Enviar' });
    expect(light.style.borderRadius).toMatch(/^0(px)?$/);
    expect(light.style.color).not.toBe(dark.style.color);
    const bad = await button({ button_color: 'red;position:fixed', button_shape: 'x', button_text: 'Enviar' });
    expect(bad.getAttribute('style') ?? '').not.toMatch(/position|red/);
    definition = { status: 200, body: DEF };
    expect(q((await embed()).shadow, 'button[type=submit]').textContent).toBe('Enviar'); // un formulario sin diseño queda como siempre
  });

  it('la vista previa no pide ni envía nada: dibuja lo que manda el editor, solo de su propio origen, y al enviar enseña el agradecimiento', () => {
    document.body.innerHTML = '';
    const s = document.createElement('script');
    s.src = `${BASE}/v1/embed/v1.js`;
    s.setAttribute('data-preview', '1');
    document.body.appendChild(s);
    Object.defineProperty(document, 'currentScript', { configurable: true, value: s });
    new Function(FORM_EMBED_SCRIPT)();
    Reflect.deleteProperty(document, 'currentScript');
    const shadow = document.querySelector<HTMLElement>('[data-salesmart-form]')!.shadowRoot!;
    const say = (origin: string, form: unknown) => window.dispatchEvent(new MessageEvent('message', { data: { type: 'salesmart:preview', form }, origin, source: window }));
    say('https://otro.test', DEF);
    expect(shadow.querySelector('form')).toBeNull();
    say(BASE, { ...DEF, captcha: null });
    say(BASE, { ...DEF, captcha: null, fields: DEF.fields.slice(0, 2) });
    expect(shadow.querySelectorAll('form')).toHaveLength(1); // reemplaza, no acumula
    expect(shadow.querySelector('[name=correo]')).toBeNull();
    answers(shadow);
    submit(shadow);
    expect(q(shadow, '.ok').textContent).toContain('¡Gracias, te escribimos!');
    expect(sent).toHaveLength(0);
  });
});

describe('la verificación contra robots que no carga se avisa', () => {
  const turnstileDef = (site_key: string | null) => ({ status: 200, body: { ...DEF, captcha: { provider: 'turnstile', site_key } } });
  const warning = (shadow: ShadowRoot): HTMLElement | undefined => Array.from(shadow.querySelectorAll<HTMLElement>('.bad')).find((e) => !e.hidden && e.textContent!.includes('No se pudo cargar la verificación'));

  beforeEach(() => {
    sent = [];
    stubFetch();
    document.getElementById('salesmart-turnstile')?.remove();
    delete (window as { turnstile?: unknown }).turnstile;
  });
  afterEach(() => {
    definition = { status: 200, body: DEF };
    delete (window as { turnstile?: unknown }).turnstile;
    document.getElementById('salesmart-turnstile')?.remove();
    vi.unstubAllGlobals();
  });

  it('sin clave de sitio lo dice al abrir y no envía nada', async () => {
    definition = turnstileDef(null);
    const { shadow } = await embed();
    expect(warning(shadow)).toBeDefined();
    fillGood(shadow);
    submit(shadow);
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(0);
  });

  it('si el código de la verificación falla al descargarse, lo dice', async () => {
    definition = turnstileDef('0x4AAAAAAAsitekey1234567');
    const { shadow } = await embed();
    expect(warning(shadow)).toBeUndefined();
    q<HTMLScriptElement>(document, '#salesmart-turnstile').dispatchEvent(new Event('error'));
    expect(warning(shadow)).toBeDefined();
  });

  it('cuando carga y la persona pasa la verificación no hay aviso y se envía', async () => {
    definition = turnstileDef('0x4AAAAAAAsitekey1234567');
    let pass: (t: string) => void = () => undefined;
    const { shadow } = await embed();
    (window as { turnstile?: unknown }).turnstile = { render: (_: Element, o: { callback: (t: string) => void }) => { pass = o.callback; return 'w1'; }, reset: () => undefined };
    q<HTMLScriptElement>(document, '#salesmart-turnstile').dispatchEvent(new Event('load'));
    pass('tok-1');
    expect(warning(shadow)).toBeUndefined();
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1));
  });
});

describe('primer y último clic, y los avisos para el Pixel (ADR-107)', () => {
  const KEY = 'ss_visits_v1';
  const DAY = 86_400_000;
  const stored = () => JSON.parse(localStorage.getItem(KEY) ?? '[]') as Array<{ at: number; utm: Record<string, string>; url: string }>;
  const open = async (path: string) => { history.replaceState({}, '', path); return embed(); };
  afterEach(() => { localStorage.clear(); history.replaceState({}, '', '/'); });

  it('recuerda cada llegada con datos de campaña sin repetir una recarga, y las manda con el envío', async () => {
    localStorage.setItem(KEY, JSON.stringify([{ at: Date.now() - 5 * DAY, utm: { utm_campaign: 'frio', fbclid: 'A' }, url: 'https://x.test/' }]));
    await open('/oferta?utm_campaign=remarketing&fbclid=B&otro=1');
    await open('/oferta?utm_campaign=remarketing&fbclid=B&otro=1');
    const { shadow } = await open('/oferta'); // vuelve directo: no es un clic nuevo
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1));
    const body = sent.find((s) => s.method === 'POST')!.body as { visits: ReturnType<typeof stored>; utm?: unknown };
    expect(body.visits.map((v) => v.utm['utm_campaign'])).toEqual(['frio', 'remarketing']);
    expect(body.visits[1]!.url).toContain('/oferta?utm_campaign=remarketing');
    expect(body.utm).toBeUndefined();
  });

  it('el mismo clic de Meta semanas después no cuenta otra vez; los mismos parámetros sin clic, sí', async () => {
    localStorage.setItem(KEY, JSON.stringify([{ at: Date.now() - 9 * DAY, utm: { fbclid: 'A' }, url: 'https://x.test/' }]));
    await open('/?fbclid=A');
    expect(stored()).toHaveLength(1);
    localStorage.setItem(KEY, JSON.stringify([{ at: Date.now() - 9 * DAY, utm: { utm_campaign: 'bio' }, url: 'https://x.test/' }]));
    await open('/?utm_campaign=bio');
    expect(stored()).toHaveLength(2);
  });

  it('guarda la primera y las cuatro últimas; descarta lo viejo y lo dañado; sin campaña no guarda nada', async () => {
    const old = Array.from({ length: 5 }, (_, i) => ({ at: Date.now() - (20 - i) * DAY, utm: { utm_campaign: `c${i}` }, url: 'https://x.test/' }));
    localStorage.setItem(KEY, JSON.stringify([{ at: Date.now() - 400 * DAY, utm: { utm_campaign: 'vieja' } }, null, 7, ...old]));
    await open('/?utm_campaign=nueva');
    expect(stored().map((v) => v.utm['utm_campaign'])).toEqual(['c0', 'c2', 'c3', 'c4', 'nueva']);
    localStorage.setItem(KEY, '{no es json');
    await open('/');
    expect(stored()).toEqual([]);
  });

  it('si el formulario marca «Registro completado» avisa con el identificador que mandó el servidor; si no, no', async () => {
    const seen: unknown[] = [];
    const note = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener('salesmart:registration', note);
    respond = () => ({ status: 200, body: { ok: true, event_id: 'ev-1', lead: false, registration_event_id: 'reg:ev-1', message: 'ok', redirect_url: null } });
    let e = await open('/');
    fillGood(e.shadow);
    submit(e.shadow);
    await vi.waitFor(() => expect(seen).toEqual([{ event_id: 'reg:ev-1', form: TOKEN }]));
    respond = () => ({ status: 200, body: { ok: true, event_id: 'ev-2', lead: false, registration_event_id: null, message: 'ok', redirect_url: null } });
    e = await open('/');
    fillGood(e.shadow);
    submit(e.shadow);
    await vi.waitFor(() => expect(sent.filter((s) => s.method === 'POST')).toHaveLength(2));
    expect(seen).toHaveLength(1);
    window.removeEventListener('salesmart:registration', note);
  });
});

describe('el país del teléfono (ADR-109)', () => {
  const zone = process.env['TZ'];
  afterEach(() => {
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
  });
  const button = (r: ParentNode) => q<HTMLButtonElement>(r, 'button.cc');
  const list = (r: ParentNode) => [...r.querySelectorAll('.pop li')].map((x) => x.textContent);
  const search = (r: ParentNode, text: string): HTMLInputElement => {
    const find = q<HTMLInputElement>(r, '.pop input');
    find.value = text;
    find.dispatchEvent(new Event('input', { bubbles: true }));
    return find;
  };
  const phoneSent = async (r: ParentNode): Promise<unknown> => {
    const before = sent.length;
    submit(r);
    await vi.waitFor(() => expect(sent).toHaveLength(before + 1));
    return (sent[before]!.body!['values'] as Record<string, unknown>)['whatsapp'];
  };

  it('la lista usa países reales, sin repetir, con su código y zonas que no se pisan', () => {
    const rows = PHONE_COUNTRIES.split(' ');
    const isos = rows.map((r) => r.slice(0, 2));
    expect(new Set(isos).size).toBe(isos.length);
    for (const r of rows) expect(r).toMatch(/^[A-Z]{2}[1-9]\d{0,2}(:[\w/+,-]+)?$/);
    expect(isos.filter((c) => !isCountryCode(c))).toEqual(['XK']); // Kosovo no tiene código ISO oficial, pero sí teléfono (+383)
    const zones = rows.flatMap((r) => r.split(':')[1]?.split(',') ?? []);
    expect(new Set(zones).size).toBe(zones.length);
  });

  it.each([
    ['America/Guayaquil', 'Ecuador +593'],
    ['America/Bogota', 'Colombia +57'],
    ['America/Mexico_City', 'México +52'],
    ['America/Argentina/Buenos_Aires', 'Argentina +54'],
    ['America/Santo_Domingo', 'República Dominicana +1'],
    ['America/New_York', 'Estados Unidos +1'],
    ['Europe/Madrid', 'España +34'],
  ])('empieza en el país del visitante: %s → %s', async (tz, text) => {
    process.env['TZ'] = tz;
    const { shadow } = await embed();
    expect(button(shadow).getAttribute('aria-label')).toBe(`País del teléfono: ${text}`);
  });

  it('si la zona no dice el país, usa el código de respaldo del formulario', async () => {
    process.env['TZ'] = 'UTC';
    definition = { status: 200, body: { ...DEF, phone_prefix: '+57' } };
    const { shadow } = await embed();
    expect(button(shadow).textContent).toContain('+57');
  });

  it('se cambia a mano: se abre, se busca sin tildes o por código, se elige y el número sale con ese código', async () => {
    process.env['TZ'] = 'America/Guayaquil';
    const { shadow } = await embed();
    fillGood(shadow);
    button(shadow).click();
    expect(button(shadow).getAttribute('aria-expanded')).toBe('true');
    expect(list(shadow).length).toBeGreaterThan(240);
    expect(q(shadow, '.pop li[aria-selected=true]').textContent).toContain('Ecuador');
    search(shadow, 'peru');
    expect(list(shadow)).toEqual(['🇵🇪Perú+51']);
    search(shadow, '+57');
    expect(list(shadow)).toEqual(['🇨🇴Colombia+57']);
    search(shadow, 'zzz');
    expect(q<HTMLElement>(shadow, '.pop .note').hidden).toBe(false);
    search(shadow, 'peru');
    q<HTMLElement>(shadow, '.pop li').click();
    expect(shadow.querySelector('.pop')).toBeNull();
    expect(button(shadow).textContent).toContain('+51');
    type(shadow, 'whatsapp', '987 654 321');
    expect(await phoneSent(shadow)).toBe('+51987654321');
  });

  it('con el teclado: flechas y Enter eligen sin enviar el formulario, Escape cierra y devuelve el foco', async () => {
    const { shadow } = await embed();
    button(shadow).click();
    const find = search(shadow, 'guinea');
    const press = (key: string) => find.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const second = q(shadow, '.pop li:nth-child(2) span:nth-child(2)').textContent!;
    press('ArrowDown');
    press('Enter');
    expect(button(shadow).getAttribute('aria-label')).toContain(second);
    expect(sent).toHaveLength(1);
    button(shadow).click();
    q(shadow, '.pop').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(shadow.querySelector('.pop')).toBeNull();
    expect(shadow.activeElement).toBe(button(shadow));
  });

  it.each([
    ['America/Guayaquil', '098 421 7730', '+593984217730', 'el 0 de marcación nacional'],
    ['America/Guayaquil', '593 98 421 7730', '+593984217730', 'el código repetido sin «+»'],
    ['America/Guayaquil', '+57 300 123 4567', '+573001234567', 'un número completo de otro país'],
    ['America/Guayaquil', '0057 300 123 4567', '+573001234567', 'con 00 en lugar de «+»'],
    ['America/Lima', '51987654321', '+51987654321', 'Perú con código'],
    ['America/Sao_Paulo', '55999998888', '+5555999998888', 'Brasil, zona 55: no es el código'],
    ['America/New_York', '1 305 555 1234', '+13055551234', 'Estados Unidos con el 1'],
    ['America/Santo_Domingo', '+1 809 555 1234', '+18095551234', 'República Dominicana con +1'],
    ['Europe/Rome', '06 1234 5678', '+390612345678', 'Italia conserva el 0'],
    ['America/Guayaquil', 'abc', 'abc', 'lo que no es un número lo rechaza el servidor'],
  ])('desde %s, «%s» se manda como %s (%s)', async (tz, typed, expected) => {
    process.env['TZ'] = tz;
    const { shadow } = await embed();
    fillGood(shadow);
    type(shadow, 'whatsapp', typed);
    expect(await phoneSent(shadow)).toBe(expected);
  });

  it('al autocompletar un número con código, el selector cambia de país y el campo deja solo el número; elegir otro país después manda', async () => {
    process.env['TZ'] = 'America/Guayaquil';
    const { shadow } = await embed();
    fillGood(shadow);
    type(shadow, 'whatsapp', '+573001234567');
    q(shadow, '[name=whatsapp]').dispatchEvent(new Event('change', { bubbles: true }));
    expect(button(shadow).textContent).toContain('+57');
    expect(q<HTMLInputElement>(shadow, '[name=whatsapp]').value).toBe('3001234567');
    button(shadow).click();
    search(shadow, 'mexico');
    q<HTMLElement>(shadow, '.pop li').click();
    expect(await phoneSent(shadow)).toBe('+523001234567');
  });

  it('un teléfono opcional sin escribir no se manda aunque haya país elegido', async () => {
    definition = { status: 200, body: { ...DEF, fields: [...DEF.fields, { key: 'otro', kind: 'phone', label: 'Otro teléfono', required: false, options: null, placeholder: null }] } };
    const { shadow } = await embed();
    fillGood(shadow);
    submit(shadow);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body!['values']).not.toHaveProperty('otro');
  });
});
