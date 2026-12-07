import { durationLabel, shortDateTime } from '../../lib/format';
import type { ChatMessage, ConversationSla, ConversationStatus } from '../../lib/types';
import type { PillKind } from '../../ui/Pill';

export const STATUS_PILL: Record<ConversationStatus, { label: string; kind: PillKind }> = {
  unassigned: { label: 'Sin asignar', kind: 'warn' },
  pending: { label: 'Por aceptar', kind: 'warn' },
  working: { label: 'Trabajando', kind: 'ok' },
  waiting: { label: 'Esperando al cliente', kind: 'info' },
  closed: { label: 'Finalizada', kind: 'muted' },
};

/** El nombre de una persona tal como se muestra en la bandeja: NUNCA un correo (v10). Si el nombre viene vacío o es un correo, «Asesor». */
export function personName(name: string | null | undefined): string {
  const n = (name ?? '').trim();
  return n === '' || n.includes('@') ? 'Asesor' : n;
}
/** Solo el primer nombre (la burbuja y las etiquetas de la lista). */
export const firstName = (name: string | null | undefined): string => personName(name).split(/\s+/)[0] ?? 'Asesor';

const hm = (d: Date): string => d.toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit', hour12: false });
const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Hora si es de hoy, «Ayer» o dd/mm: la marca de tiempo de una fila del listado. */
export function chatTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const d = new Date(iso);
  const days = Math.round((startOfDay(new Date(now)) - startOfDay(d)) / 86_400_000);
  if (days <= 0) return hm(d);
  if (days === 1) return 'Ayer';
  return d.toLocaleDateString('es-EC', { day: '2-digit', month: '2-digit' });
}

/** Hora de un mensaje dentro del hilo. */
export const bubbleTime = (iso: string): string => hm(new Date(iso));

/** Título del separador de día del hilo. */
export function dayLabel(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  const days = Math.round((startOfDay(new Date(now)) - startOfDay(d)) / 86_400_000);
  if (days <= 0) return 'Hoy';
  if (days === 1) return 'Ayer';
  return d.toLocaleDateString('es-EC', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export const dayKey = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

const KIND_LABEL: Record<string, string> = {
  image: 'Imagen',
  audio: 'Audio',
  video: 'Video',
  document: 'Documento',
  sticker: 'Sticker',
  location: 'Ubicación',
  contacts: 'Contacto',
  interactive: 'Respuesta',
  button: 'Botón',
  template: 'Plantilla',
  unsupported: 'Mensaje no compatible',
};
export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? 'Mensaje';

/** Avisos de WhatsApp que no se pueden mostrar como son pero sí se sabe qué son (`extra.notice`). */
const NOTICE_LABEL: Record<string, string> = { order: 'Pedido del catálogo', view_on_phone: 'Solo en el teléfono', share: 'Publicación compartida' };
/** Cómo se nombra cada red de las cuentas conectadas con Zernio (ADR-82). */
export const NETWORK_LABEL: Record<string, string> = { facebook: 'Messenger', instagram: 'Instagram', whatsapp: 'WhatsApp' };
/** El nombre corto del canal de una conversación cuando no es WhatsApp oficial; null si es WhatsApp oficial. */
export const channelTag = (channel: { kind?: string; network?: string }): string | null => (channel.kind === 'qr' ? 'QR' : channel.kind === 'ghl' ? 'GoHighLevel' : channel.kind === 'social' ? (NETWORK_LABEL[channel.network ?? ''] ?? 'Zernio') : null);
/** Messenger e Instagram (ADR-82): pasadas las 24 h, una persona todavía puede escribir a mano hasta `human_until` (nunca el agente, las reglas ni lo programado). */
export const humanOnly = (c: { window: { open: boolean; human_until?: string } }, now = Date.now()): boolean => !c.window.open && !!c.window.human_until && Date.parse(c.window.human_until) > now;
/** ¿Por esta conexión se pueden enviar plantillas? WhatsApp oficial y WhatsApp por Zernio (82.4a); no por QR, GoHighLevel, Messenger ni Instagram. */
export const usesTemplates = (channel: { kind?: string; network?: string }): boolean => channel.kind !== 'ghl' && channel.kind !== 'qr' && (channel.kind !== 'social' || channel.network === 'whatsapp');
/** Por qué el plazo de Meta ya no deja escribir texto libre, según el canal. */
export function closedWindowText(c: { channel: { kind?: string; network?: string } }): string {
  if (c.channel.kind === 'social' && c.channel.network !== 'whatsapp') return 'Pasaron más de 7 días desde el último mensaje del cliente: Meta ya no permite escribirle hasta que vuelva a escribir.';
  return 'Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp solo permite escribirle con una plantilla aprobada: usa el botón «Plantillas».';
}
/** Quién escribió un mensaje saliente que no salió de Sales Smart: la etiqueta de la burbuja; null si salió de aquí. */
export const outsideLabel = (origin: unknown): string | null => (origin === 'device' ? 'Desde el teléfono' : origin === 'external' ? 'Fuera de Sales Smart' : null);
/** El rótulo de una burbuja: el del aviso si se sabe qué es; si no, el de su tipo. */
export const bubbleLabel = (m: Pick<ChatMessage, 'kind' | 'extra'>): string => (m.extra?.['contact_request'] === true ? 'Pedido de teléfono' : typeof m.extra?.['notice'] === 'string' ? NOTICE_LABEL[m.extra['notice']] : undefined) ?? kindLabel(m.kind);
/** La marca de un mensaje corregido por quien lo escribió; null si no se corrigió. */
export const editedLabel = (m: Pick<ChatMessage, 'edited'>): string | null => (m.edited ? (m.edited.hidden ? 'Editado, ver en WhatsApp' : 'Editado') : null);

const MIME_TYPE_LABEL: Record<string, string> = {
  'application/pdf': 'PDF',
  'application/msword': 'DOC',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.ms-excel': 'XLS',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.ms-powerpoint': 'PPT',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
  'text/plain': 'TXT',
  'text/csv': 'CSV',
  'application/zip': 'ZIP',
};
/** El tipo de un archivo para mostrar, derivado del tipo MIME («PDF», «DOCX»…); «ARCHIVO» si no se reconoce. Nunca el nombre. */
export const attachmentTypeLabel = (mime: string | null): string => (mime ? MIME_TYPE_LABEL[mime.split(';')[0]!.trim().toLowerCase()] : undefined) ?? 'ARCHIVO';

/** Lo que se muestra en la lista de conversaciones: el texto, o el tipo del contenido sin nombre de archivo («Foto» en vez de «Imagen»). */
export const listPreview = (last: { kind: string; preview: string }): string => (last.kind === 'image' && last.preview === 'Imagen' ? 'Foto' : last.preview);

/** Lo que se dice de un mensaje que no es solo texto (hasta M5.6 los archivos no se descargan). */
export function describeExtra(m: ChatMessage): string | null {
  if (m.kind === 'location') {
    const loc = (m.extra?.['location'] ?? null) as { name?: unknown; address?: unknown; latitude?: unknown; longitude?: unknown } | null;
    const place = [loc?.name, loc?.address].filter((x): x is string => typeof x === 'string' && x !== '').join(' · ');
    if (place) return place;
    return typeof loc?.latitude === 'number' && typeof loc.longitude === 'number' ? `${loc.latitude}, ${loc.longitude}` : null;
  }
  if (m.kind === 'contacts') {
    const n = m.extra?.['contacts_count'];
    return typeof n === 'number' ? (n === 1 ? '1 contacto compartido' : `${n} contactos compartidos`) : null;
  }
  return null;
}

/** «5 min», «1 h 05 min» o la fecha si falta más de un día; siempre al menos 1 minuto (la cuenta se redondea hacia arriba). */
function span(ms: number, at: string): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  if (m < 60) return `${m} min`;
  if (m < 1440) return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
  return shortDateTime(at);
}

/** El tiempo del cronómetro en corto, siempre con unidad: «5 min», «8 h 10 min», «2 d 3 h». Al menos 1 minuto (la cuenta se redondea hacia arriba). */
export function compactSpan(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  if (m < 60) return `${m} min`;
  if (m < 1440) return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return h === 0 ? `${d} d` : `${d} d ${h} h`;
}

export interface SlaChip {
  kind: PillKind;
  /** Texto completo (la explicación corta del estado y su tiempo). */
  text: string;
  title: string;
  /** Lo que se ve dentro del chip (v13 S1.4): solo el tiempo, sin palabras; vacío si no hay tiempo que mostrar. */
  time: string;
  /** Nombre accesible completo: el estado NO depende del color ni del icono. */
  label: string;
  icon: 'clock' | 'moon' | 'check';
}

/** Cómo se ve el cronómetro de respuesta: el texto corto, su color y la explicación (al pasar el cursor). */
export function slaChip(sla: ConversationSla, now: number): SlaChip {
  const what = sla.kind === 'first' ? 'Primera respuesta' : 'Respuesta al último mensaje del cliente';
  const due = sla.due_at ? Date.parse(sla.due_at) : null;
  switch (sla.state) {
    case 'done': {
      const t = durationLabel(sla.response_seconds ?? 0);
      return { kind: 'muted', text: `Respondió en ${t}`, title: `${what}: tiempo que tardó, contando solo el horario de atención`, time: t, label: `Respondió en ${t}`, icon: 'check' };
    }
    case 'late': {
      const t = due === null ? '' : compactSpan(now - due);
      return { kind: 'crit', text: due === null ? 'Vencida' : `Vencida hace ${span(now - due, sla.due_at!)}`, title: `${what}: venció${sla.due_at ? ` el ${shortDateTime(sla.due_at)}` : ''}`, time: t, label: due === null ? 'SLA vencido' : `SLA vencido hace ${t}`, icon: 'clock' };
    }
    case 'risk': {
      const t = due === null ? '' : compactSpan(due - now);
      return { kind: 'warn', text: due === null ? 'En riesgo' : `Vence en ${span(due - now, sla.due_at!)}`, title: `${what}: está por vencer`, time: t, label: due === null ? 'SLA en riesgo' : `SLA en riesgo: vence en ${t}`, icon: 'clock' };
    }
    case 'paused':
      return { kind: 'muted', text: 'En pausa · fuera de horario', title: `${what}: el reloj no corre fuera del horario de atención${sla.due_at ? `; vence ${shortDateTime(sla.due_at)} si no cambia` : ''}`, time: '', label: 'SLA en pausa: fuera de horario', icon: 'moon' };
    default: {
      const t = due === null ? '' : compactSpan(due - now);
      return { kind: 'ok', text: due === null ? 'Al día' : `Responder en ${span(due - now, sla.due_at!)}`, title: `${what}: vence${sla.due_at ? ` el ${shortDateTime(sla.due_at)}` : ''}`, time: t, label: due === null ? 'SLA al día' : `SLA al día: responder en ${t}`, icon: 'clock' };
    }
  }
}
