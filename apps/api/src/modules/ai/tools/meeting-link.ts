/**
 * El enlace de la videollamada que el cliente YA tiene agendada (enmienda al ADR-79). Archivo PURO: qué se le cuenta al modelo y qué garantiza el servidor. El enlace lo lee el servidor de las citas de ESTE
 * contacto; el modelo nunca lo arma. No depende de que el agente tenga agenda ni del tipo de cita: es un dato que el cliente ya recibió al agendar.
 */
export interface MeetingItem {
  readonly typeName: string;
  /** Cuándo es, en la hora de la empresa: como la lee el modelo y como se le dice al cliente. */
  readonly when: string;
  readonly whenText: string;
  /** El enlace de Meet; null si Google todavía lo prepara (`pending`) o no lo pudo crear (`failed`). */
  readonly url: string | null;
  readonly state: 'ready' | 'pending' | 'failed';
}

const oneLine = (v: string): string => v.replace(/\s+/g, ' ').trim().slice(0, 80);

/** Lo que se agrega a las instrucciones del turno; vacío si el cliente no tiene ninguna videollamada por delante. */
export function meetingGuidance(items: readonly MeetingItem[]): string {
  if (items.length === 0) return '';
  const say = (m: MeetingItem): string => {
    const what = `- «${oneLine(m.typeName)}», ${m.when}: `;
    if (m.url) return `${what}${m.url}`;
    return `${what}${m.state === 'pending' ? 'el enlace todavía se está creando' : 'el enlace no se pudo crear; una persona del equipo tiene que enviarlo'}`;
  };
  return [
    'VIDEOLLAMADAS DE ESTE CLIENTE (datos reales del sistema: puedes dárselos aunque no estén en los documentos)',
    ...items.map(say),
    '- Si el cliente pide el enlace de su reunión, no lo encuentra o lo perdió, envíaselo completo y tal como está aquí, sin formato ni cambios. No digas que no tienes acceso al enlace.',
    '- Mover la cita no cambia el enlace. Nunca inventes un enlace: si aquí no hay, dilo y no prometas cuándo llegará.',
  ].join('\n');
}

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const LINK = '(?:enlaces?|links?|liga|url)';
const MEETING = '(?:reunion|cita|sesion|videollamada|video\\s?llamada|llamada|meet|zoom|videoconferencia|asesoria|consulta)';
/** «el enlace de la reunión», «el link para conectarme». */
const OF_MEETING = new RegExp(`\\b${LINK}\\b[^.?!\\n]{0,40}\\b(?:${MEETING}|conectar\\w*|unir\\w*|entrar|ingresar)\\b|\\b${MEETING}\\b[^.?!\\n]{0,40}\\b${LINK}\\b`);
/** «pásame el link», sin decir de qué: con una videollamada por delante, es ese. */
const BARE = new RegExp(`\\b(?:envi|mand|pas|reenvi|compart|dar|dame|das|necesito|perdi|encuentro|tengo|tienes|cual|donde)\\w*\\b[^.?!\\n]{0,30}\\b${LINK}\\b(?!\\s+(?:de|del|para|al?)\\b)`);
/** Habla de otro enlace, o avisa que ya lo tiene. */
const OTHER = new RegExp(`\\b${LINK}\\s+(?:de|del|para)\\s+(?:el\\s+|la\\s+|los\\s+|las\\s+)?(?:pag\\w*|compra\\w*|catalogo|web|sitio|formulario|registro|grupo|ubicacion|mapa)\\b|\\bya\\s+(?:lo\\s+|me\\s+)?(?:tengo|llego|recibi|vi|encontre)\\b`);

/** ¿El cliente está pidiendo el enlace de su reunión? Regla determinista, como `asksForPerson`. */
export function asksForMeetingLink(text: string): boolean {
  const t = fold(text);
  return !OTHER.test(t) && (OF_MEETING.test(t) || BARE.test(t));
}

/** ¿La respuesta lleva uno de los enlaces reales del cliente? Entonces tiene respaldo, aunque no salga de un documento. */
export const givesMeetingLink = (replies: readonly string[], items: readonly MeetingItem[]): boolean => items.some((m) => m.url !== null && replies.some((r) => r.includes(m.url!)));

/**
 * Si el cliente pidió el enlace y la respuesta no lo trae (el modelo lo olvidó o el largo máximo lo cortó), el servidor lo agrega: el de su próxima videollamada que lo tenga listo. Sin enlace listo o sin
 * respuesta, no cambia nada.
 */
export function withMeetingLink(replies: readonly string[], said: string, items: readonly MeetingItem[]): string[] {
  const ready = items.filter((m) => m.url !== null);
  const next = ready[0];
  if (!next || replies.length === 0 || !asksForMeetingLink(said) || givesMeetingLink(replies, items)) return [...replies];
  return [...replies.slice(0, -1), `${replies.at(-1)!}\n\nEste es el enlace de tu videollamada${ready.length > 1 ? ` del ${next.whenText}` : ''}: ${next.url!}`];
}
