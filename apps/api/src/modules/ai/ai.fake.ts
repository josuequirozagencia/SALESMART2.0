import { AUDIO_MIME_TYPES, AiProviderError, imageCount, messageText, type TranscribeRequest, type TranscribeResult, type ToolCall, type AiCredentials, type AIProvider, type ChatRequest, type ChatResult, type EmbedRequest, type EmbedResult } from './ai.ports';

/** Lo que el fake «hizo», en orden (las pruebas lo leen). Sin la clave: nunca se guarda. */
export type FakeAiCall = { kind: 'embed'; model: string; inputs: string[]; dimensions: number } | { kind: 'chat'; request: ChatRequest } | { kind: 'transcribe'; model: string; mimeType: string; filename: string; bytes: number };

const WORD = /[\p{L}\p{N}]{2,}/gu;
/** Palabras vacías del español: no dicen de qué trata un texto, así que el vector falso las ignora (como haría un modelo de verdad). */
const STOP = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'unos', 'unas', 'y', 'o', 'al', 'en', 'es', 'con', 'por', 'para', 'que', 'se', 'su', 'sus', 'lo', 'le', 'cual', 'como', 'mas', 'muy', 'si', 'no', 'te', 'me', 'mi', 'tu', 'nos', 'son', 'hay', 'ya', 'sin', 'sobre']);
const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Hash FNV-1a de 32 bits (suficiente para repartir palabras en las dimensiones del vector falso). */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Vector falso pero DETERMINISTA: cada palabra (sin acentos ni mayúsculas) suma o resta en una dimensión según su hash. Dos textos que comparten palabras quedan cerca y dos que no, lejos: así las
 * pruebas de búsqueda se comportan como una búsqueda semántica sencilla, sin red ni clave. No es un modelo: solo sirve para probar la lógica que lo rodea.
 */
export function fakeVector(text: string, dimensions: number): number[] {
  const v = new Array<number>(dimensions).fill(0);
  for (const w of fold(text).match(WORD) ?? []) {
    if (STOP.has(w)) continue;
    const h = fnv(w);
    v[h % dimensions]! += h & 0x80000000 ? -1 : 1;
  }
  return v;
}

/** Fake de IA para pruebas: guarda con qué se la llamó (sin la clave), permite simular fallos y responde de forma predecible. Debe pasar el mismo contract test que el adaptador real. */
export class FakeAiProvider implements AIProvider {
  readonly kind = 'fake' as const;
  /** Las pruebas lo activan para imitar al adaptador real, que sin la clave de la plataforma no habla con el proveedor. */
  requiresCredentials = false;
  readonly calls: FakeAiCall[] = [];
  /** Con qué claves se llamó (para comprobar que se usa la de la plataforma); nunca se compara con datos de empresas. */
  readonly keysSeen: string[] = [];
  private failures: AiProviderError[] = [];
  /** Lo que responde `chat` (las pruebas lo cambian). */
  chatReply: (request: ChatRequest) => string = () => 'Respuesta de prueba';
  /** Si está puesto, decide la respuesta COMPLETA de `chat` (texto y herramientas que pide); sustituye a `chatReply`. */
  chatResult: ((request: ChatRequest) => { text?: string; toolCalls?: ToolCall[] }) | null = null;
  /** Si es verdadero, `embed` cuenta un token por cada 4 caracteres; si no, exactamente `tokensPerInput` por texto. */
  tokensPerInput: number | null = null;
  /** Lo que transcribe el fake (las pruebas lo cambian): texto y duración en segundos. */
  transcribeResult: (request: TranscribeRequest) => { text: string; seconds: number } = () => ({ text: 'Transcripción de prueba', seconds: 5 });
  /** Tokens de entrada que el fake cuenta por cada imagen recibida (el proveedor real cobra la imagen como tokens de entrada). */
  tokensPerImage = 800;

  /** Descarta los fallos programados que no se llegaron a usar. */
  clearFailures(): void {
    this.failures = [];
  }

  /** La próxima llamada (de cualquier tipo) falla con este error. */
  failNext(error: AiProviderError): void {
    this.failures.push(error);
  }

  embed(credentials: AiCredentials, request: EmbedRequest): Promise<EmbedResult> {
    const fail = this.failures.shift();
    if (fail) return Promise.reject(fail);
    this.keysSeen.push(credentials.apiKey);
    this.calls.push({ kind: 'embed', model: request.model, inputs: [...request.inputs], dimensions: request.dimensions });
    if (request.inputs.length === 0) return Promise.reject(new AiProviderError('No hay textos que vectorizar', false));
    const tokens = request.inputs.reduce((n, s) => n + (this.tokensPerInput ?? Math.ceil(s.length / 4)), 0);
    return Promise.resolve({ vectors: request.inputs.map((s) => fakeVector(s, request.dimensions)), tokens });
  }

  transcribe(credentials: AiCredentials, request: TranscribeRequest): Promise<TranscribeResult> {
    const fail = this.failures.shift();
    if (fail) return Promise.reject(fail);
    this.keysSeen.push(credentials.apiKey);
    this.calls.push({ kind: 'transcribe', model: request.model, mimeType: request.mimeType, filename: request.filename, bytes: request.audio.byteLength });
    if (request.audio.byteLength === 0) return Promise.reject(new AiProviderError('El audio está vacío', false));
    if (!(AUDIO_MIME_TYPES as readonly string[]).includes(request.mimeType)) return Promise.reject(new AiProviderError('El formato de audio no es válido', false));
    const r = this.transcribeResult(request);
    return Promise.resolve({ text: r.text, seconds: r.seconds, language: 'es' });
  }

  /** Marca para las pruebas en navegador (no pueden programar el fake): «[fotos:P1]» en el último mensaje del cliente hace que pida las fotos de ese producto, si tiene la herramienta. */
  private marked(request: ChatRequest): { text?: string; toolCalls?: ToolCall[] } | undefined {
    return this.markedAgenda(request) ?? this.markedPhotos(request) ?? this.markedName(request) ?? this.markedQualify(request);
  }

  /** «[calificar:Curso de barbería]» en el último mensaje del cliente hace que pida marcarlo como prospecto calificado (horarios y precios), si el agente tiene la herramienta (pruebas en navegador). */
  private markedQualify(request: ChatRequest): { text?: string; toolCalls?: ToolCall[] } | undefined {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const interest = lastUser ? /\[calificar:([^\]]{1,120})\]/.exec(messageText(lastUser))?.[1] : undefined;
    if (!interest || !request.tools?.some((t) => t.name === 'qualify_prospect')) return undefined;
    return request.messages.some((m) => m.role === 'tool') ? { text: 'Con gusto te paso los horarios y precios.' } : { toolCalls: [{ id: 'fake_qualify', name: 'qualify_prospect', arguments: JSON.stringify({ interest, wants_schedule: true, wants_price: true }) }] };
  }

  /** «[nombre:Juan Pérez]» en el último mensaje del cliente hace que pida guardar ese nombre, si el agente tiene la herramienta (pruebas en navegador). */
  private markedName(request: ChatRequest): { text?: string; toolCalls?: ToolCall[] } | undefined {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const name = lastUser ? /\[nombre:([^\]]{1,80})\]/.exec(messageText(lastUser))?.[1] : undefined;
    if (!name || !request.tools?.some((t) => t.name === 'update_contact_name')) return undefined;
    return request.messages.some((m) => m.role === 'tool') ? { text: 'Mucho gusto, ya te tengo anotado.' } : { toolCalls: [{ id: 'fake_name', name: 'update_contact_name', arguments: JSON.stringify({ name }) }] };
  }

  /**
   * Marcas de agenda para las pruebas en navegador (V28 PR 8): «[agendar:T1]» consulta las horas libres de ese tipo y agenda la primera; «[mover:A1]» consulta y mueve esa cita a la segunda hora
   * libre; «[cancelar:A1]» la cancela con un motivo. Solo si el agente tiene las herramientas.
   */
  private markedAgenda(request: ChatRequest): { text?: string; toolCalls?: ToolCall[] } | undefined {
    const names = new Set((request.tools ?? []).map((t) => t.name));
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const said = lastUser ? messageText(lastUser) : '';
    const results = request.messages.filter((m) => m.role === 'tool').map((m) => messageText(m));
    const call = (name: string, args: unknown): { toolCalls: ToolCall[] } => ({ toolCalls: [{ id: `fake_${name}_${results.length}`, name, arguments: JSON.stringify(args) }] });
    const slots = (text: string): string[] => [...text.matchAll(/^- .+ \((\d{4}-\d{2}-\d{2})\): (.+)$/gm)].flatMap((m) => m[2]!.split(', ').map((h) => `${m[1]!}T${h}`));
    const book = /\[agendar:(T\d{1,2})\]/.exec(said)?.[1];
    // La vuelta final del turno se pide SIN herramientas, pero con sus resultados a la vista: ahí solo se contesta
    if (book && (names.has('book_appointment') || results.length >= 2)) {
      if (results.length === 0) return call('check_availability', { appointment_type: book, days: 3 });
      if (results.length === 1) return call('book_appointment', { appointment_type: book, starts_at: slots(results[0]!)[0] });
      return { text: 'Listo, tu cita quedó agendada.' };
    }
    const move = /\[mover:(A\d{1,2})\]/.exec(said)?.[1];
    if (move && (names.has('reschedule_appointment') || results.length >= 2)) {
      if (results.length === 0) return call('check_availability', { appointment_type: 'T1', days: 3 });
      if (results.length === 1) return call('reschedule_appointment', { appointment: move, starts_at: slots(results[0]!)[1] });
      return { text: 'Listo, moví tu cita.' };
    }
    const cancel = /\[cancelar:(A\d{1,2})\]/.exec(said)?.[1];
    if (cancel && (names.has('cancel_appointment') || results.length >= 1)) return results.length === 0 ? call('cancel_appointment', { appointment: cancel, reason: 'Ya no la necesito' }) : { text: 'Listo, cancelé tu cita.' };
    return undefined;
  }

  private markedPhotos(request: ChatRequest): { text?: string; toolCalls?: ToolCall[] } | undefined {
    if (!request.tools?.some((t) => t.name === 'share_product_photos')) return undefined;
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const code = lastUser ? /\[fotos:(P\d{1,2})\]/.exec(messageText(lastUser))?.[1] : undefined;
    if (!code) return undefined;
    return request.messages.some((m) => m.role === 'tool') ? { text: 'Claro, te envío las fotos.' } : { toolCalls: [{ id: 'fake_photos', name: 'share_product_photos', arguments: JSON.stringify({ product: code }) }] };
  }

  chat(credentials: AiCredentials, request: ChatRequest): Promise<ChatResult> {
    const fail = this.failures.shift();
    if (fail) return Promise.reject(fail);
    this.keysSeen.push(credentials.apiKey);
    this.calls.push({ kind: 'chat', request });
    const scripted = this.chatResult?.(request) ?? this.marked(request);
    const text = scripted ? (scripted.text ?? '') : this.chatReply(request);
    const toolCalls = scripted?.toolCalls ?? [];
    const tokensIn = Math.ceil(request.messages.reduce((n, m) => n + messageText(m).length, 0) / 4) + this.tokensPerImage * request.messages.reduce((n, m) => n + imageCount(m), 0);
    return Promise.resolve({ text, tokensIn, tokensOut: Math.ceil((text.length + toolCalls.reduce((n, c) => n + c.arguments.length, 0)) / 4), toolCalls });
  }
}
