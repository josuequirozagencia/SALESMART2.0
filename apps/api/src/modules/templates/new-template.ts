import { REQUEST_CONTACT_LABEL, type NewTemplate, type NormalizedTemplate } from '../channels';
import { keysIn } from './template-model';
import type { CreateTemplateDto } from './templates.dto';

/**
 * Las reglas de una plantilla nueva (ADR-82, 82.4a), antes de mandarla a Meta: lo que casi siempre rechaza se explica aquí, campo por campo. Función PURA. Es la primera versión: solo
 * texto (encabezado, cuerpo y pie), variables con número y hasta tres botones; Meta sigue teniendo la última palabra.
 */

export const TEMPLATE_LIMITS = { name: 512, header: 60, body: 1024, footer: 60, button: 25, buttons: 3, example: 200, url: 2000 } as const;

export interface FieldError {
  path: string;
  message: string;
}

const NAME_RE = /^[a-z][a-z0-9_]*$/;
const PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
const BRACES = /\{\{|\}\}/;
/** Una variable bien escrita: `{{1}}`, `{{2}}`… */
const NUMBERED = /\{\{\s*([1-9][0-9]?)\s*\}\}/g;

/** Saltos de línea, tabulaciones y otros caracteres de control (en el cuerpo los saltos de línea sí valen). */
const oneLine = (s: string): boolean => !/\p{Cc}/u.test(s);

function checkLine(path: string, text: string, max: number, errors: FieldError[]): void {
  if (!oneLine(text)) errors.push({ path, message: 'Escríbelo en una sola línea' });
  else if (text.length > max) errors.push({ path, message: `Usa como máximo ${max} caracteres` });
}

function checkExample(path: string, value: string | undefined, errors: FieldError[]): string {
  const v = (value ?? '').trim();
  if (v === '') errors.push({ path, message: 'Escribe un ejemplo (Meta lo exige para revisar la plantilla)' });
  else if (!oneLine(v) || BRACES.test(v)) errors.push({ path, message: 'El ejemplo va en una sola línea y sin llaves' });
  else if (v.length > TEMPLATE_LIMITS.example) errors.push({ path, message: `Usa como máximo ${TEMPLATE_LIMITS.example} caracteres` });
  return v;
}

/** Las variables de un texto deben ser `{{1}}`, `{{2}}`… seguidas y sin llaves sueltas. Devuelve cuántas hay (o `null` si algo está mal). */
function countVariables(path: string, text: string, errors: FieldError[]): number | null {
  const numbers = [...new Set([...text.matchAll(NUMBERED)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  if (BRACES.test(text.replace(NUMBERED, ''))) {
    errors.push({ path, message: 'Escribe las variables con número: {{1}}, {{2}}…' });
    return null;
  }
  if (numbers.some((n, i) => n !== i + 1)) {
    errors.push({ path, message: 'Numera las variables seguidas desde {{1}}, sin saltarte ninguna' });
    return null;
  }
  return numbers.length;
}

export function validateNewTemplate(dto: CreateTemplateDto): { ok: true; value: NewTemplate } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];

  const name = dto.name.trim();
  if (!NAME_RE.test(name) || name.length > TEMPLATE_LIMITS.name) errors.push({ path: 'name', message: 'Usa minúsculas, números y guion bajo, empezando por una letra (por ejemplo, recordatorio_cita)' });

  let header: NewTemplate['header'] = null;
  const headerText = dto.header?.text.trim() ?? '';
  if (headerText !== '') {
    checkLine('header.text', headerText, TEMPLATE_LIMITS.header, errors);
    const n = countVariables('header.text', headerText, errors);
    if (n !== null && n > 1) errors.push({ path: 'header.text', message: 'El encabezado admite una sola variable: {{1}}' });
    header = { text: headerText, example: n === 1 ? checkExample('header.example', dto.header?.example, errors) : null };
  }

  const bodyText = dto.body.text.replace(/\r\n?/g, '\n').trim();
  const examples: string[] = [];
  if (bodyText === '') errors.push({ path: 'body.text', message: 'Escribe el mensaje' });
  else if (bodyText.length > TEMPLATE_LIMITS.body) errors.push({ path: 'body.text', message: `Usa como máximo ${TEMPLATE_LIMITS.body} caracteres` });
  else if (/[^\P{Cc}\n]/u.test(bodyText)) errors.push({ path: 'body.text', message: 'Quita las tabulaciones y otros caracteres no permitidos' });
  else if (/\n{3,}/.test(bodyText) || / {4,}/.test(bodyText)) errors.push({ path: 'body.text', message: 'No dejes más de una línea en blanco ni más de 3 espacios seguidos' });
  else {
    const n = countVariables('body.text', bodyText, errors);
    if (n !== null && n > 0) {
      if (/^\{\{/.test(bodyText) || /\}\}$/.test(bodyText)) errors.push({ path: 'body.text', message: 'Meta no admite que el mensaje empiece ni termine con una variable: agrega texto antes o después' });
      for (let i = 0; i < n; i++) examples.push(checkExample(`body.examples.${i}`, dto.body.examples[i], errors));
    }
  }

  const footerText = dto.footer?.trim() ?? '';
  if (footerText !== '') {
    checkLine('footer', footerText, TEMPLATE_LIMITS.footer, errors);
    if (BRACES.test(footerText)) errors.push({ path: 'footer', message: 'El pie no admite variables' });
  }

  const buttons: NewTemplate['buttons'][number][] = [];
  if (dto.buttons.length > TEMPLATE_LIMITS.buttons) errors.push({ path: 'buttons', message: `Usa como máximo ${TEMPLATE_LIMITS.buttons} botones` });
  const quickTexts = new Set<string>();
  let phones = 0;
  let contactRequests = 0;
  dto.buttons.forEach((b, i) => {
    // «Compartir contacto» (ADR-81, 81.3): el botón oficial de Meta, con texto fijo y sin valores: no se valida ni admite texto propio
    if (b.type === 'request_contact') {
      if ((contactRequests += 1) > 1) errors.push({ path: `buttons.${i}.type`, message: 'Solo puede haber un botón «Compartir contacto»' });
      buttons.push({ type: 'request_contact', text: REQUEST_CONTACT_LABEL, url: null, phone: null });
      return;
    }
    const text = b.text.trim();
    if (text === '') errors.push({ path: `buttons.${i}.text`, message: 'Escribe el texto del botón' });
    else {
      checkLine(`buttons.${i}.text`, text, TEMPLATE_LIMITS.button, errors);
      if (BRACES.test(text)) errors.push({ path: `buttons.${i}.text`, message: 'El botón no admite variables' });
    }
    if (b.type === 'quick_reply') {
      if (quickTexts.has(text.toLowerCase())) errors.push({ path: `buttons.${i}.text`, message: 'No repitas el texto de dos respuestas' });
      quickTexts.add(text.toLowerCase());
      buttons.push({ type: 'quick_reply', text, url: null, phone: null });
    } else if (b.type === 'url') {
      const url = b.url?.trim() ?? '';
      if (!isHttps(url) || url.length > TEMPLATE_LIMITS.url || BRACES.test(url) || /\s/.test(url)) errors.push({ path: `buttons.${i}.url`, message: 'Escribe una dirección completa que empiece por https:// y sin variables' });
      buttons.push({ type: 'url', text, url, phone: null });
    } else {
      const phone = (b.phone ?? '').replace(/[\s()-]/g, '');
      if (!PHONE_RE.test(phone)) errors.push({ path: `buttons.${i}.phone`, message: 'Escribe el teléfono con el código del país, por ejemplo +593987654321' });
      if ((phones += 1) > 1) errors.push({ path: `buttons.${i}.type`, message: 'Solo puede haber un botón de llamada' });
      buttons.push({ type: 'phone', text, url: null, phone });
    }
  });
  // Meta no admite respuestas rápidas intercaladas con los demás botones: las respuestas van primero
  buttons.sort((a, b) => Number(a.type !== 'quick_reply') - Number(b.type !== 'quick_reply'));

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { name, language: dto.language, category: dto.category, header, body: { text: bodyText, examples }, footer: footerText === '' ? null : footerText, buttons } };
}

/** La plantilla recién creada como la entiende el núcleo, para guardarla de inmediato (la siguiente sincronización la deja como la tenga Meta). */
export function pendingTemplate(t: NewTemplate, created: { externalId: string; status: NormalizedTemplate['status']; category: NormalizedTemplate['category'] }): NormalizedTemplate {
  return {
    externalId: created.externalId,
    name: t.name,
    language: t.language,
    category: created.category,
    status: created.status,
    parameterFormat: 'positional',
    header: t.header ? { format: 'text', text: t.header.text, examples: t.header.example !== null ? { [keysIn(t.header.text)[0] ?? '1']: t.header.example } : {}, mediaExampleUrl: null } : null,
    body: { text: t.body.text, examples: Object.fromEntries(t.body.examples.map((v, i) => [String(i + 1), v])) },
    footer: t.footer,
    buttons: t.buttons.map((b) => ({ type: b.type, text: b.text, url: b.url, phone: b.phone })),
    unsupported: [],
    rejectedReason: null,
  };
}

function isHttps(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.');
  } catch {
    return false;
  }
}
