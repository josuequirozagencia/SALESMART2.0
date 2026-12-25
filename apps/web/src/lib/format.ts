/** «3 días y 4 h», «5 h», «menos de 1 h» o «vencida» (mismo criterio del prototipo). */
export function timeLeft(ms: number): string {
  if (ms <= 0) return 'vencida';
  const day = 86_400_000, hour = 3_600_000;
  const d = Math.floor(ms / day), h = Math.floor((ms % day) / hour);
  if (d >= 1) return `${d} día${d > 1 ? 's' : ''}${h ? ` y ${h} h` : ''}`;
  return h >= 1 ? `${h} h` : 'menos de 1 h';
}

/** Tamaño de un archivo en unidades legibles. */
export const fileSize = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

export const shortDate = (iso: string): string => new Date(iso).toLocaleDateString('es-EC', { day: '2-digit', month: '2-digit' });

/** «12/10 14:05» en la hora del navegador. */
export const shortDateTime = (iso: string): string => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('es-EC', { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
};

/** «3 h 05 min», «12 min», «menos de 1 min» (duración de un acceso, en segundos). */
export function durationLabel(seconds: number): string {
  if (seconds < 60) return 'menos de 1 min';
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, '0')} min`;
}

/** «4 h 52 min 19 s», «2 min 4 s», «6 s»: duración exacta en segundos. Las horas no se convierten en días. */
export function durationHms(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h > 0) return `${h} h ${m} min ${s} s`;
  return m > 0 ? `${m} min ${s} s` : `${s} s`;
}

/** Nivel de acceso de una agencia a un cliente, en palabras del producto. */
export const ACCESS_LEVEL_LABEL = { read: 'Solo lectura', advisor: 'Asesor', admin: 'Administrador' } as const;

export const ROLE_LABEL: Record<string, string> = {
  super_admin: 'Súper Admin',
  agency: 'Agencia',
  client_admin: 'Administrador',
  advisor: 'Asesor',
};

/** «$1,500.00» a partir del monto en texto de la API; el dinero solo se formatea al mostrarlo. */
export const money = (amount: string, currency = 'USD'): string => new Intl.NumberFormat('es-EC', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount));

/** Origen del contacto en palabras del producto; un origen que aún no conocemos se muestra tal cual. */
export const SOURCE_LABEL: Record<string, string> = { manual: 'Manual', import: 'Importado', meta_ctwa: 'Anuncio de Meta', meta: 'Meta', messenger: 'Messenger', instagram: 'Instagram' };
export const sourceLabel = (source: string): string => SOURCE_LABEL[source] ?? source;

/** Iniciales de una persona para su insignia («Carolina Vera» → «CV»). */
export const initials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '·';

/** El responsable guardado que no está en la lista de personas: un agente de IA (ADR-101, su nombre termina en «(IA)») o alguien que ya salió del equipo. */
export const ownerOutsideLabel = (name: string): string => (name.endsWith(' (IA)') ? name : `${name} (ya no está en el equipo)`);
