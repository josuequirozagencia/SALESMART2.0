import { unknownVariables, variablesIn } from '../quick-replies';

/**
 * Variables de los mensajes que el sistema envía solo (seguimientos de la IA y automatizaciones). Dominio PURO.
 * Además de estas, sirven los campos personalizados del contacto (`{{contact.<variable>}}`). No hay «producto» ni «servicio»: el contacto no tiene ese dato; se guarda en un campo personalizado.
 */
export const AUTOMATIC_VARIABLES = ['primer_nombre', 'nombre', 'empresa', 'asesor', 'fecha_cita', 'hora_cita'] as const;

/**
 * Las variables del texto que no existen (vacío si todas son válidas). `activeCustom`: campos personalizados del contacto sin archivar. `also`: las propias de quien llama (p. ej. `mi_nombre`).
 * Se apoya en el modelo de las respuestas rápidas para reconocer los campos personalizados, pero NO admite las de la casa que aquí no aplican (`telefono`, `mi_nombre`).
 */
export function unknownAutomaticVariables(body: string, activeCustom: ReadonlySet<string>, also: readonly string[] = []): string[] {
  const own = new Set<string>([...AUTOMATIC_VARIABLES, ...also]);
  return variablesIn(body).filter((v) => !own.has(v) && (!v.startsWith('contact.') || unknownVariables(`{{${v}}}`, activeCustom).length > 0));
}

/** Cómo se listan las variables permitidas en un mensaje de error o en la pantalla. */
export function availableVariables(activeCustom: ReadonlySet<string>, also: readonly string[] = []): string[] {
  return [...AUTOMATIC_VARIABLES, ...also, ...[...activeCustom].sort().map((k) => `contact.${k}`)];
}
