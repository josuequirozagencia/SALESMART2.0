import { BSUID_RE } from './bsuid';
import { parseMetaWebhook, verifyMetaSignature, wrapMetaValue } from './meta-webhook';
import { WhatsAppProviderError, type CreatedTemplate, type NewTemplate, type RequestContactInfoInput, type SendReactionInput, type DownloadedMedia, type MediaKind, type SendMediaInput, type NormalizedTemplate, type NumberInfo, type ParsedWebhook, type SendTemplateInput, type SendTextInput, type SentMessage, type TemplateSendComponent, type WhatsAppCredentials, type WhatsAppErrorCode, type WhatsAppProvider, type MetaAppCredentials, type MetaAppInfo } from './whatsapp.port';

/** Token que el fake da por válido (solo desarrollo y pruebas; la configuración prohíbe el fake en producción). */
export const FAKE_WHATSAPP_TOKEN = 'fake-valid-token';
/** Un App Secret que empieza por esto es «el de la app» en el fake (ADR-80): así cada empresa de prueba puede tener el suyo. */
export const FAKE_APP_SECRET = 'fake-app-secret-ok';
/** Un número cuyo id empieza por esto «no existe» en el fake. */
export const FAKE_UNKNOWN_PREFIX = '00000';
/** Con este id el fake simula que Meta no responde. */
export const FAKE_UNAVAILABLE_ID = '99999999';

/** La dirección de ejemplo que el fake da para `catalogo_imagen` (enmienda ADR-86): registrarla en `media` antes de sincronizar simula que Meta ya tiene el archivo de ejemplo. */
export const FAKE_TEMPLATE_MEDIA_EXAMPLE_URL = 'https://scontent.whatsapp.net/v/t61.example/catalogo_imagen';

/** Con estas marcas al inicio del texto el fake simula un fallo del proveedor en el envío (solo desarrollo y pruebas). */
export const FAKE_SEND_FAILURES: Readonly<Record<string, [WhatsAppErrorCode, string]>> = {
  '[fallar:caida]': ['unavailable', 'El proveedor no responde'],
  '[fallar:limite]': ['rate_limited', 'El proveedor limitó los envíos por ahora'],
  '[fallar:ventana]': ['window_closed', 'Pasaron más de 24 horas desde el último mensaje del cliente: solo se admite una plantilla aprobada'],
  '[fallar:numero]': ['recipient_invalid', 'El proveedor no pudo entregar el mensaje a ese número'],
  '[fallar:rechazo]': ['rejected', 'El proveedor rechazó el mensaje'],
};

/** Un mensaje que el fake «envió». Si fue una plantilla, `text` es `[plantilla] nombre` y `template` trae lo enviado. */
export interface FakeSent {
  readonly phoneNumberId: string;
  readonly to: string;
  readonly text: string;
  readonly externalId: string;
  /** Si fue una respuesta citada (v13 S3.3): el mensaje citado. */
  readonly replyTo?: { readonly externalId: string; readonly fromMe: boolean; readonly text: string | null };
  readonly template?: { readonly name: string; readonly language: string; readonly components: readonly TemplateSendComponent[]; /** El archivo del encabezado, si la plantilla lo llevó (ADR-86). */ readonly headerMedia?: { readonly kind: MediaKind; readonly mimeType: string; readonly size: number; readonly filename: string | null; readonly bytes: Buffer } };
  /** Si fue un archivo: de qué tipo, cuánto pesó, su nombre y su pie. `text` es `[archivo] <tipo>` (más el pie, si lo hubo). */
  readonly media?: { readonly kind: MediaKind; readonly mimeType: string; readonly size: number; readonly filename: string | null; readonly caption: string | null; readonly bytes: Buffer };
}

/** Destino válido del fake: teléfono en dígitos o BSUID (ADR-81). */
const validFakeTo = (to: string): boolean => /^[0-9]{8,15}$/.test(to) || BSUID_RE.test(to);

const ex = (o: Record<string, string>): Readonly<Record<string, string>> => o;
const base = { parameterFormat: 'positional', footer: null, buttons: [], unsupported: [], rejectedReason: null } as const;

/** Las plantillas de ejemplo del fake: una de cada situación que la interfaz debe manejar (con variables, con botones, con variables con nombre, y las que NO se pueden enviar). */
export const FAKE_TEMPLATES: readonly NormalizedTemplate[] = [
  { ...base, externalId: 'tpl-1', name: 'bienvenida', language: 'es', category: 'utility', status: 'approved', header: null, body: { text: 'Hola, gracias por escribirnos. Aquí estamos para ayudarte.', examples: ex({}) }, footer: 'Barbería Norte' },
  { ...base, externalId: 'tpl-2', name: 'recordatorio_cita', language: 'es', category: 'utility', status: 'approved', header: null, body: { text: 'Hola {{1}}, te recordamos tu cita el {{2}} a las {{3}}.', examples: ex({ '1': 'Ana', '2': 'viernes 24', '3': '10:00' }) }, footer: 'Responde para confirmar', buttons: [{ type: 'quick_reply', text: 'Confirmar', url: null, phone: null }, { type: 'quick_reply', text: 'Reprogramar', url: null, phone: null }] },
  { ...base, externalId: 'tpl-3', name: 'promo_corte', language: 'es', category: 'marketing', status: 'approved', header: { format: 'text', text: 'Promo para {{1}}', examples: ex({ '1': 'Ana' }), mediaExampleUrl: null }, body: { text: 'Este mes tu corte tiene 20% de descuento. Reserva con el código {{1}}.', examples: ex({ '1': 'CORTE20' }) }, buttons: [{ type: 'url', text: 'Reservar', url: 'https://barberia.example/reservar/{{1}}', phone: null }, { type: 'phone', text: 'Llamar', url: null, phone: '+593984217730' }] },
  { ...base, externalId: 'tpl-4', name: 'seguimiento_nombrado', language: 'es', category: 'utility', status: 'approved', parameterFormat: 'named', header: null, body: { text: 'Hola {{nombre}}, ¿pudiste revisar la propuesta de {{servicio}}?', examples: ex({ nombre: 'Ana', servicio: 'corte y barba' }) } },
  // Sin `mediaExampleUrl` a propósito: las pruebas de sincronización automática (enmienda ADR-86) clonan esta plantilla y le ponen una.
  { ...base, externalId: 'tpl-5', name: 'catalogo_imagen', language: 'es', category: 'marketing', status: 'approved', header: { format: 'image', text: null, examples: ex({}), mediaExampleUrl: null }, body: { text: 'Mira nuestro catálogo de este mes.', examples: ex({}) } },
  { ...base, externalId: 'tpl-6', name: 'codigo_acceso', language: 'es', category: 'authentication', status: 'approved', header: null, body: { text: 'Tu código de verificación es {{1}}.', examples: ex({ '1': '123456' }) } },
  { ...base, externalId: 'tpl-7', name: 'en_revision', language: 'es', category: 'utility', status: 'pending', header: null, body: { text: 'Tu pedido {{1}} está en camino.', examples: ex({ '1': '#123' }) } },
  { ...base, externalId: 'tpl-8', name: 'rechazada_ejemplo', language: 'es', category: 'marketing', status: 'rejected', header: null, body: { text: 'Compra ahora con descuento.', examples: ex({}) }, rejectedReason: 'Contenido promocional en una plantilla que no es de marketing' },
  { ...base, externalId: 'tpl-9', name: 'pausada_calidad', language: 'es', category: 'marketing', status: 'paused', header: null, body: { text: 'Hoy tenemos una oferta para ti.', examples: ex({}) } },
  { ...base, externalId: 'tpl-10', name: 'bienvenida', language: 'en_US', category: 'utility', status: 'approved', header: null, body: { text: 'Hello, thanks for writing to us.', examples: ex({}) } },
];

/** Con esta marca en el cuerpo, el simulador rechaza la plantilla como lo haría Meta (también lo usa el simulador de Zernio). */
export const FAKE_TEMPLATE_REFUSED = '[rechazar]';
export function fakeRefusal(existing: readonly NormalizedTemplate[], t: NewTemplate): string | null {
  if (t.body.text.includes(FAKE_TEMPLATE_REFUSED)) return 'El texto de la plantilla no cumple las políticas';
  return existing.some((x) => x.name === t.name && x.language === t.language) ? 'Ya existe contenido en este idioma para esa plantilla' : null;
}
/** La plantilla recién creada tal como la listaría el proveedor: en revisión. */
export function fakeCreated(externalId: string, t: NewTemplate): NormalizedTemplate {
  return {
    ...base,
    externalId,
    name: t.name,
    language: t.language,
    category: t.category,
    status: 'pending',
    header: t.header ? { format: 'text', text: t.header.text, examples: ex(t.header.example !== null ? { '1': t.header.example } : {}), mediaExampleUrl: null } : null,
    body: { text: t.body.text, examples: ex(Object.fromEntries(t.body.examples.map((v, i) => [String(i + 1), v]))) },
    footer: t.footer,
    buttons: t.buttons.map((b) => ({ type: b.type, text: b.text, url: b.url, phone: b.phone })),
  };
}

/** Cuántas variables distintas lleva un texto de plantilla. */
const variablesIn = (text: string | null | undefined): Set<string> => new Set([...(text ?? '').matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]!));

/**
 * WhatsApp de mentira (ADR-50 #9): determinista y sin red. Acepta `FAKE_WHATSAPP_TOKEN`; un número que empieza por `FAKE_UNKNOWN_PREFIX` no existe y
 * `FAKE_UNAVAILABLE_ID` simula una caída del proveedor. Cumple el mismo contract test que el adaptador de Meta.
 */
export class FakeWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'fake' as const;
  readonly calls: Array<{ phoneNumberId: string }> = [];
  /** Todo lo que se «envió» con éxito, en orden (las pruebas lo miran). */
  readonly outbox: FakeSent[] = [];
  /** Las reacciones que se «enviaron» con éxito, en orden. */
  /** Los pedidos de teléfono que el fake «envió» (ADR-81, 81.2). */
  readonly contactRequests: Array<{ phoneNumberId: string; to: string; text: string; externalId: string }> = [];
  readonly reactions: Array<{ phoneNumberId: string; to: string; targetExternalId: string; emoji: string; externalId: string }> = [];
  /** Las plantillas que «tiene» la cuenta de WhatsApp Business (las pruebas las cambian). */
  templates: NormalizedTemplate[] = [...FAKE_TEMPLATES];
  /** Las cuentas (WABA) cuyas plantillas se pidieron. */
  readonly listed: string[] = [];
  /** Los archivos que «tienen» los clientes en el proveedor, por identificador (las pruebas los llenan). */
  readonly media = new Map<string, { bytes: Buffer; mimeType: string | null }>();
  /** Los archivos que se pidieron descargar, en orden. */
  readonly downloaded: string[] = [];
  private counter = 0;

  /** Las apps cuya pareja App ID / App Secret se comprobó, sin guardar el secreto. */
  readonly appChecks: string[] = [];

  describeApp(app: MetaAppCredentials): Promise<MetaAppInfo> {
    this.appChecks.push(app.appId);
    if (app.appId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (!/^[0-9]{5,25}$/.test(app.appId) || app.appId.startsWith(FAKE_UNKNOWN_PREFIX) || !app.appSecret.startsWith(FAKE_APP_SECRET)) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor no aceptó el App ID con ese App Secret'));
    return Promise.resolve({ name: `App de prueba ${app.appId.slice(-4)}` });
  }

  sendText(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTextInput): Promise<SentMessage> {
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    // Mismas validaciones y mismo orden que el adaptador de Meta: destino y texto se revisan antes de «salir a la red»
    if (!validFakeTo(input.to)) return Promise.reject(new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido'));
    if (input.text === '' || input.text.length > 4096) return Promise.reject(new WhatsAppProviderError('rejected', 'El texto no es válido para WhatsApp'));
    if (input.replyTo && (input.replyTo.externalId === '' || input.replyTo.externalId.length > 256)) return Promise.reject(new WhatsAppProviderError('rejected', 'El mensaje citado no es válido para WhatsApp'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró el número de la conexión'));
    const tag = Object.keys(FAKE_SEND_FAILURES).find((k) => input.text.startsWith(k));
    if (tag) {
      const [code, message] = FAKE_SEND_FAILURES[tag]!;
      return Promise.reject(new WhatsAppProviderError(code, message));
    }
    this.counter += 1;
    const externalId = `wamid.FAKE.${this.counter}`;
    this.outbox.push({ phoneNumberId, to: input.to, text: input.text, externalId, ...(input.replyTo ? { replyTo: { ...input.replyTo } } : {}) });
    return Promise.resolve({ externalId });
  }

  requestContactInfo(credentials: WhatsAppCredentials, phoneNumberId: string, input: RequestContactInfoInput): Promise<SentMessage> {
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (!validFakeTo(input.to)) return Promise.reject(new WhatsAppProviderError('recipient_invalid', 'El destino no es válido'));
    if (input.text.trim() === '' || input.text.length > 1024) return Promise.reject(new WhatsAppProviderError('rejected', 'El texto no es válido para WhatsApp'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró el número de la conexión'));
    const tag = Object.keys(FAKE_SEND_FAILURES).find((k) => input.text.startsWith(k));
    if (tag) {
      const [code, message] = FAKE_SEND_FAILURES[tag]!;
      return Promise.reject(new WhatsAppProviderError(code, message));
    }
    this.counter += 1;
    const externalId = `wamid.FAKE.${this.counter}`;
    this.contactRequests.push({ phoneNumberId, to: input.to, text: input.text, externalId });
    return Promise.resolve({ externalId });
  }

  sendReaction(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendReactionInput): Promise<SentMessage> {
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (!validFakeTo(input.to)) return Promise.reject(new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido'));
    if (input.targetExternalId === '' || input.targetExternalId.length > 256 || input.emoji.length > 16) return Promise.reject(new WhatsAppProviderError('rejected', 'La reacción no es válida para WhatsApp'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró el número de la conexión'));
    if (input.targetExternalId.startsWith('[fallar:rechazo]')) return Promise.reject(new WhatsAppProviderError('rejected', 'El proveedor rechazó la reacción'));
    this.counter += 1;
    const externalId = `wamid.FAKE.${this.counter}`;
    this.reactions.push({ phoneNumberId, to: input.to, targetExternalId: input.targetExternalId, emoji: input.emoji, externalId });
    return Promise.resolve({ externalId });
  }

  sendMedia(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendMediaInput): Promise<SentMessage> {
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (!validFakeTo(input.to)) return Promise.reject(new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido'));
    if (input.bytes.length === 0) return Promise.reject(new WhatsAppProviderError('media_rejected', 'El archivo no es válido para WhatsApp'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró el número de la conexión'));
    const caption = input.caption !== null && input.caption !== '' && (input.kind === 'image' || input.kind === 'video' || input.kind === 'document') ? input.caption : null;
    const tag = caption === null ? undefined : Object.keys(FAKE_SEND_FAILURES).find((k) => caption.startsWith(k));
    if (tag) {
      const [code, message] = FAKE_SEND_FAILURES[tag]!;
      return Promise.reject(new WhatsAppProviderError(code, message));
    }
    if (input.bytes.toString('latin1').includes('FAKE-REJECTED-MEDIA')) return Promise.reject(new WhatsAppProviderError('media_rejected', 'El proveedor no aceptó el archivo'));
    this.counter += 1;
    const externalId = `wamid.FAKE.${this.counter}`;
    this.outbox.push({ phoneNumberId, to: input.to, text: `[archivo] ${input.kind}${caption ? ` ${caption}` : ''}`, externalId, media: { kind: input.kind, mimeType: input.mimeType, size: input.bytes.length, filename: input.filename, caption, bytes: Buffer.from(input.bytes) } });
    return Promise.resolve({ externalId });
  }

  downloadMedia(credentials: WhatsAppCredentials, mediaId: string, maxBytes: number): Promise<DownloadedMedia> {
    this.downloaded.push(mediaId);
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (mediaId === 'down') return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    const m = this.media.get(mediaId);
    if (!m) return Promise.reject(new WhatsAppProviderError('media_unavailable', 'El archivo ya no está disponible en el proveedor'));
    if (m.bytes.length > maxBytes) return Promise.reject(new WhatsAppProviderError('media_rejected', 'El archivo pesa más de lo permitido'));
    return Promise.resolve({ bytes: Buffer.from(m.bytes), mimeType: m.mimeType });
  }

  /** Mismo almacén `media` que `downloadMedia` (enmienda ADR-86): una prueba registra ahí la dirección de ejemplo como si fuera un identificador de archivo. */
  downloadTemplateHeaderExample(credentials: WhatsAppCredentials, url: string, maxBytes: number): Promise<DownloadedMedia> {
    this.downloaded.push(url);
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (url.includes('down')) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    const m = this.media.get(url);
    if (!m) return Promise.reject(new WhatsAppProviderError('media_unavailable', 'El archivo ya no está disponible en el proveedor'));
    if (m.bytes.length > maxBytes) return Promise.reject(new WhatsAppProviderError('media_rejected', 'El archivo pesa más de lo permitido'));
    return Promise.resolve({ bytes: Buffer.from(m.bytes), mimeType: m.mimeType });
  }

  listTemplates(credentials: WhatsAppCredentials, wabaId: string): Promise<readonly NormalizedTemplate[]> {
    this.listed.push(wabaId);
    if (wabaId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (wabaId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró la cuenta de WhatsApp Business'));
    return Promise.resolve(this.templates.map((t) => ({ ...t })));
  }

  createTemplate(credentials: WhatsAppCredentials, wabaId: string, template: NewTemplate): Promise<CreatedTemplate> {
    if (wabaId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (wabaId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró la cuenta de WhatsApp Business'));
    const refused = fakeRefusal(this.templates, template);
    if (refused) return Promise.reject(new WhatsAppProviderError('rejected', 'El proveedor no aceptó la plantilla', refused));
    this.counter += 1;
    const externalId = `tpl-nueva-${this.counter}`;
    this.templates.push(fakeCreated(externalId, template));
    return Promise.resolve({ externalId, status: 'pending', category: template.category });
  }

  sendTemplate(credentials: WhatsAppCredentials, phoneNumberId: string, input: SendTemplateInput): Promise<SentMessage> {
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (!validFakeTo(input.to)) return Promise.reject(new WhatsAppProviderError('recipient_invalid', 'El número de destino no es válido'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró el número de la conexión'));
    const t = this.templates.find((x) => x.name === input.name && x.language === input.language);
    if (!t || t.status !== 'approved') return Promise.reject(new WhatsAppProviderError('template_unavailable', 'La plantilla ya no está disponible'));
    // Como Meta: la cantidad de datos que se envían por parte debe coincidir con las variables de la plantilla
    const given = (type: TemplateSendComponent['type']): number => input.components.filter((c) => c.type === type).reduce((n, c) => n + c.parameters.length, 0);
    const urlVars = t.buttons.filter((b) => b.type === 'url').reduce((n, b) => n + variablesIn(b.url).size, 0);
    if (given('header') !== variablesIn(t.header?.text).size || given('body') !== variablesIn(t.body?.text).size || given('button') !== urlVars) {
      return Promise.reject(new WhatsAppProviderError('template_params', 'Los datos de la plantilla no coinciden con lo que pide'));
    }
    // Como Meta: una plantilla con imagen, video o documento en el encabezado EXIGE el archivo (del mismo tipo) y una sin él no lo admite
    const wanted = t.header?.format === 'image' || t.header?.format === 'video' || t.header?.format === 'document' ? t.header.format : null;
    if ((wanted ?? null) !== (input.headerMedia?.kind ?? null)) return Promise.reject(new WhatsAppProviderError('template_params', 'Los datos de la plantilla no coinciden con lo que pide'));
    if (input.headerMedia && (input.headerMedia.bytes.length === 0 || input.headerMedia.bytes.toString('latin1').includes('FAKE-REJECTED-MEDIA'))) return Promise.reject(new WhatsAppProviderError('media_rejected', 'El proveedor no aceptó el archivo'));
    const first = input.components.flatMap((c) => c.parameters.map((p) => p.text));
    for (const text of first) {
      const tag = Object.keys(FAKE_SEND_FAILURES).find((k) => text.startsWith(k));
      if (tag) {
        const [code, message] = FAKE_SEND_FAILURES[tag]!;
        return Promise.reject(new WhatsAppProviderError(code, message));
      }
    }
    this.counter += 1;
    const externalId = `wamid.FAKE.${this.counter}`;
    const h = input.headerMedia;
    this.outbox.push({ phoneNumberId, to: input.to, text: `[plantilla] ${input.name}`, externalId, template: { name: input.name, language: input.language, components: input.components, ...(h ? { headerMedia: { kind: h.kind, mimeType: h.mimeType, size: h.bytes.length, filename: h.filename, bytes: Buffer.from(h.bytes) } } : {}) } });
    return Promise.resolve({ externalId });
  }

  // Los avisos del fake hablan el mismo formato que Meta (HMAC-SHA256 y la misma forma de mensajes): así el webhook completo se prueba sin Meta
  verifyWebhook(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
    return verifyMetaSignature(rawBody, signature, appSecret);
  }

  parseWebhook(body: unknown, now?: Date): ParsedWebhook {
    return parseMetaWebhook(body, now);
  }

  parseStored(raw: Record<string, unknown>, now?: Date): ParsedWebhook {
    return parseMetaWebhook(wrapMetaValue(raw), now);
  }

  describeNumber(credentials: WhatsAppCredentials, phoneNumberId: string): Promise<NumberInfo> {
    this.calls.push({ phoneNumberId });
    if (phoneNumberId === FAKE_UNAVAILABLE_ID) return Promise.reject(new WhatsAppProviderError('unavailable', 'El proveedor no responde'));
    if (credentials.accessToken !== FAKE_WHATSAPP_TOKEN) return Promise.reject(new WhatsAppProviderError('invalid_token', 'El proveedor rechazó el token'));
    if (phoneNumberId.startsWith(FAKE_UNKNOWN_PREFIX)) return Promise.reject(new WhatsAppProviderError('number_not_found', 'El proveedor no encontró ese número'));
    return Promise.resolve({ displayPhone: `+1 555 ${phoneNumberId.slice(-4).padStart(4, '0')}`, verifiedName: 'Negocio de prueba' });
  }
}
