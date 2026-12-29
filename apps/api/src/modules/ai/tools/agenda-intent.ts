/**
 * De qué habla el cliente cuando el agente tiene agenda (enmienda al ADR-79). Reglas DETERMINISTAS y puras, como `asksForPerson`: no dependen de lo que el modelo «decida».
 *
 * Mover una cita toma varios mensajes («quiero reprogramar» → «¿para cuándo?» → «10:45») y esas preguntas no salen de ningún documento: no son «respuestas sin respaldo».
 */

/** Cuántos mensajes del cliente (los últimos) se miran: el pedido suele venir unos mensajes antes que la hora elegida. Los que solo dicen una hora, un día o un «sí» no cuentan: siguen hablando de lo mismo. */
export const AGENDA_INTENT_MESSAGES = 5;

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const WHAT = '(?:citas?|reunion(?:es)?|sesion(?:es)?|turnos?|agenda|videollamada)';
const WHEN = '(?:hora|horario|fecha|dia)';
/** Pide mover o cancelar algo que ya tiene. */
const CHANGE = new RegExp(
  [
    '\\bre-?\\s?(?:agend|program)\\w*',
    '\\b(?:posterg|aplaz|pospon|pospus)\\w*',
    `\\b(?:cambi\\w*|mov(?:er|am|em)\\w*|muev\\w*|adelant\\w*|atras(?:ar|em)\\w*|correr\\w*)\\b[^.?!\\n]{0,40}\\b(?:${WHAT}|${WHEN})\\b`,
    `\\b(?:cancel|anul)\\w*\\b[^.?!\\n]{0,40}\\b${WHAT}\\b`,
    `\\bno\\s+(?:voy a\\s+)?(?:puedo|podre|podria|poder|alcanzo|llego)\\b[^.?!\\n]{0,30}\\b(?:${WHAT}|${WHEN}|asistir|ir)\\b`,
  ].join('|'),
);
/** Pide una cita nueva. */
const BOOK = new RegExp(`\\b(?:agendar|agendame|agendemos|reservar)\\b|\\b(?:quiero|quisiera|necesito|me gustaria|deseo|puedo|podria|sacar|pedir|tener|dame)\\b[^.?!\\n]{0,30}\\b${WHAT}\\b`);

/** «10:45», «a las 11», «5 de enero 10 am», «mañana en la tarde», «sí»: la respuesta a «¿qué día, a qué hora?». */
const ONLY_WHEN = /^(?:\d{1,2}(?:[:h]\d{2})?(?:am|pm)?|a|al|am|pm|las?|los?|el|de|del|en|por|para|y|o|media|cuarto|si|ok|okay|vale|listo|perfecto|dale|es[ae]|est[ae]|mejor|hoy|manana|pasado|tarde|noche|mediodia|dia|horas?|proxim[oa]|siguiente|lunes|martes|miercoles|jueves|viernes|sabado|domingo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|sep?tiembre|octubre|noviembre|diciembre)$/;
const onlyWhen = (t: string): boolean => t.length <= 60 && t.replace(/\b([ap])\.?\s?m\b\.?/g, '$1m').split(/[\s,;./¿?¡!-]+/).every((w) => w === '' || ONLY_WHEN.test(w));

const recent = (clientTexts: readonly string[]): string[] =>
  clientTexts
    .map(fold)
    .filter((t) => !onlyWhen(t))
    .slice(-AGENDA_INTENT_MESSAGES);

/** ¿El cliente está pidiendo mover o cancelar una cita que ya tiene? (`clientTexts`: sus mensajes, del más viejo al más nuevo). */
export const wantsAppointmentChange = (clientTexts: readonly string[]): boolean => recent(clientTexts).some((t) => CHANGE.test(t));

/** ¿Se está hablando de una cita (nueva o por cambiar)? Mientras sea así, preguntar el día o la hora no cuenta como «sin respaldo». */
export const talksAboutAppointment = (clientTexts: readonly string[]): boolean => recent(clientTexts).some((t) => CHANGE.test(t) || BOOK.test(t));
