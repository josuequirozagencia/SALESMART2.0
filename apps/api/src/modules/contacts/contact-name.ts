/**
 * Reglas del NOMBRE de un contacto cuando lo cambia el agente de IA (Tres mejoras · Parte 1). Todo puro: sin base de datos ni zona.
 *
 * El nombre del contacto lo escribe quien lo crea (el perfil del canal, una persona, una importación, un formulario). Se guarda DE DÓNDE vino (`contacts.name_source`) para que la IA nunca pise lo que
 * escribió una persona: solo puede reemplazar el nombre de un perfil, uno puesto antes por la IA o un nombre automático (el teléfono, «Contacto sin teléfono»…).
 */

/** De dónde vino el nombre. `manual` = lo escribió una persona al crear o editar la ficha. */
export const NAME_SOURCES = ['profile', 'manual', 'ai', 'import', 'form'] as const;
export type NameSource = (typeof NAME_SOURCES)[number];

/** Los nombres de reserva que el sistema pone cuando el canal no informa ninguno. */
const AUTOMATIC = new Set(['Contacto sin teléfono', 'Contacto de Messenger', 'Contacto de Instagram', 'Contacto de GoHighLevel', 'Sin nombre']);

/** ¿Es un nombre de reserva (el teléfono o uno de los textos automáticos) y no el de una persona? */
export const isAutomaticName = (name: string): boolean => /^\+?\d{6,16}$/.test(name.trim()) || AUTOMATIC.has(name.trim());

/** ¿Puede la IA reemplazar este nombre? Solo el de un perfil, el que ella misma puso o uno automático; nunca lo que escribió una persona, una importación o un formulario. */
export const canAiReplaceName = (source: string, name: string): boolean => source === 'profile' || source === 'ai' || isAutomaticName(name);

export const MIN_NAME = 2;
export const MAX_NAME = 60;
export const MAX_NAME_WORDS = 5;
/** Cambios de nombre que la IA puede hacer por conversación (el primero y una corrección). */
export const MAX_AI_NAME_CHANGES = 2;

/** Partículas que se conservan en minúscula al pasar un nombre a mayúscula inicial. */
const PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'van', 'von', 'da', 'di', 'e']);

export type NameCheck = { ok: true; name: string } | { ok: false; reason: string };

/** Mayúscula inicial por palabra, sin tocar las partículas (salvo al principio). */
function titleCase(name: string): string {
  return name
    .split(' ')
    .map((w, i) => {
      const lower = w.toLocaleLowerCase('es');
      if (i > 0 && PARTICLES.has(lower)) return lower;
      // «o'brien» → «O'Brien», «ana-maría» → «Ana-María»
      return lower.replace(/(^|['’.-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toLocaleUpperCase('es'));
    })
    .join(' ');
}

/**
 * Valida y normaliza un nombre que propone la IA. Quita los espacios sobrantes (y los caracteres de control), de 2 a 60 caracteres, hasta 5 palabras y SOLO letras, marcas, espacios, apóstrofo, punto y guion:
 * sin dígitos, «@», «/», «:» ni saltos de línea, lo que deja fuera enlaces, teléfonos y correos y deja muy poco lugar para texto de instrucciones. Si todo viene en minúsculas o en mayúsculas se pasa a
 * mayúscula inicial; un nombre mezclado («McDonald», «de la Cruz») no se toca. No puede saber si el nombre «tiene sentido»: por eso el nombre sigue siendo un DATO, nunca una instrucción.
 */
export function validateContactName(raw: unknown): NameCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'el nombre debe ser un texto' };
  const name = raw.normalize('NFC').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  if (name.length < MIN_NAME) return { ok: false, reason: `el nombre debe tener al menos ${MIN_NAME} letras` };
  if (name.length > MAX_NAME) return { ok: false, reason: `el nombre no puede pasar de ${MAX_NAME} caracteres` };
  if (!/^[\p{L}\p{M}][\p{L}\p{M} '’.-]*$/u.test(name)) return { ok: false, reason: 'el nombre solo puede tener letras, espacios, apóstrofo, punto y guion (sin números ni símbolos)' };
  if (!/\p{L}.*\p{L}/u.test(name)) return { ok: false, reason: `el nombre debe tener al menos ${MIN_NAME} letras` };
  if (name.split(' ').length > MAX_NAME_WORDS) return { ok: false, reason: `el nombre no puede tener más de ${MAX_NAME_WORDS} palabras` };
  const letters = name.replace(/[^\p{L}]/gu, '');
  const allSameCase = letters === letters.toLocaleLowerCase('es') || letters === letters.toLocaleUpperCase('es');
  return { ok: true, name: allSameCase ? titleCase(name) : name };
}
