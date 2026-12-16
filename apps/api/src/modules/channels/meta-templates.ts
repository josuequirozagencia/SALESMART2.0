import type { CreatedTemplate, NewTemplate, NormalizedTemplate, TemplateButton, TemplateButtonType, TemplateCategory, TemplateHeaderFormat, TemplateSendComponent, TemplateStatus } from './whatsapp.port';

/** Nombre de una plantilla en Meta: minúsculas, dígitos y guion bajo. */
const NAME_RE = /^[a-z0-9_]{1,512}$/;
/** Idioma: `es`, `es_MX`, `pt_BR`… */
const LANG_RE = /^[a-z]{2,3}(_[A-Za-z]{2,4})?$/;
const MAX_TEXT = 2000;

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown, max = MAX_TEXT): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, max) : null);

const STATUS: Readonly<Record<string, TemplateStatus>> = { APPROVED: 'approved', PENDING: 'pending', IN_APPEAL: 'pending', REJECTED: 'rejected', PAUSED: 'paused', DISABLED: 'disabled' };
const CATEGORY: Readonly<Record<string, TemplateCategory>> = { MARKETING: 'marketing', UTILITY: 'utility', AUTHENTICATION: 'authentication' };
const HEADER: Readonly<Record<string, TemplateHeaderFormat>> = { TEXT: 'text', IMAGE: 'image', VIDEO: 'video', DOCUMENT: 'document', LOCATION: 'location' };
const BUTTON: Readonly<Record<string, TemplateButtonType>> = { QUICK_REPLY: 'quick_reply', PHONE_NUMBER: 'phone', URL: 'url', REQUEST_CONTACT_INFO: 'request_contact' };
/** El texto fijo del botón «Compartir contacto»: Meta no deja escribir uno propio. */
export const REQUEST_CONTACT_LABEL = 'Compartir contacto';

/**
 * Ejemplos que Meta exige al crear la plantilla, uno por variable. Posicionales: `body_text: [["Ana", "mañana"]]` o `header_text: ["Ana"]` (la variable `{{n}}` toma el
 * n-ésimo); con nombre: `*_named_params: [{ param_name, example }]`.
 */
function examplesOf(example: unknown, kind: 'body' | 'header'): Record<string, string> {
  const ex = obj(example);
  const out: Record<string, string> = {};
  if (!ex) return out;
  const named = ex[`${kind}_text_named_params`];
  if (Array.isArray(named)) {
    for (const p of named) {
      const o = obj(p);
      const k = str(o?.['param_name'], 100);
      const v = str(o?.['example'], 200);
      if (k && v) out[k] = v;
    }
    return out;
  }
  const positional = ex[`${kind}_text`];
  const list = kind === 'body' ? (Array.isArray(positional) && Array.isArray(positional[0]) ? (positional[0] as unknown[]) : []) : Array.isArray(positional) ? (positional as unknown[]) : [];
  list.forEach((v, i) => {
    const s = str(v, 200);
    if (s) out[String(i + 1)] = s;
  });
  return out;
}

/**
 * La dirección del archivo de ejemplo de un encabezado con imagen, video o documento (`example.header_handle`; enmienda ADR-86): antes de aprobarse, Meta devuelve el handle opaco de la
 * subida (`"4::aW..."`), pero una vez aprobada, al CONSULTAR la plantilla, la Graph API la cambia por una URL directa y descargable (confirmado en su documentación). Solo se reconoce una
 * dirección https de verdad; el handle opaco se ignora (no es una dirección a la que se pueda volver).
 */
function mediaExampleUrlOf(example: unknown): string | null {
  const handle = obj(example)?.['header_handle'];
  const first = Array.isArray(handle) ? handle[0] : undefined;
  if (typeof first !== 'string' || first.length > 2000) return null;
  try {
    return new URL(first).protocol === 'https:' ? first : null;
  } catch {
    return null;
  }
}

/**
 * Traduce una plantilla tal como la devuelve la Graph API a la forma normalizada del núcleo. Una entrada sin identificador, nombre o idioma válidos se descarta
 * (`null`): no se puede enviar ni identificar. Lo que no se entiende queda anotado en `unsupported` en vez de perderse.
 */
export function normalizeMetaTemplate(raw: unknown): NormalizedTemplate | null {
  const t = obj(raw);
  if (!t) return null;
  const externalId = typeof t['id'] === 'number' ? String(t['id']) : str(t['id'], 100);
  const name = str(t['name'], 512);
  const language = str(t['language'], 20);
  if (!externalId || !name || !language || !NAME_RE.test(name) || !LANG_RE.test(language)) return null;

  let header: NormalizedTemplate['header'] = null;
  let body: NormalizedTemplate['body'] = null;
  let footer: string | null = null;
  const buttons: TemplateButton[] = [];
  const unsupported: string[] = [];
  for (const c of Array.isArray(t['components']) ? t['components'] : []) {
    const comp = obj(c);
    const type = str(comp?.['type'], 50)?.toUpperCase();
    if (!comp || !type) continue;
    if (type === 'HEADER') {
      const format = HEADER[str(comp['format'], 20)?.toUpperCase() ?? ''] ?? 'other';
      header = { format, text: format === 'text' ? str(comp['text']) : null, examples: examplesOf(comp['example'], 'header'), mediaExampleUrl: format !== 'text' ? mediaExampleUrlOf(comp['example']) : null };
    } else if (type === 'BODY') {
      body = { text: str(comp['text']) ?? '', examples: examplesOf(comp['example'], 'body') };
    } else if (type === 'FOOTER') {
      footer = str(comp['text']);
    } else if (type === 'BUTTONS') {
      for (const b of Array.isArray(comp['buttons']) ? comp['buttons'] : []) {
        const btn = obj(b);
        if (!btn) continue;
        const btnType = BUTTON[str(btn['type'], 30)?.toUpperCase() ?? ''] ?? 'other';
        buttons.push({ type: btnType, text: btnType === 'request_contact' ? REQUEST_CONTACT_LABEL : (str(btn['text'], 100) ?? ''), url: str(btn['url'], 2000), phone: str(btn['phone_number'], 30) });
      }
    } else {
      unsupported.push(type.toLowerCase());
    }
  }
  return {
    externalId,
    name,
    language,
    category: CATEGORY[str(t['category'], 30)?.toUpperCase() ?? ''] ?? 'other',
    status: STATUS[str(t['status'], 30)?.toUpperCase() ?? ''] ?? 'other',
    parameterFormat: str(t['parameter_format'], 20)?.toUpperCase() === 'NAMED' ? 'named' : 'positional',
    header,
    body,
    footer,
    buttons,
    unsupported,
    rejectedReason: str(t['rejected_reason'], 300),
  };
}

/**
 * Los componentes para CREAR una plantilla, con los ejemplos que Meta exige. La Graph API escribe los tipos en mayúsculas; Zernio los documenta en minúsculas.
 */
export function createComponents(t: NewTemplate, casing: 'upper' | 'lower'): Array<Record<string, unknown>> {
  const k = (v: string): string => (casing === 'upper' ? v.toUpperCase() : v);
  const out: Array<Record<string, unknown>> = [];
  if (t.header) out.push({ type: k('header'), format: k('text'), text: t.header.text, ...(t.header.example !== null ? { example: { header_text: [t.header.example] } } : {}) });
  out.push({ type: k('body'), text: t.body.text, ...(t.body.examples.length > 0 ? { example: { body_text: [[...t.body.examples]] } } : {}) });
  if (t.footer !== null) out.push({ type: k('footer'), text: t.footer });
  if (t.buttons.length > 0) {
    out.push({
      type: k('buttons'),
      buttons: t.buttons.map((b) => (b.type === 'url' ? { type: k('url'), text: b.text, url: b.url } : b.type === 'phone' ? { type: k('phone_number'), text: b.text, phone_number: b.phone } : b.type === 'request_contact' ? { type: k('request_contact_info') } : { type: k('quick_reply'), text: b.text })),
    });
  }
  return out;
}

/** Los componentes de un ENVÍO de plantilla en la forma de la Cloud API (la usan el adaptador de Meta y el de Zernio, que la reenvía tal cual). */
export function sendComponents(components: readonly TemplateSendComponent[]): Array<Record<string, unknown>> {
  return components.map((c) => ({
    type: c.type,
    ...(c.subType !== null ? { sub_type: c.subType, index: String(c.index ?? 0) } : {}),
    parameters: c.parameters.map((p) => ({ type: 'text', text: p.text, ...(p.name !== null ? { parameter_name: p.name } : {}) })),
  }));
}

/** Lo que el proveedor dice de una plantilla recién creada; sin identificador válido, `null`. Un estado o categoría que no vienen quedan «en revisión» y como se pidió. */
export function createdTemplate(raw: unknown, requested: NewTemplate['category']): CreatedTemplate | null {
  const t = obj(raw);
  const externalId = typeof t?.['id'] === 'number' ? String(t['id']) : str(t?.['id'], 100);
  if (!externalId) return null;
  return {
    externalId,
    status: STATUS[str(t?.['status'], 30)?.toUpperCase() ?? ''] ?? 'pending',
    category: CATEGORY[str(t?.['category'], 30)?.toUpperCase() ?? ''] ?? requested,
  };
}

/** La explicación de Meta de por qué no aceptó una plantilla, para quien la escribió: una línea, sin caracteres de control y acotada. */
export function providerReason(error: unknown): string | null {
  const e = obj(error);
  const text = str(e?.['error_user_msg'], 600) ?? str(e?.['error_user_title'], 600) ?? str(e?.['message'], 600);
  const clean = text?.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 300);
  return clean ? clean : null;
}

/** Las variables (`{{1}}`, `{{nombre}}`) de un texto de plantilla. */
export const keysInTemplate = (text: unknown): string[] => (typeof text === 'string' ? [...text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]!) : []);
