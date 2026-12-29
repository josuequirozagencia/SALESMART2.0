// ADR-104 — El calendario dentro del formulario embebible, ejecutado con el MISMO texto que sirve la API: los dos órdenes, el filtro, la hora que se ocupa, los enlaces y lo que se ve al terminar.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORM_EMBED_SCRIPT } from '../../../packages/shared/src/form-embed';

const BASE = 'https://app.salesmart.test';
const TOKEN = '8a1d2e3f-0000-4000-8000-000000000002';
const ZONE = 'America/Guayaquil';
const at = (day: string, hour: number): string => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00-05:00`).toISOString();
const define = (order: 'form_first' | 'calendar_first') => ({
  id: TOKEN, name: 'Diagnóstico', consent_text: 'Acepto que me contacten.', thanks_message: '¡Nos vemos!', redirect_url: null, captcha: { provider: 'fake', site_key: 'fake' },
  fields: [
    { key: 'nombre', kind: 'text', label: 'Nombre', required: true, options: null, placeholder: null },
    { key: 'inversion', kind: 'radio', label: '¿Cuánto inviertes?', required: true, options: ['Nada', 'Más de $500'], placeholder: null },
  ],
  booking: { order, type_name: 'Diagnóstico', duration_minutes: 30, timezone: ZONE },
});
interface Sent { path: string; method: string; key: string | undefined; body: Record<string, unknown> | null }
type Reply = { status: number; body: unknown };
let sent: Sent[] = [];
let definition: ReturnType<typeof define>;
let extra: Record<string, unknown> = {};
let slots: (from: string | null) => unknown;
let onSubmit: () => Reply;
let onBook: () => Reply;
const lead = (status: 'open' | 'not_qualified', message = '¡Nos vemos!'): Reply => ({ status: 200, body: { ok: true, event_id: 'ev-1', message, redirect_url: null, booking: { status } } });
const booked = (extra: Record<string, unknown> = {}): Reply => ({ status: 200, body: { ok: true, starts_at: at('2027-01-05', 15), duration_minutes: 30, timezone: ZONE, type_name: 'Diagnóstico', video: { state: 'ready', url: 'https://meet.google.com/abc-defg-hij' }, place: null, whatsapp: true, message: '¡Nos vemos!', redirect_url: null, ...extra } });
const conflict = (code: string): Reply => ({ status: 409, body: { error: { code, message: 'x', details: [] } } });

async function embed(order: 'form_first' | 'calendar_first'): Promise<ShadowRoot> {
  definition = { ...define(order), ...extra };
  const s = document.createElement('script');
  s.src = `${BASE}/v1/embed/v1.js`;
  s.setAttribute('data-form', TOKEN);
  document.body.appendChild(s);
  new Function(FORM_EMBED_SCRIPT)();
  const root = document.querySelector<HTMLElement>('[data-salesmart-form]')!.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector('form')).not.toBeNull());
  return root;
}
const form = (r: ShadowRoot) => r.querySelector('form')!;
const cal = (r: ShadowRoot) => r.querySelector<HTMLElement>('section.cal')!;
const button = (r: ParentNode, name: string): HTMLButtonElement => {
  const b = [...r.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? x.textContent) === name);
  if (!b) throw new Error(`no hay botón «${name}»: ${[...r.querySelectorAll('button')].map((x) => x.getAttribute('aria-label') ?? x.textContent).join(' | ')}`);
  return b;
};
const text = (n: Element | null): string => (n?.textContent ?? '').replace(/[  ]/g, ' ');
function fill(r: ShadowRoot, option = 'Más de $500'): void {
  r.querySelector<HTMLInputElement>('[name=nombre]')!.value = 'Lucía';
  r.querySelector<HTMLInputElement>(`input[value="${option}"]`)!.checked = true;
  r.querySelector<HTMLInputElement>('[name=consent]')!.checked = true;
  form(r).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}
async function choose(r: ShadowRoot, day = 'martes, 5 de enero', index = 1): Promise<void> {
  await vi.waitFor(() => button(cal(r), day));
  button(cal(r), day).click();
  r.querySelectorAll<HTMLButtonElement>('button.hour')[index]!.click();
}
const paths = () => sent.map((s) => s.path);

beforeEach(() => {
  extra = {};
  sent = [];
  slots = () => ({ timezone: ZONE, duration_minutes: 30, days: [{ date: '2027-01-05', slots: [at('2027-01-05', 9), at('2027-01-05', 15)] }], next_from: null });
  onSubmit = () => lead('open');
  onBook = () => booked();
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const path = url.split(TOKEN)[1]!;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ path, method: init?.method ?? 'GET', key: headers['idempotency-key'], body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    const r: Reply = path === '' ? { status: 200, body: definition } : path.startsWith('/slots') ? { status: 200, body: slots(new URLSearchParams(path.split('?')[1] ?? '').get('from')) } : path === '/submit' ? onSubmit() : onBook();
    return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('preguntas primero', () => {
  it('muestra las preguntas, luego el calendario, y reserva con la misma llave del envío; al final enseña la hora y el enlace', async () => {
    const events: unknown[] = [];
    window.addEventListener('salesmart:lead', (e) => events.push(['lead', (e as CustomEvent).detail]), { once: true });
    window.addEventListener('salesmart:booking', (e) => events.push(['booking', (e as CustomEvent).detail]), { once: true });
    const r = await embed('form_first');
    expect(form(r).hidden).toBe(false);
    expect(cal(r).hidden).toBe(true);
    expect(text(r.querySelector('form .step'))).toBe('Paso 1 de 2Cuéntanos de ti');
    expect(paths()).toEqual(['']); // las horas no se piden hasta que hacen falta
    fill(r);
    await vi.waitFor(() => expect(cal(r).hidden).toBe(false));
    expect(form(r).hidden).toBe(true);
    await choose(r);
    expect(text(cal(r))).toContain('enero de 2027');
    expect(button(cal(r), 'lunes, 4 de enero').disabled).toBe(true);
    expect(text(cal(r))).toContain('Hora de Guayaquil');
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
    expect(text(r.querySelector('.ok'))).toContain('martes, 5 de enero, 3:00 p. m.');
    expect(r.querySelector<HTMLAnchorElement>('.ok a')!.href).toBe('https://meet.google.com/abc-defg-hij');
    const submit = sent.find((s) => s.path === '/submit')!;
    const book = sent.find((s) => s.path === '/book')!;
    expect(book.key).toBe(submit.key);
    expect(book.body).toEqual({ starts_at: at('2027-01-05', 15) });
    expect(events).toEqual([['lead', { event_id: 'ev-1', form: TOKEN, qualified: true }], ['booking', { form: TOKEN, starts_at: at('2027-01-05', 15) }]]);
  });

  it('a quien no califica no le aparece el calendario: ve el mensaje de la empresa', async () => {
    onSubmit = () => lead('not_qualified', 'Por ahora no podemos ayudarte.');
    const r = await embed('form_first');
    fill(r, 'Nada');
    await vi.waitFor(() => expect(text(r.querySelector('.ok'))).toBe('Por ahora no podemos ayudarte.'));
    expect(r.querySelector('section.cal')).toBeNull();
    expect(paths()).toEqual(['', '/submit']);
  });

  it('si la hora se ocupó, vuelve a pedir las horas y deja elegir otra sin reenviar las preguntas', async () => {
    let n = 0;
    onBook = () => (n++ === 0 ? conflict('SLOT_TAKEN') : booked());
    const r = await embed('form_first');
    fill(r);
    await choose(r);
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(text(cal(r))).toContain('Esa hora se acaba de ocupar. Elige otra.'));
    await choose(r, 'martes, 5 de enero', 0);
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
    expect(paths().filter((p) => p === '/submit')).toHaveLength(1);
    expect(paths().filter((p) => p === '/book')).toHaveLength(2);
  });

  it('un corte de red al agendar conserva la hora elegida para reintentar', async () => {
    let n = 0;
    onBook = () => (n++ === 0 ? { status: 503, body: null } : booked());
    const r = await embed('form_first');
    fill(r);
    await choose(r);
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(text(cal(r))).toContain('No pudimos agendar. Inténtalo de nuevo.'));
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
  });

  it('quien ya tenía una cita lo ve dicho, sin reservar otra', async () => {
    onBook = () => conflict('ALREADY_BOOKED');
    const r = await embed('form_first');
    fill(r);
    await choose(r);
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(text(r.querySelector('.ok'))).toContain('Ya tienes una cita agendada'));
  });

  it('sin horas libres lo dice y termina con el agradecimiento', async () => {
    slots = () => ({ timezone: ZONE, duration_minutes: 30, days: [], next_from: null });
    const r = await embed('form_first');
    fill(r);
    await vi.waitFor(() => expect(text(cal(r))).toContain('No hay horas libres por ahora'));
    button(cal(r), 'Continuar').click();
    expect(text(r.querySelector('.ok'))).toBe('¡Nos vemos!');
  });

  it('al pasar de mes pide las horas que faltan y permite volver', async () => {
    slots = (from) => (from === null ? { days: [{ date: '2027-01-29', slots: [at('2027-01-29', 9)] }], next_from: '2027-02-03' } : { days: [{ date: '2027-02-10', slots: [at('2027-02-10', 9)] }], next_from: '2027-03-01' });
    const r = await embed('form_first');
    fill(r);
    await vi.waitFor(() => button(cal(r), 'viernes, 29 de enero'));
    expect(button(cal(r), 'Mes anterior').disabled).toBe(true);
    button(cal(r), 'Mes siguiente').click();
    await vi.waitFor(() => expect(button(cal(r), 'miércoles, 10 de febrero').disabled).toBe(false));
    expect(paths().filter((p) => p.startsWith('/slots'))).toEqual(['/slots', '/slots?from=2027-02-03']);
    button(cal(r), 'Mes anterior').click();
    expect(button(cal(r), 'viernes, 29 de enero').disabled).toBe(false);
  });
});

describe('calendario primero', () => {
  it('elige la hora, contesta y se agenda sola; la hora se puede cambiar antes de enviar', async () => {
    const r = await embed('calendar_first');
    expect(form(r).hidden).toBe(true);
    await choose(r, 'martes, 5 de enero', 0);
    button(cal(r), 'Continuar').click();
    expect(form(r).hidden).toBe(false);
    expect(text(r.querySelector('.pick span'))).toBe('martes, 5 de enero, 9:00 a. m. a 9:30 a. m.');
    button(form(r), 'Cambiar').click();
    await choose(r);
    button(cal(r), 'Continuar').click();
    fill(r);
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
    expect(paths()).toEqual(['', '/slots', '/submit', '/book']);
    expect(sent.at(-1)!.body).toEqual({ starts_at: at('2027-01-05', 15) });
  });

  it('a quien no califica no se le reserva la hora que eligió', async () => {
    onSubmit = () => lead('not_qualified', 'Gracias por tu interés.');
    const r = await embed('calendar_first');
    await choose(r);
    button(cal(r), 'Continuar').click();
    fill(r, 'Nada');
    await vi.waitFor(() => expect(text(r.querySelector('.ok'))).toBe('Gracias por tu interés.'));
    expect(paths()).not.toContain('/book');
  });

  it('sin horas libres se pueden dejar los datos igual', async () => {
    slots = () => ({ days: [], next_from: null });
    const r = await embed('calendar_first');
    await vi.waitFor(() => expect(text(cal(r))).toContain('No hay horas libres por ahora'));
    button(cal(r), 'Continuar').click();
    fill(r);
    await vi.waitFor(() => expect(text(r.querySelector('.ok'))).toBe('¡Nos vemos!'));
    expect(paths()).not.toContain('/book');
  });
});

describe('el enlace al terminar', () => {
  const finish = async (reply: Reply): Promise<ShadowRoot> => {
    onBook = () => reply;
    const r = await embed('form_first');
    fill(r);
    await choose(r);
    button(cal(r), 'Agendar').click();
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
    return r;
  };
  it('si Google aún no entregó la sala, dice que llegará por WhatsApp', async () => {
    expect(text((await finish(booked({ video: { state: 'pending', url: null } }))).querySelector('.ok'))).toContain('Te enviaremos el enlace de la reunión por WhatsApp.');
  });
  it('si el enlace solo se ve aquí, no redirige: ofrece «Continuar»', async () => {
    const r = await finish(booked({ whatsapp: false, redirect_url: 'https://cliente.test/gracias' }));
    expect([...r.querySelectorAll<HTMLAnchorElement>('.ok a')].map((a) => a.href)).toEqual(['https://meet.google.com/abc-defg-hij', 'https://cliente.test/gracias']);
  });
  it('un enlace que no es https no se dibuja', async () => {
    const r = await finish(booked({ video: { state: 'ready', url: 'javascript:alert(1)' } }));
    expect(r.querySelector('.ok a')).toBeNull();
  });
});

describe('encabezado', () => {
  const about = (r: ShadowRoot) => r.querySelector<HTMLElement>('.about')!;
  const INTRO = ['**Qué veremos:**', '- Tus **anuncios** actuales', '- Tu [sitio](https://ejemplo.test/a?b=1)', '', 'Más en https://ejemplo.test/info.', '<img src=x onerror=alert(1)> [malo](javascript:alert(1))'].join('\n');
  const withHeader = (): void => {
    extra = { heading: 'Agenda tu auditoría', intro: INTRO, booking: { ...define('calendar_first').booking, modality: 'video' } };
  };

  it('muestra título, duración, videollamada y el texto con sus formatos, sin interpretar HTML ni enlaces que no sean https', async () => {
    withHeader();
    const r = await embed('form_first');
    expect(text(about(r).querySelector('h2'))).toBe('Agenda tu auditoría');
    expect([...about(r).querySelectorAll('ul.meta li')].map(text)).toEqual(['30 minutos', 'Videollamada: recibes el enlace con la confirmación']);
    const body = about(r).querySelector('.text')!;
    expect([...body.querySelectorAll('li')].map(text)).toEqual(['Tus anuncios actuales', 'Tu sitio']);
    expect([...body.querySelectorAll('strong')].map(text)).toEqual(['Qué veremos:', 'anuncios']);
    expect([...body.querySelectorAll('a')].map((a) => [text(a), a.getAttribute('href'), a.rel])).toEqual([['sitio', 'https://ejemplo.test/a?b=1', 'noopener noreferrer'], ['https://ejemplo.test/info', 'https://ejemplo.test/info', 'noopener noreferrer']]);
    expect(body.querySelector('img')).toBeNull();
    expect(text(body)).toContain('[malo](javascript:alert(1))');
  });

  it('sigue a la vista en el calendario y al terminar; la hora elegida aparece junto al título, con su final y su zona', async () => {
    withHeader();
    const r = await embed('calendar_first');
    const pick = () => about(r).querySelector<HTMLElement>('.pick')!;
    expect(pick().hidden).toBe(true);
    await choose(r);
    button(cal(r), 'Continuar').click();
    expect(form(r).hidden).toBe(false);
    expect(pick().hidden).toBe(false);
    expect(text(pick())).toContain('martes, 5 de enero, 3:00 p. m. a 3:30 p. m.');
    expect(text(pick())).toContain('Hora de Guayaquil');
    button(pick(), 'Cambiar').click();
    expect(pick().hidden).toBe(true);
    await choose(r);
    button(cal(r), 'Continuar').click();
    fill(r);
    await vi.waitFor(() => expect(r.querySelector('.ok')).not.toBeNull());
    expect(text(about(r).querySelector('h2'))).toBe('Agenda tu auditoría');
    expect(pick().hidden).toBe(true);
  });

  it('la vista previa del editor lo dibuja, lo reemplaza al cambiar y ofrece las horas propias del formulario', async () => {
    const s = document.createElement('script');
    s.src = `${BASE}/v1/embed/v1.js`;
    s.setAttribute('data-preview', '1');
    document.body.appendChild(s);
    Object.defineProperty(document, 'currentScript', { configurable: true, value: s });
    new Function(FORM_EMBED_SCRIPT)();
    Reflect.deleteProperty(document, 'currentScript');
    const r = document.querySelector<HTMLElement>('[data-salesmart-form]')!.shadowRoot!;
    const days = { mon: [['19:00', '20:30']], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
    const say = (heading: string) => window.dispatchEvent(new MessageEvent('message', { data: { type: 'salesmart:preview', form: { ...define('calendar_first'), captcha: null, screen: 'calendar', heading, intro: INTRO, booking: { ...define('calendar_first').booking, modality: 'video', days } } }, origin: BASE, source: window }));
    say('Uno');
    say('Dos');
    expect([...r.querySelectorAll('h2')].map(text)).toEqual(['Dos']);
    await vi.waitFor(() => expect(r.querySelector('button.day:not([disabled])')).not.toBeNull());
    const day = r.querySelector<HTMLButtonElement>('button.day:not([disabled])')!;
    expect(day.getAttribute('aria-label')).toMatch(/^lunes/);
    day.click();
    expect([...r.querySelectorAll('button.hour')].map(text)).toEqual(['7:00 p. m.', '7:30 p. m.', '8:00 p. m.']);
  });

  it('sin encabezado se ve como antes', async () => {
    const r = await embed('form_first');
    expect(r.querySelector('.about')).toBeNull();
  });
});
