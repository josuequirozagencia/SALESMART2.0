import { PHONE_COUNTRIES } from './phone-countries';

/**
 * Código del formulario embebible (M9.2, ADR-09/54): lo sirve la API como `/v1/embed/v1.js` y lo carga la página del cliente con una sola etiqueta
 * `<script src=".../v1/embed/v1.js" data-form="TOKEN" async></script>`. Vive aquí (texto plano, sin dependencias ni compilación) para que la API lo sirva y las pruebas
 * de la web lo ejecuten con el mismo texto.
 *
 * Diseño: una función autoejecutable en JavaScript clásico (sin `eval`, sin HTML construido con texto del servidor: todo se arma con `createElement` y `textContent`),
 * que dibuja el formulario dentro de un Shadow DOM (la hoja de estilos de la página no lo toca ni él toca la de la página), pide la definición pública del formulario,
 * valida lo mínimo, manda el envío con una llave de idempotencia estable entre reintentos y avisa a la página con `salesmart:submit` y, si el formulario marca «Lead» al enviar, también con `salesmart:lead` (con el `event_id` que el
 * Pixel debe usar para deduplicar). El captcha (Turnstile) se dibuja en el documento y se proyecta con una ranura: no funciona bien dentro de un Shadow DOM.
 *
 * Vista previa (ADR-98): con `data-preview` no pide ni envía nada. Dibuja lo que el editor le manda por `postMessage` (solo el padre, solo del mismo origen) y al enviar valida y muestra el agradecimiento.
 *
 * Agenda (ADR-104): si la definición trae `booking`, hay un segundo paso con el calendario de horas libres. El orden lo decide la empresa (preguntas primero o calendario primero), pero el envío siempre va
 * antes que la reserva: la cita se pide con la MISMA llave de idempotencia del envío, y a quien no califica el servidor no le abre la agenda. Al reservar avisa con `salesmart:booking`.
 *
 * Medición (ADR-107): recuerda el primer y los últimos clics de campaña en `ss_visits_v1` y los manda con el envío. Si el formulario marca «Registro completado», avisa con `salesmart:registration`; ese aviso y el
 * de la reserva llevan el `event_id` que el Pixel debe usar.
 *
 * Encabezado (ADR-104): con `heading` o `intro` el formulario lleva al lado (arriba en el teléfono) un panel con el título, la duración, cómo es la cita, la hora elegida y el texto. El texto admite `**negrita**`,
 * viñetas `- ` y enlaces `https://` o `[texto](https://…)`; se arma con nodos, nunca como HTML.
 *
 * Teléfono (ADR-109): cada campo de teléfono lleva un selector de país con bandera, código y buscador. Empieza en el país del visitante, que sale de la zona horaria de su aparato (sin pedir permisos ni consultar
 * su IP), y el número viaja siempre completo, con «+» y código.
 *
 * No uses comillas invertidas ni la secuencia dólar-llave en este texto: va dentro de una plantilla de cadena. La única excepción es la lista de países, que se inserta al armarlo.
 */
export const FORM_EMBED_VERSION = 1;

export const FORM_EMBED_SCRIPT = String.raw`(function () {
  'use strict';
  var script = document.currentScript;
  if (!script) {
    var all = document.getElementsByTagName('script');
    for (var i = all.length - 1; i >= 0; i--) {
      if (all[i].getAttribute('data-form')) { script = all[i]; break; }
    }
  }
  if (!script) return;
  var preview = script.getAttribute('data-preview') !== null;
  var token = preview ? 'preview' : script.getAttribute('data-form');
  if (!token) return;
  var base;
  try { base = new URL(script.src, location.href).origin; } catch (e) { return; }
  var targetSel = script.getAttribute('data-target');
  var host = targetSel ? document.querySelector(targetSel) : null;
  if (!host) {
    host = document.createElement('div');
    script.parentNode.insertBefore(host, script.nextSibling);
  }
  if (host.getAttribute('data-salesmart-form')) return;
  host.setAttribute('data-salesmart-form', token);
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var inFrame = window.parent !== window;

  var CSS = ':host{display:block;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1c1b29}' +
    '*{box-sizing:border-box}form{display:grid;gap:14px;max-width:520px}' +
    '.f{display:grid;gap:6px;font-size:14px;font-weight:600}' +
    'input[type=text],input[type=email],input[type=tel],input[type=number],input[type=date],select,textarea{font:inherit;font-weight:400;padding:11px 12px;border:1px solid #c9c6dc;border-radius:10px;background:#fff;color:inherit;width:100%}' +
    'input[type=date]{min-height:46px;-webkit-appearance:none;appearance:none}' +
    'textarea{min-height:96px;resize:vertical}' +
    'fieldset{border:0;margin:0;padding:0;min-width:0;display:grid;gap:8px;font-size:14px}legend{padding:0;font-weight:600;margin-bottom:6px}' +
    '.opt{display:flex;gap:10px;align-items:center;min-height:32px;font-weight:400}.opt input{width:18px;height:18px;margin:0;flex:none}' +
    '.check{display:grid;gap:6px;font-size:14px;font-weight:600}' +
    'input:focus,select:focus,textarea:focus,button:focus-visible{outline:2px solid #6a44f2;outline-offset:1px}' +
    '[aria-invalid=true]{border-color:#b3341f}' +
    '.err{color:#b3341f;font-size:13px;font-weight:500}' +
    '.req{color:#b3341f}' +
    '.consent{display:flex;gap:10px;align-items:flex-start;font-size:13px;font-weight:400}.consent input{margin-top:3px}' +
    'button{font:inherit;font-weight:700;padding:13px 18px;border:0;border-radius:10px;background:#6a44f2;color:#fff;cursor:pointer;overflow-wrap:anywhere}' +
    'button[disabled]{opacity:.6;cursor:not-allowed}' +
    '.ok{padding:16px;border-radius:10px;background:#e6f6ec;color:#17623a;font-weight:600}' +
    '.bad{padding:12px;border-radius:10px;background:#fbe9e6;color:#8c2a18;font-size:14px}' +
    '[hidden]{display:none!important}' +
    '.step{margin:0;font-size:13px;color:#5b5872}.step b{display:block;font-size:17px;color:#1c1b29}.step:focus{outline:none}' +
    '.cal{display:grid;gap:14px;max-width:520px}' +
    '.head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:700}.head span:first-letter{text-transform:uppercase}' +
    'button.nav{width:44px;height:44px;padding:0;background:#f1eefb;color:#1c1b29;font-size:20px;line-height:1}' +
    '.grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;text-align:center}.wd{font-size:12px;color:#5b5872;padding:4px 0}' +
    'button.day{height:44px;padding:0;font-weight:700;background:#f1eefb;color:#1c1b29}button.day[disabled]{background:transparent;color:#77748c;font-weight:400;opacity:1}' +
    '.hours{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px}' +
    'button.hour{min-height:44px;padding:8px 6px;font-size:14px;background:#fff;color:#1c1b29;box-shadow:inset 0 0 0 1px #c9c6dc}' +
    'button.day[aria-pressed=true],button.hour[aria-pressed=true]{background:#6a44f2;color:#fff;box-shadow:none}' +
    '.note{margin:0;font-size:13px;color:#5b5872}.dayname{margin:0;font-size:14px;font-weight:700}.dayname:first-letter{text-transform:uppercase}' +
    '.pick{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:10px;background:#f1eefb;font-size:14px;font-weight:600}.pick span:first-letter{text-transform:uppercase}.pick button{flex:none}' +
    'button.link{padding:8px 4px;min-height:44px;background:transparent;color:#5531d6;font-size:14px;text-decoration:underline}' +
    '.ok p{margin:0 0 8px}.ok p:last-child{margin:0}.ok a{color:#17623a;overflow-wrap:anywhere}.ok .when{font-size:17px}.ok .when:first-letter{text-transform:uppercase}' +
    '.wrap{container-type:inline-size;max-width:940px;margin:0 auto}.cols{display:grid;grid-template-columns:minmax(0,1fr);gap:22px}.main{min-width:0}' +
    '.about{display:grid;gap:14px;align-content:start;min-width:0;overflow-wrap:anywhere}.about h2{margin:0;font-size:22px;line-height:1.25}' +
    '.meta{display:grid;gap:10px;margin:0;padding:0;list-style:none;font-size:14px;font-weight:600;color:#4a4761}.meta li{display:flex;gap:10px;align-items:flex-start}.meta svg{width:20px;height:20px;flex:none}' +
    '.about .pick{gap:10px;background:transparent;padding:0;align-items:flex-start;color:#4a4761}.about .pick span{flex:1;min-width:0}.about .pick small{display:block;font-size:13px;font-weight:400}.about button.link{padding:0 4px;min-height:44px;margin-top:-12px}' +
    '.text{display:grid;gap:10px;font-size:15px}.text p,.text ul{margin:0}.text ul{padding-left:20px;display:grid;gap:4px}.text a{color:#5531d6}' +
    '@container (min-width:720px){.cols{grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:36px}.about{padding-right:30px;border-right:1px solid #e3e1ee}.about h2{font-size:26px}}' +
    '.tel{position:relative;display:flex}.tel input[type=tel]{flex:1;width:0;min-width:0;border-radius:0 10px 10px 0}' +
    'button.cc{display:flex;align-items:center;gap:7px;flex:none;min-height:46px;padding:0 10px 0 12px;border:1px solid #c9c6dc;border-right:0;border-radius:10px 0 0 10px;background:#fff;color:#1c1b29;font-weight:400;white-space:nowrap}' +
    'button.cc svg{width:12px;height:12px}button.cc:focus-visible,.tel input:focus{z-index:1}' +
    '.flag{font:20px/1 SalesSmartFlags,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif}' +
    '.pop{position:absolute;z-index:5;top:calc(100% + 4px);left:0;width:100%;min-width:240px;padding:8px;border:1px solid #c9c6dc;border-radius:10px;background:#fff;box-shadow:0 8px 24px rgba(28,27,41,.16);font-weight:400}' +
    '.pop ul{position:relative;list-style:none;margin:8px 0 0;padding:0;max-height:230px;overflow-y:auto;overscroll-behavior:contain;outline:none}' +
    '.pop li{display:flex;align-items:center;gap:10px;min-height:44px;padding:6px 10px;border-radius:8px;cursor:pointer}.pop li span:nth-child(2){flex:1;min-width:0;overflow-wrap:anywhere}.pop li span:last-child{color:#5b5872}' +
    '.pop li.on{background:#f1eefb}.pop li[aria-selected=true]{font-weight:700}' +
    '.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}';
  try {
    if (typeof CSSStyleSheet === 'function' && root.adoptedStyleSheets !== undefined && CSSStyleSheet.prototype.replaceSync) {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } else { throw new Error('sin hojas construibles'); }
  } catch (e) {
    var st = document.createElement('style');
    st.textContent = CSS;
    root.appendChild(st);
  }

  function el(tag, attrs, text) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, attrs[k]);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function uuid() {
    var c = window.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    if (c && c.getRandomValues) c.getRandomValues(b); else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = [];
    for (var j = 0; j < 16; j++) h.push((b[j] + 256).toString(16).slice(1));
    return h.slice(0, 4).join('') + '-' + h.slice(4, 6).join('') + '-' + h.slice(6, 8).join('') + '-' + h.slice(8, 10).join('') + '-' + h.slice(10).join('');
  }
  function cookie(name) {
    var parts = document.cookie ? document.cookie.split('; ') : [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].split('=');
      if (p[0] === name) return decodeURIComponent(p.slice(1).join('='));
    }
    return null;
  }
  // Dentro de un iframe, la página que importa es la que lo incrusta (si el navegador la informa): de ahí salen los parámetros de campaña y la página de origen
  function pageUrl() { return inFrame && document.referrer ? document.referrer : location.href; }
  function tracking() {
    var out = { utm: {}, fbc: null, fbp: cookie('_fbp') };
    try {
      var q = new URL(pageUrl()).searchParams;
      q.forEach(function (v, k) {
        var key = k.toLowerCase();
        if (/^(utm_[a-z0-9_]+|fbclid|gclid)$/.test(key)) out.utm[key] = String(v).slice(0, key.indexOf('utm_') === 0 ? 200 : 500);
      });
      out.fbc = cookie('_fbc');
      if (!out.fbc && out.utm.fbclid) out.fbc = 'fb.1.' + Date.now() + '.' + out.utm.fbclid;
    } catch (e) { /* sin parámetros */ }
    return out;
  }
  // Primer y último clic (ADR-107): la página recuerda en este navegador las llegadas con datos de campaña (la primera y las cuatro últimas) y las manda con el envío. Es almacenamiento propio del sitio.
  function visits() {
    var KEY = 'ss_visits_v1', list = [];
    try { list = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    var now = Date.now();
    list = list.filter(function (v) { return v && typeof v.at === 'number' && v.at > now - 180 * 864e5 && v.at <= now + 6e4 && v.utm && typeof v.utm === 'object'; });
    var utm = tracking().utm;
    if (Object.keys(utm).length) {
      var last = list[list.length - 1];
      // Recargar la página (el mismo clic de Meta o Google, o los mismos datos hace menos de media hora o desde que se abrió) no es otro clic
      var opened = window.performance && performance.timeOrigin || now;
      var same = last && (utm.fbclid || utm.gclid || now - last.at < 18e5 || last.at >= opened) && Object.keys(utm).length === Object.keys(last.utm).length && Object.keys(utm).every(function (k) { return last.utm[k] === utm[k]; });
      if (!same) list.push({ at: now, utm: utm, url: pageUrl().split('#')[0].slice(0, 500) });
    }
    if (list.length > 5) list = [list[0]].concat(list.slice(-4));
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { /* sin almacenamiento: va solo la de ahora */ }
    return list;
  }

  var CAPTCHA_DOWN = 'No se pudo cargar la verificación contra robots, así que el formulario no se puede enviar. Recarga la página, desactiva el bloqueador de anuncios si usas uno o prueba con otra conexión.';
  var CAPTCHA_WAIT_MS = 12000;

  function show(msg) {
    var box = el('div', { class: 'bad', role: 'status' }, msg);
    root.appendChild(box);
  }

  // Los valores fijos van antes del corte de la vista previa: lo que se define después, allí no existe
  var DAY = { weekday: 'long', day: 'numeric', month: 'long' };
  var HOUR = { hour: 'numeric', minute: '2-digit', hour12: true };
  // Trazos de los íconos del encabezado: calendario, reloj, cámara, teléfono, lugar y enlace
  var ICONS = {
    calendar: ['M4 6h16v14H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
    clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
    video: ['M3 7h12v10H3z', 'M15 11l6-3v8l-6-3'],
    phone: ['M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A15 15 0 0 1 4 5a1 1 0 0 1 1-1z'],
    in_person: ['M12 21s7-6 7-11a7 7 0 1 0-14 0c0 5 7 11 7 11z', 'M12 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
    down: ['M5 9l7 7 7-7'],
    link: ['M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1', 'M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1']
  };
  var HOW = { video: 'Videollamada: recibes el enlace con la confirmación', phone: 'Llamada telefónica', in_person: 'Presencial', link: 'Reunión en línea' };
  // País del teléfono: la lista, el país que dice la zona horaria del aparato y los que marcan el 0 inicial como parte del número
  var COUNTRIES = '${PHONE_COUNTRIES}'.split(' ').map(function (row) {
    var p = row.split(':');
    return { iso: p[0].slice(0, 2), dial: p[0].slice(2), zones: p[1] ? p[1].split(',') : [] };
  });
  var names = null;
  try { names = new Intl.DisplayNames(['es'], { type: 'region' }); } catch (e) { /* navegador antiguo: se ve el código del país */ }
  COUNTRIES.forEach(function (c) {
    c.name = c.iso;
    try { c.name = names && names.of(c.iso) || c.iso; } catch (e) { /* queda el código */ }
  });
  var BY_NAME = COUNTRIES.slice().sort(function (a, b) { return a.name.localeCompare(b.name, 'es'); });
  var HERE = (function () {
    try {
      var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return COUNTRIES.filter(function (c) { return c.zones.indexOf(zone) >= 0; })[0] || null;
    } catch (e) { return null; }
  })();
  var KEEP_ZERO = { '39': 1 };
  // Windows no trae dibujos de banderas: se carga una fuente propia solo con ellas. Si la página no la permite, se ven las dos letras del país
  if (/Windows/.test(navigator.userAgent) && window.FontFace && document.fonts) {
    try { document.fonts.add(new FontFace('SalesSmartFlags', 'url("' + base + '/v1/embed/flags.woff2")', { unicodeRange: 'U+1F1E6-1F1FF' })); } catch (e) { /* quedan las letras */ }
  }
  if (preview) {
    // El editor avisa cada cambio del borrador; se vuelve a dibujar entero (es una vista previa: no hay nada escrito que conservar)
    window.addEventListener('message', function (ev) {
      if (ev.source !== window.parent || ev.origin !== base || !ev.data || ev.data.type !== 'salesmart:preview' || !ev.data.form) return;
      var old = root.querySelectorAll('form,.ok,.bad,.cal,.wrap');
      for (var i = 0; i < old.length; i++) if (old[i].parentNode === root) root.removeChild(old[i]);
      render(ev.data.form);
    });
    if (inFrame) window.parent.postMessage({ type: 'salesmart:preview-ready' }, base);
    return;
  }
  var seen = visits();

  request('').then(function (res) {
    if (!res.ok) { show(res.status === 403 ? 'Este formulario no está autorizado para este sitio.' : 'El formulario no está disponible por ahora.'); return; }
    render(res.body);
  }).catch(function () { show('No pudimos cargar el formulario. Revisa tu conexión e inténtalo de nuevo.'); });

  function request(path, options) {
    var init = { credentials: 'omit', mode: 'cors' };
    if (options) for (var k in options) init[k] = options[k];
    return fetch(base + '/v1/public/forms/' + encodeURIComponent(token) + path, init).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
    });
  }

  function render(def) {
    var form = el('form', { novalidate: 'novalidate', 'aria-label': def.name || 'Formulario' });
    var agenda = def.booking || null;
    var calendarFirst = agenda !== null && agenda.order === 'calendar_first';
    // La hora elegida, la llave del envío ya aceptado y lo que respondió el servidor al recibirlo
    var chosen = null;
    var accepted = null;
    var formStep = null;
    var pickBox = null;
    var pickText = null;
    var about = def.heading || def.intro ? aboutPanel(def, agenda) : null;
    // Con encabezado, el formulario y el calendario van en su propia columna
    var stage = about ? about.stage : root;
    if (agenda) {
      formStep = stepLine(calendarFirst ? 2 : 1, 'Cuéntanos de ti');
      form.appendChild(formStep);
      pickBox = el('div', { class: 'pick' });
      pickText = el('span');
      var change = el('button', { type: 'button', class: 'link' }, 'Cambiar');
      change.addEventListener('click', function () { showCalendar(null); });
      pickBox.appendChild(pickText);
      pickBox.appendChild(change);
      pickBox.hidden = true;
      if (about) { pickBox.insertBefore(icon('calendar'), pickBox.firstChild); about.meta.appendChild(pickBox); } else form.appendChild(pickBox);
    }
    var inputs = {};
    var errors = {};
    // Cómo se lee cada campo: texto, la opción elegida o true en una casilla marcada; '' = sin contestar
    var read = {};
    function named(tag, attrs, f) {
      var n = el(tag, attrs, f.label);
      if (f.required) n.appendChild(el('span', { class: 'req', 'aria-hidden': 'true' }, ' *'));
      return n;
    }
    (def.fields || []).forEach(function (f) {
      var err = el('span', { class: 'err', role: 'alert' });
      err.hidden = true;
      errors[f.key] = err;
      if (f.kind === 'radio') {
        var set = el('fieldset', { role: 'radiogroup' });
        if (f.required) set.setAttribute('aria-required', 'true');
        set.appendChild(named('legend', null, f));
        (f.options || []).forEach(function (o) {
          var row = el('label', { class: 'opt' });
          row.appendChild(el('input', { type: 'radio', name: f.key, value: o }));
          row.appendChild(el('span', null, o));
          set.appendChild(row);
        });
        set.appendChild(err);
        form.appendChild(set);
        inputs[f.key] = set;
        read[f.key] = function () { var on = set.querySelector('input:checked'); return on ? on.value : ''; };
        return;
      }
      if (f.kind === 'checkbox') {
        var holderBox = el('div', { class: 'check' });
        var line = el('label', { class: 'opt' });
        var tick = el('input', { type: 'checkbox', name: f.key });
        if (f.required) tick.setAttribute('aria-required', 'true');
        line.appendChild(tick);
        line.appendChild(named('span', null, f));
        holderBox.appendChild(line);
        holderBox.appendChild(err);
        form.appendChild(holderBox);
        inputs[f.key] = tick;
        read[f.key] = function () { return tick.checked ? true : ''; };
        return;
      }
      if (f.kind === 'phone') {
        var tel = phoneField(f, def.phone_prefix, named('label', null, f));
        tel.node.appendChild(err);
        form.appendChild(tel.node);
        inputs[f.key] = tel.input;
        read[f.key] = tel.read;
        return;
      }
      var wrap = el('label', { class: 'f' });
      wrap.appendChild(named('span', null, f));
      var input;
      if (f.kind === 'long_text') input = el('textarea', { name: f.key, rows: '4' });
      else if (f.kind === 'select') {
        input = el('select', { name: f.key });
        input.appendChild(el('option', { value: '' }, 'Elige una opción'));
        (f.options || []).forEach(function (o) { input.appendChild(el('option', { value: o }, o)); });
      } else {
        var type = f.kind === 'email' ? 'email' : f.kind === 'number' ? 'number' : f.kind === 'date' ? 'date' : 'text';
        input = el('input', { type: type, name: f.key });
        if (f.kind === 'number') input.setAttribute('step', 'any');
      }
      input.setAttribute('autocomplete', f.kind === 'email' ? 'email' : 'on');
      if (f.placeholder) input.setAttribute('placeholder', f.placeholder);
      if (f.required) input.setAttribute('aria-required', 'true');
      wrap.appendChild(input);
      wrap.appendChild(err);
      form.appendChild(wrap);
      inputs[f.key] = input;
      read[f.key] = function () { return input.value.trim(); };
    });

    var hpWrap = el('div', { class: 'hp', 'aria-hidden': 'true' });
    var hp = el('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off' });
    hpWrap.appendChild(hp);
    form.appendChild(hpWrap);

    var consent = el('label', { class: 'consent' });
    var box = el('input', { type: 'checkbox', name: 'consent' });
    consent.appendChild(box);
    consent.appendChild(el('span', null, def.consent_text || ''));
    form.appendChild(consent);
    var consentErr = el('span', { class: 'err', role: 'alert' });
    consentErr.hidden = true;
    form.appendChild(consentErr);

    var captchaToken = null;
    var provider = def.captcha && def.captcha.provider;
    var widgetId = null;
    // La verificación que no carga se avisa siempre: sin ella no se puede enviar y la persona tiene que saber por qué
    var captchaDown = false;
    var captchaWarn = null;
    function down() {
      captchaDown = true;
      captchaToken = null;
      captchaWarn.hidden = false;
    }
    function up(t) {
      captchaDown = false;
      captchaToken = t;
      captchaWarn.hidden = true;
    }
    if (provider === 'fake') captchaToken = 'fake-pass';
    else if (provider === 'turnstile') {
      var slot = el('slot', { name: 'captcha' });
      form.appendChild(slot);
      captchaWarn = el('div', { class: 'bad', role: 'alert' }, CAPTCHA_DOWN);
      captchaWarn.hidden = true;
      form.appendChild(captchaWarn);
    }
    // Se dibuja cuando el formulario se ve: con el calendario primero, un captcha oculto podría vencer o no dibujarse
    var captchaStarted = false;
    function startCaptcha() {
      if (captchaStarted || provider !== 'turnstile') return;
      captchaStarted = true;
      if (!def.captcha.site_key) down();
      else {
        var holder = el('div', { slot: 'captcha' });
        host.appendChild(holder);
        // Un bloqueador o la política de la página pueden frenar el código sin avisar: pasado un rato sin dibujarse, se dice
        var waiting = setTimeout(function () { if (widgetId === null && !captchaToken) down(); }, CAPTCHA_WAIT_MS);
        loadTurnstile(function () {
          clearTimeout(waiting);
          if (!window.turnstile) { down(); return; }
          captchaDown = false;
          captchaWarn.hidden = true;
          try {
            widgetId = window.turnstile.render(holder, {
              sitekey: def.captcha.site_key,
              callback: up,
              'expired-callback': function () { captchaToken = null; },
              'error-callback': down,
              'unsupported-callback': down
            });
          } catch (e) { down(); }
        }, function () { clearTimeout(waiting); down(); });
      }
    }

    var general = el('div', { class: 'bad', role: 'alert' });
    general.hidden = true;
    form.appendChild(general);
    var design = def.design || {};
    var submit = el('button', { type: 'submit' }, design.button_text || 'Enviar');
    paint(submit, design);
    form.appendChild(submit);
    var calendar = agenda ? picker(agenda, design, calendarFirst ? 1 : 2, onPick, about !== null) : null;
    form.hidden = true;
    if (about) root.appendChild(about.node);
    stage.appendChild(form);
    if (calendar) stage.appendChild(calendar.node);
    // El editor puede pedir que la vista previa abra directo en el calendario
    if (calendar && (calendarFirst || (preview && def.screen === 'calendar'))) showCalendar(null);
    else showForm(false);

    function showForm(focus) {
      if (calendar) calendar.node.hidden = true;
      form.hidden = false;
      if (pickBox) {
        pickBox.hidden = !chosen;
        if (chosen) {
          pickText.textContent = rangeText(chosen, agenda);
          if (about) pickText.appendChild(el('small', null, zoneText(chosen, agenda.timezone)));
        }
      }
      startCaptcha();
      if (focus) formStep.focus();
    }
    function showCalendar(note) {
      form.hidden = true;
      if (about) pickBox.hidden = true;
      calendar.show(accepted ? 'Agendar' : calendarFirst ? 'Continuar' : 'Agendar', note);
    }
    // iso = null: no hay horas que elegir y la persona sigue con sus datos
    function onPick(iso) {
      chosen = iso;
      if (!accepted && calendarFirst) { showForm(true); return; }
      if (preview) { sample(iso); return; }
      if (iso === null) { finish(accepted.message, accepted.redirect_url); return; }
      reserve(iso);
    }

    // La llave de idempotencia y el identificador del evento duran lo que dura UN envío (incluidos sus reintentos)
    var attempt = null;
    function fail(key, msg) {
      var e = errors[key];
      if (e) { e.textContent = msg; e.hidden = false; inputs[key].setAttribute('aria-invalid', 'true'); }
    }
    function clear() {
      Object.keys(errors).forEach(function (k) { errors[k].hidden = true; errors[k].textContent = ''; inputs[k].removeAttribute('aria-invalid'); });
      consentErr.hidden = true;
      general.hidden = true;
    }
    function say(msg) { general.textContent = msg; general.hidden = false; }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (submit.disabled) return;
      clear();
      var bad = false;
      var values = {};
      (def.fields || []).forEach(function (f) {
        var v = read[f.key]();
        if (v === '' && f.required) { fail(f.key, f.kind === 'checkbox' ? 'Marca esta casilla para continuar' : f.label + ' es obligatorio'); bad = true; }
        else if (v !== '') values[f.key] = v;
      });
      if (!box.checked) { consentErr.textContent = 'Debes aceptar el consentimiento para enviar el formulario'; consentErr.hidden = false; bad = true; }
      if (provider === 'turnstile' && !captchaToken) { say(captchaDown ? CAPTCHA_DOWN : 'Completa la verificación para continuar.'); bad = true; }
      if (bad) return;
      if (preview) {
        if (!agenda) thanks(def.thanks_message);
        else if (calendarFirst && chosen) sample(chosen);
        else showCalendar(null);
        return;
      }
      if (!attempt) attempt = { key: uuid(), eventId: uuid() };
      var t = tracking();
      var body = { values: values, consent: true, hp: hp.value, event_id: attempt.eventId, source_url: pageUrl().slice(0, 500) };
      if (captchaToken) body.captcha_token = captchaToken;
      if (Object.keys(t.utm).length) body.utm = t.utm;
      if (seen.length) body.visits = seen;
      if (t.fbc) body.fbc = t.fbc;
      if (t.fbp) body.fbp = t.fbp;
      submit.disabled = true;
      request('/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': attempt.key },
        body: JSON.stringify(body)
      }).then(function (res) {
        if (res.ok && res.body && res.body.ok) { done(res.body); return; }
        submit.disabled = false;
        var err = res.body && res.body.error;
        if (res.status === 400 && err && err.details && err.details.length) {
          var shown = false;
          err.details.forEach(function (d) {
            var key = String(d.path || '').replace(/^values\./, '');
            if (errors[key]) { fail(key, d.message); shown = true; }
            else if (d.path === 'consent') { consentErr.textContent = d.message; consentErr.hidden = false; shown = true; }
          });
          if (!shown) say('Revisa los datos e inténtalo de nuevo.');
          attempt = null;
        } else if (err && err.code === 'CAPTCHA_FAILED') {
          say('No pudimos comprobar que eres una persona. Inténtalo de nuevo.');
          captchaToken = null;
          if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId);
          attempt = null;
        } else if (res.status === 403) say('Este formulario no está autorizado para este sitio.');
        else if (res.status === 404) say('El formulario no está disponible por ahora.');
        else if (res.status === 429) say('Demasiados intentos. Inténtalo de nuevo en un momento.');
        else say('No pudimos enviar el formulario. Inténtalo de nuevo.');
      }).catch(function () {
        submit.disabled = false;
        say('No pudimos enviar. Revisa tu conexión e inténtalo de nuevo.');
      });
    });

    function done(res) {
      var detail = { event_id: res.event_id, form: token };
      // Con preguntas que filtran, la página puede contar aparte a quien califica
      if (res.booking) detail.qualified = res.booking.status !== 'not_qualified';
      announce('salesmart:submit', detail);
      // El Lead del Pixel se cuenta aquí solo si el formulario marca «Lead» al enviar; si no, lo manda el servidor cuando la persona califica
      if (res.lead !== false) announce('salesmart:lead', detail);
      if (res.registration_event_id) announce('salesmart:registration', { event_id: res.registration_event_id, form: token });
      if (!calendar || !res.booking || res.booking.status !== 'open') { finish(res.message, res.redirect_url); return; }
      accepted = res;
      if (chosen) reserve(chosen);
      else if (calendar.empty()) finish(res.message, res.redirect_url);
      else showCalendar(null);
    }

    // La cita se pide con la llave del envío: el servidor sabe de quién es y repetir la petición no reserva dos veces
    function reserve(iso) {
      showCalendar(null);
      calendar.busy(true);
      request('/book', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': attempt.key },
        body: JSON.stringify({ starts_at: iso })
      }).then(function (res) {
        calendar.busy(false);
        if (res.ok && res.body && res.body.ok) {
          announce('salesmart:booking', { event_id: res.body.event_id, form: token, starts_at: res.body.starts_at });
          booked(res.body);
          return;
        }
        var code = res.body && res.body.error && res.body.error.code;
        if (code === 'SLOT_TAKEN') { chosen = null; calendar.reload('Esa hora se acaba de ocupar. Elige otra.'); }
        else if (code === 'ALREADY_BOOKED') thanks('Ya tienes una cita agendada. Si necesitas cambiarla, escríbenos.');
        else if (res.status === 404 || code === 'BOOKING_UNAVAILABLE' || code === 'NOT_QUALIFIED') thanks('Recibimos tus datos, pero no pudimos abrir la agenda. Te escribiremos para coordinar la hora.');
        else calendar.say(res.status === 429 ? 'Demasiados intentos. Inténtalo de nuevo en un momento.' : 'No pudimos agendar. Inténtalo de nuevo.');
      }).catch(function () {
        calendar.busy(false);
        calendar.say('No pudimos agendar. Revisa tu conexión e inténtalo de nuevo.');
      });
    }
    function sample(iso) {
      booked({ starts_at: iso, timezone: agenda.timezone, video: agenda.video ? { state: 'ready', url: 'https://meet.google.com/abc-defg-hij' } : null, place: agenda.place || null, whatsapp: agenda.whatsapp === true, message: def.thanks_message, redirect_url: null });
    }
    function booked(res) {
      clearAll();
      var panel = el('div', { class: 'ok', role: 'status', tabindex: '-1' });
      panel.appendChild(el('p', null, 'Tu cita quedó agendada'));
      panel.appendChild(el('p', { class: 'when' }, whenText(res.starts_at, res.timezone)));
      panel.appendChild(el('p', null, zoneText(res.starts_at, res.timezone)));
      var url = res.video && safe(res.video.url);
      if (url) {
        var line = el('p', null, 'Enlace de la reunión: ');
        line.appendChild(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
        panel.appendChild(line);
      } else if (res.video) panel.appendChild(el('p', null, res.whatsapp && res.video.state === 'pending' ? 'Te enviaremos el enlace de la reunión por WhatsApp.' : 'Te enviaremos el enlace de la reunión.'));
      if (res.place) panel.appendChild(el('p', null, res.place));
      if (res.message) panel.appendChild(el('p', null, res.message));
      var dest = safe(res.redirect_url);
      // Si el enlace solo se ve aquí (no saldrá por WhatsApp), no se lleva a la persona a otra página sin que lo pida
      if (dest && (res.whatsapp || !res.video)) { window.location.assign(dest); return; }
      if (dest) {
        var next = el('p');
        next.appendChild(el('a', { href: dest }, 'Continuar'));
        panel.appendChild(next);
      }
      stage.appendChild(panel);
      if (!preview) panel.focus();
    }
    function finish(msg, redirect) {
      var dest = safe(redirect);
      if (dest) { window.location.assign(dest); return; }
      thanks(msg);
    }
    function clearAll() {
      if (pickBox) pickBox.hidden = true;
      if (form.parentNode) form.parentNode.removeChild(form);
      if (calendar && calendar.node.parentNode) calendar.node.parentNode.removeChild(calendar.node);
      var held = host.querySelectorAll('[slot=captcha]');
      for (var i = 0; i < held.length; i++) held[i].parentNode.removeChild(held[i]);
    }
    function thanks(msg) {
      clearAll();
      stage.appendChild(el('div', { class: 'ok', role: 'status' }, msg || 'Gracias, recibimos tus datos.'));
    }
  }

  // Lo que la persona escribió → país y número nacional. Con «+» o «00» manda el código escrito; sin él, el país elegido (aunque haya repetido su código delante)
  function parsePhone(raw, country) {
    var d = raw.replace(/\D/g, '');
    if (/^\s*(\+|00)/.test(raw)) {
      d = d.replace(/^0+/, '');
      var found = null;
      COUNTRIES.forEach(function (c) { if (d.indexOf(c.dial) === 0 && (!found || c.dial.length > found.dial.length)) found = c; });
      if (!found) return null;
      country = found.dial === country.dial ? country : found;
      d = d.slice(country.dial.length);
    } else if (d.indexOf(country.dial) === 0 && d.length > (country.iso === 'BR' ? 11 : 10) && d.length - country.dial.length >= 7) d = d.slice(country.dial.length);
    return { country: country, national: KEEP_ZERO[country.dial] ? d : d.replace(/^0+/, '') };
  }
  function plain(text) { return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
  function flag(iso) { return String.fromCodePoint(127397 + iso.charCodeAt(0), 127397 + iso.charCodeAt(1)); }
  // Teléfono con selector de país. «read» devuelve el número completo (+593…), o '' si no se escribió nada
  function phoneField(f, prefix, label) {
    var country = HERE || COUNTRIES.filter(function (c) { return '+' + c.dial === prefix; })[0] || COUNTRIES.filter(function (c) { return c.iso === 'EC'; })[0];
    var id = 'ss-' + token + '-' + f.key;
    var node = el('div', { class: 'f' });
    label.setAttribute('for', id);
    var box = el('div', { class: 'tel' });
    var btn = el('button', { type: 'button', class: 'cc', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' });
    var mark = el('span', { class: 'flag', 'aria-hidden': 'true' });
    var dial = el('span');
    btn.appendChild(mark);
    btn.appendChild(icon('down'));
    btn.appendChild(dial);
    var input = el('input', { type: 'tel', name: f.key, id: id, inputmode: 'tel', autocomplete: 'tel' });
    if (f.placeholder) input.setAttribute('placeholder', f.placeholder);
    if (f.required) input.setAttribute('aria-required', 'true');
    box.appendChild(btn);
    box.appendChild(input);
    node.appendChild(label);
    node.appendChild(box);

    function set(c) {
      country = c;
      mark.textContent = flag(c.iso);
      dial.textContent = '+' + c.dial;
      btn.setAttribute('aria-label', 'País del teléfono: ' + c.name + ' +' + c.dial);
    }
    set(country);
    input.addEventListener('input', function () {
      var p = parsePhone(input.value, country);
      if (p && p.country !== country) set(p.country);
    });
    // Al salir del campo, el código que ya muestra el selector no se repite en el número (lo suele traer el autocompletado)
    input.addEventListener('change', function () {
      var p = parsePhone(input.value, country);
      if (p && p.national && /^\s*(\+|00)/.test(input.value)) { set(p.country); input.value = p.national; }
    });

    var pop = null;
    function close(focus) {
      if (!pop) return;
      var old = pop;
      pop = null;
      btn.setAttribute('aria-expanded', 'false');
      box.removeChild(old);
      if (focus) focus.focus();
    }
    function open() {
      var mine = el('div', { class: 'pop' });
      pop = mine;
      var find = el('input', { type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': id + '-list', 'aria-label': 'Buscar país o código', placeholder: 'Buscar país o código', autocomplete: 'off' });
      var list = el('ul', { id: id + '-list', role: 'listbox', 'aria-label': 'Países', tabindex: '-1' });
      var none = el('p', { class: 'note', role: 'status' }, 'No encontramos ese país.');
      var shown = [];
      var at = 0;
      function point(n) {
        var rows = list.children;
        if (rows[at]) rows[at].classList.remove('on');
        at = n;
        var row = rows[at];
        [find, list].forEach(function (x) { if (row) x.setAttribute('aria-activedescendant', row.id); else x.removeAttribute('aria-activedescendant'); });
        if (!row) return;
        row.classList.add('on');
        if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
        else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
      }
      function pick(c) {
        // Un número escrito con su código se reescribe sin él: si no, el código viejo volvería a mandar
        var p = parsePhone(input.value, country);
        if (p && /^\s*(\+|00)/.test(input.value)) input.value = p.national;
        set(c);
        close(input);
      }
      function fill() {
        var q = plain(find.value.trim());
        var digits = q.replace(/^\+|\s/g, '');
        shown = BY_NAME.filter(function (c) { return !q || plain(c.name).indexOf(q) >= 0 || c.iso.toLowerCase() === q || (/^\d+$/.test(digits) && c.dial.indexOf(digits) === 0); });
        while (list.firstChild) list.removeChild(list.firstChild);
        shown.forEach(function (c) {
          var row = el('li', { role: 'option', id: id + '-' + c.iso, 'aria-selected': c === country ? 'true' : 'false' });
          row.appendChild(el('span', { class: 'flag', 'aria-hidden': 'true' }, flag(c.iso)));
          row.appendChild(el('span', null, c.name));
          row.appendChild(el('span', null, '+' + c.dial));
          row.addEventListener('click', function () { pick(c); });
          list.appendChild(row);
        });
        none.hidden = shown.length > 0;
        at = 0;
        point(q ? 0 : Math.max(0, shown.indexOf(country)));
      }
      find.addEventListener('input', fill);
      mine.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { ev.stopPropagation(); close(btn); }
        else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[at]) pick(shown[at]); }
        else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          point(Math.max(0, Math.min(shown.length - 1, at + (ev.key === 'ArrowDown' ? 1 : -1))));
        }
      });
      mine.appendChild(find);
      mine.appendChild(list);
      mine.appendChild(none);
      box.appendChild(mine);
      btn.setAttribute('aria-expanded', 'true');
      fill();
      // En un teléfono el teclado taparía la lista: se abre solo si la persona toca el buscador
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? list : find).focus();
    }
    btn.addEventListener('click', function () { if (pop) close(btn); else open(); });
    // Tocar fuera o salir con el tabulador la cierra. Un toque dentro puede no dar foco a nada: ese no cuenta
    box.addEventListener('focusout', function (ev) { if (pop && ev.relatedTarget && !box.contains(ev.relatedTarget)) close(null); });
    document.addEventListener('pointerdown', function (ev) { if (pop && ev.composedPath().indexOf(box) < 0) close(null); });

    return {
      node: node,
      input: input,
      read: function () {
        var raw = input.value.trim();
        var p = raw && parsePhone(raw, country);
        return p && p.national ? '+' + p.country.dial + p.national : raw;
      }
    };
  }

  function safe(url) { return typeof url === 'string' && url.indexOf('https://') === 0 ? url : null; }
  function announce(name, detail) {
    try { window.dispatchEvent(new CustomEvent(name, { detail: detail })); } catch (e) { /* sin CustomEvent */ }
    if (!inFrame) return;
    var msg = { type: name };
    for (var k in detail) msg[k] = detail[k];
    try { window.parent.postMessage(msg, '*'); } catch (e) { /* sin padre */ }
  }
  function icon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    var set = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    for (var k in set) svg.setAttribute(k, set[k]);
    ICONS[name].forEach(function (d) { var p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); svg.appendChild(p); });
    return svg;
  }
  function aboutPanel(def, agenda) {
    var node = el('div', { class: 'wrap' });
    var cols = el('div', { class: 'cols' });
    var side = el('div', { class: 'about' });
    var stage = el('div', { class: 'main' });
    var meta = el('div', { class: 'meta' });
    if (def.heading) side.appendChild(el('h2', null, def.heading));
    if (agenda) {
      var list = el('ul', { class: 'meta' });
      var row = function (name, text) {
        var li = el('li');
        li.appendChild(icon(name));
        li.appendChild(el('span', null, text));
        list.appendChild(li);
      };
      row('clock', agenda.duration_minutes + ' minutos');
      if (HOW[agenda.modality]) row(agenda.modality, HOW[agenda.modality]);
      meta.appendChild(list);
      side.appendChild(meta);
    }
    if (def.intro) side.appendChild(rich(def.intro));
    cols.appendChild(side);
    cols.appendChild(stage);
    node.appendChild(cols);
    return { node: node, stage: stage, meta: meta };
  }
  // Texto con marcas simples, armado con nodos: párrafos, viñetas, negrita y enlaces https
  function rich(text) {
    var out = el('div', { class: 'text' });
    var list = null;
    var para = null;
    String(text).split(/\r?\n/).forEach(function (raw) {
      var line = raw.trim();
      var item = /^[-•*]\s+(.+)$/.exec(line);
      if (item) {
        para = null;
        if (!list) { list = el('ul'); out.appendChild(list); }
        list.appendChild(inline(el('li'), item[1]));
        return;
      }
      list = null;
      if (!line) { para = null; return; }
      if (para) para.appendChild(el('br'));
      else { para = el('p'); out.appendChild(para); }
      inline(para, line);
    });
    return out;
  }
  function inline(node, text) {
    var mark = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)|https:\/\/[^\s]*[^\s.,;:!?)]/g;
    var from = 0;
    var m;
    while ((m = mark.exec(text)) !== null) {
      if (m.index > from) node.appendChild(document.createTextNode(text.slice(from, m.index)));
      if (m[1]) node.appendChild(inline(el('strong'), m[1]));
      else node.appendChild(el('a', { href: m[3] || m[0], target: '_blank', rel: 'noopener noreferrer' }, m[2] || m[0]));
      from = m.index + m[0].length;
    }
    if (from < text.length) node.appendChild(document.createTextNode(text.slice(from)));
    return node;
  }
  function stepLine(n, title) {
    var p = el('p', { class: 'step', tabindex: '-1' }, 'Paso ' + n + ' de 2');
    p.appendChild(el('b', null, title));
    return p;
  }

  // Las horas llegan como instantes: se muestran en la zona de la empresa (la de la cita) y, si la persona está en otra, también en la suya
  function fmt(options, zone) {
    var o = {};
    for (var k in options) o[k] = options[k];
    if (zone) o.timeZone = zone;
    return new Intl.DateTimeFormat('es', o);
  }
  function hourText(iso, zone) { return fmt(HOUR, zone).format(new Date(iso)); }
  function whenText(iso, zone) { return fmt(DAY, zone).format(new Date(iso)) + ', ' + hourText(iso, zone); }
  function rangeText(iso, agenda) { return whenText(iso, agenda.timezone) + ' a ' + hourText(new Date(new Date(iso).getTime() + agenda.duration_minutes * 60000).toISOString(), agenda.timezone); }
  function zoneText(iso, zone) {
    var text = 'Hora de ' + String(zone).split('/').pop().replace(/_/g, ' ');
    var mine = iso ? whenText(iso) : '';
    return iso && mine !== whenText(iso, zone) ? text + '. En tu zona horaria: ' + mine + '.' : text;
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  // Los días 'AAAA-MM-DD' se manejan en UTC: son fechas del calendario, no instantes
  function utc(day) { return new Date(day + 'T00:00:00Z'); }
  function monthOf(day) { return day.slice(0, 7); }
  function addMonth(month, by) {
    var d = utc(month + '-01');
    d.setUTCMonth(d.getUTCMonth() + by);
    return d.toISOString().slice(0, 7);
  }
  function daysIn(month) { return new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate(); }

  // Horas de ejemplo para la vista previa del editor: los próximos días, con el horario propio del formulario o, sin él, de lunes a viernes
  function minutesOf(text) { var p = String(text).split(':'); return Number(p[0]) * 60 + Number(p[1]); }
  function sampleSlots(agenda) {
    var out = [];
    var now = new Date();
    var step = Math.max(30, agenda.duration_minutes || 30);
    for (var i = 1; out.length < 12 && i < 60; i++) {
      var d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i));
      var starts = [];
      if (agenda.days) {
        (agenda.days[['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()]] || []).forEach(function (t) {
          for (var at = minutesOf(t[0]); at + agenda.duration_minutes <= minutesOf(t[1]) && starts.length < 48; at += step) starts.push(at);
        });
      } else if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) starts = [540, 600, 660, 900, 960];
      if (!starts.length) continue;
      var shift = 0;
      fmt({ hour: 'numeric', hourCycle: 'h23' }, agenda.timezone).formatToParts(new Date(d.getTime() + 43200000)).forEach(function (p) { if (p.type === 'hour') shift = 12 - Number(p.value); });
      out.push({ date: d.toISOString().slice(0, 10), slots: starts.map(function (at) { return new Date(d.getTime() + (at + shift * 60) * 60000).toISOString(); }) });
    }
    return Promise.resolve({ ok: true, status: 200, body: { timezone: agenda.timezone, days: out, next_from: null } });
  }

  function picker(agenda, design, step, onPick, titled) {
    var node = el('section', { class: 'cal', 'aria-label': 'Elige el día y la hora' });
    node.hidden = true;
    var title = stepLine(step, 'Elige el día y la hora');
    var info = el('p', { class: 'note' }, agenda.type_name + ' · ' + agenda.duration_minutes + ' minutos');
    // El encabezado ya dice qué cita es y cuánto dura
    info.hidden = titled;
    var warn = el('div', { class: 'bad', role: 'alert' });
    warn.hidden = true;
    var body = el('div', { class: 'cal' });
    var status = el('p', { class: 'note', role: 'status' });
    var go = el('button', { type: 'button' });
    paint(go, design);
    [title, info, warn, body, status, go].forEach(function (n) { node.appendChild(n); });

    var days = {};
    // Desde dónde seguir pidiendo: '' = todavía no se pidió nada; null = no hay más
    var next = '';
    var month = null;
    var day = null;
    var hour = null;
    var failed = false;
    var working = false;
    var round = 0;

    function known() { return Object.keys(days).sort(); }
    function say(msg) { warn.textContent = msg || ''; warn.hidden = !msg; }
    // Pide horas hasta cubrir el mes que se mira (cada respuesta trae un par de semanas)
    function load(mine) {
      if (mine !== round) return;
      failed = false;
      var need = next === '' || (next !== null && (month === null || monthOf(next) <= month));
      if (!need) { working = false; draw(); return; }
      working = true;
      draw();
      (preview ? sampleSlots(agenda) : request('/slots' + (next ? '?from=' + next : ''))).then(function (res) {
        if (mine !== round) return;
        if (!res.ok || !res.body) throw new Error('sin horas');
        (res.body.days || []).forEach(function (d) { if (d.slots.length) days[d.date] = d.slots; });
        next = res.body.next_from || null;
        if (month === null && known().length) month = monthOf(known()[0]);
        load(mine);
      }).catch(function () {
        if (mine !== round) return;
        working = false;
        failed = true;
        draw();
      });
    }
    function move(by) {
      month = addMonth(month, by);
      day = null;
      hour = null;
      load(++round);
    }
    function clean(n) { while (n.firstChild) n.removeChild(n.firstChild); }
    function pressed(b, on) {
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) paint(b, { button_color: design.button_color });
    }

    function draw(focusOn) {
      clean(body);
      var all = known();
      if (month !== null) {
        var head = el('div', { class: 'head' });
        var back = el('button', { type: 'button', class: 'nav', 'aria-label': 'Mes anterior' }, '‹');
        back.disabled = working || !all.length || monthOf(all[0]) >= month;
        back.addEventListener('click', function () { move(-1); });
        var fwd = el('button', { type: 'button', class: 'nav', 'aria-label': 'Mes siguiente' }, '›');
        fwd.disabled = working || (next === null && (!all.length || monthOf(all[all.length - 1]) <= month));
        fwd.addEventListener('click', function () { move(1); });
        head.appendChild(back);
        head.appendChild(el('span', { 'aria-live': 'polite' }, fmt({ month: 'long', year: 'numeric' }, 'UTC').format(utc(month + '-01'))));
        head.appendChild(fwd);
        body.appendChild(head);
        var grid = el('div', { class: 'grid' });
        ['lu', 'ma', 'mi', 'ju', 'vi', 'sá', 'do'].forEach(function (w) { grid.appendChild(el('span', { class: 'wd', 'aria-hidden': 'true' }, w)); });
        for (var gap = (utc(month + '-01').getUTCDay() + 6) % 7; gap > 0; gap--) grid.appendChild(el('span', { 'aria-hidden': 'true' }));
        for (var n = 1; n <= daysIn(month); n++) grid.appendChild(dayButton(month + '-' + pad(n), n));
        body.appendChild(grid);
        if (day) {
          body.appendChild(el('p', { class: 'dayname' }, fmt(DAY, 'UTC').format(utc(day))));
          var list = el('div', { class: 'hours', role: 'group', 'aria-label': 'Horas libres' });
          days[day].forEach(function (iso) { list.appendChild(hourButton(iso)); });
          body.appendChild(list);
          body.appendChild(el('p', { class: 'note' }, zoneText(hour, agenda.timezone)));
        }
      }
      status.textContent = working ? 'Buscando horas libres…' : failed ? 'No pudimos cargar las horas libres.' : month === null ? 'No hay horas libres por ahora. Te escribiremos para coordinar.' : day ? '' : all.some(function (d) { return monthOf(d) === month; }) ? 'Toca un día para ver sus horas.' : 'No hay horas libres este mes.';
      status.hidden = !status.textContent;
      go.hidden = working || (month !== null && !failed && !day);
      go.textContent = failed ? 'Reintentar' : month === null ? 'Continuar' : label;
      go.disabled = !failed && month !== null && !hour;
      if (focusOn) { var f = body.querySelector('[data-at="' + focusOn + '"]'); if (f) f.focus(); }
    }
    function dayButton(date, n) {
      var b = el('button', { type: 'button', class: 'day', 'data-at': date, 'aria-label': fmt(DAY, 'UTC').format(utc(date)) }, String(n));
      if (!days[date]) { b.disabled = true; return b; }
      pressed(b, date === day);
      b.addEventListener('click', function () { day = date; hour = null; say(''); draw(date); });
      return b;
    }
    function hourButton(iso) {
      var b = el('button', { type: 'button', class: 'hour', 'data-at': iso }, hourText(iso, agenda.timezone));
      pressed(b, iso === hour);
      b.addEventListener('click', function () { hour = iso; say(''); draw(iso); });
      return b;
    }
    var label = 'Agendar';
    go.addEventListener('click', function () {
      if (failed) { load(++round); return; }
      if (month === null) onPick(null);
      else if (hour) onPick(hour);
    });
    function restart() {
      days = {};
      next = '';
      month = null;
      day = null;
      hour = null;
      load(++round);
    }
    return {
      node: node,
      say: say,
      empty: function () { return next === null && month === null; },
      busy: function (on) {
        var all = node.querySelectorAll('button');
        for (var i = 0; i < all.length; i++) all[i].disabled = on;
        if (!on) { draw(); return; }
        status.textContent = 'Agendando…';
        status.hidden = false;
      },
      reload: function (msg) { say(msg); restart(); },
      show: function (text, note) {
        var hidden = node.hidden;
        label = text;
        say(note);
        node.hidden = false;
        if (next === '' && !working) restart(); else draw();
        if (hidden && step === 2 && !preview) title.focus();
      }
    };
  }

  // El botón que eligió la empresa. Por propiedades de estilo (no por texto CSS): un valor raro se ignora y no choca con la política de contenido de la página
  function paint(button, design) {
    var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(design.button_color || '');
    if (m) {
      button.style.backgroundColor = m[0];
      var lum = 0;
      var weight = [0.2126, 0.7152, 0.0722];
      for (var i = 0; i < 3; i++) {
        var c = parseInt(m[i + 1], 16) / 255;
        lum += weight[i] * (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
      }
      // El texto que mejor se lee sobre ese color (contraste WCAG)
      button.style.color = 1.05 / (lum + 0.05) >= (lum + 0.05) / 0.0619 ? '#ffffff' : '#1c1b29';
    }
    if (design.button_shape === 'square') button.style.borderRadius = '0px';
    else if (design.button_shape === 'pill') button.style.borderRadius = '999px';
  }

  function loadTurnstile(cb, fail) {
    if (window.turnstile) { cb(); return; }
    var id = 'salesmart-turnstile';
    var s = document.getElementById(id);
    var fresh = !s;
    if (fresh) {
      s = document.createElement('script');
      s.id = id;
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
    }
    s.addEventListener('load', cb);
    // El que falló se quita: así otro formulario de la página, o una recarga, puede volver a pedirlo
    s.addEventListener('error', function () { if (s.parentNode) s.parentNode.removeChild(s); fail(); });
    if (fresh) document.head.appendChild(s);
  }
})();
`;
