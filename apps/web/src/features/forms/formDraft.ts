import type { CustomField, CustomFieldType, WeekHours } from '../../lib/types';
import type { IconName } from '../../ui/Icon';
import { cloneWeek, validateWeek, WEEKDAYS } from '../sla/hours';
import type { BookingOrder, FieldKind, FormDesign, FormDetail, FormField, FormPatch } from './useForms';

/**
 * El borrador del editor de formularios (ADR-98): PURO, sin React. Todo lo que se cambia en los pasos vive en un solo `Draft`; de él salen la vista previa (al instante) y, al guardar, solo lo que cambió.
 * Las reglas de aquí son ayuda: el servidor vuelve a validar.
 */
export const STEPS = [
  ['fields', 'Campos'],
  ['destination', 'Destino'],
  ['agenda', 'Agenda'],
  ['follow', 'Seguimiento'],
  ['design', 'Diseño'],
  ['publish', 'Publicación'],
] as const;
export type StepKey = (typeof STEPS)[number][0];

export const MAX_FIELDS = 30;
export const BUTTON_PALETTE = ['#6a44f2', '#2b5bb8', '#0b7a6b', '#1f9d55', '#e0a100', '#e8590c', '#d6336c', '#14153a'] as const;
export const HEX = /^#[0-9a-f]{6}$/;

export const KINDS: Record<FieldKind, { label: string; icon: IconName }> = {
  text: { label: 'Texto corto', icon: 'pencil' },
  long_text: { label: 'Texto largo', icon: 'note' },
  email: { label: 'Correo', icon: 'send' },
  phone: { label: 'Teléfono', icon: 'call' },
  number: { label: 'Número', icon: 'chart' },
  select: { label: 'Lista desplegable', icon: 'list' },
  radio: { label: 'Opciones a la vista', icon: 'list' },
  checkbox: { label: 'Casilla', icon: 'task' },
  date: { label: 'Fecha', icon: 'calendar' },
};

/** Los botones de «Agregar un campo», en el orden en que se ven. */
export const QUICK_ADD: ReadonlyArray<{ kind: FieldKind; button: string; field: string }> = [
  { kind: 'text', button: 'Texto corto', field: 'Nuevo campo' },
  { kind: 'long_text', button: 'Texto largo', field: 'Cuéntanos más' },
  { kind: 'email', button: 'Correo', field: 'Correo' },
  { kind: 'phone', button: 'Teléfono', field: 'Otro teléfono' },
  { kind: 'select', button: 'Selección', field: 'Elige una opción' },
  { kind: 'checkbox', button: 'Casilla', field: 'Quiero recibir novedades' },
  { kind: 'date', button: 'Fecha', field: 'Fecha' },
];

/** Un campo en edición: `uid` lo identifica en pantalla (un campo nuevo aún no tiene clave). */
export interface DraftField extends FormField {
  uid: string;
}

export interface Draft {
  name: string;
  fields: DraftField[];
  consent_text: string;
  phone_prefix: string;
  thanks_message: string;
  redirect_url: string;
  queue_id: string;
  owner_id: string;
  pipeline_id: string;
  stage_id: string;
  extra_tag_id: string;
  /** Marcar «Lead» al enviar (etiqueta y evento a Meta). */
  mark_lead: boolean;
  mark_registration: boolean;
  follow_task: boolean;
  follow_channel: string;
  follow_template: string;
  follow_params: Record<string, string>;
  follow_text: string;
  follow_ai: boolean;
  design: FormDesign;
  domains: string;
  booking: boolean;
  booking_type: string;
  booking_agenda: string;
  booking_order: BookingOrder;
  booking_channel: string;
  booking_template: string;
  booking_params: Record<string, string>;
  /** Horario propio para agendar; null = las horas de atención de la agenda. */
  booking_days: WeekHours | null;
  disqualified_message: string;
  heading: string;
  intro: string;
}
export type Edit = (patch: Partial<Draft>) => void;

let seq = 0;
export const newUid = (): string => `f${++seq}`;

export const isChoice = (k: FieldKind): boolean => k === 'select' || k === 'radio';
export const isFixed = (f: FormField): boolean => f.maps_to === 'name' || f.maps_to === 'phone';

export function draftOf(f: FormDetail): Draft {
  return {
    name: f.name,
    fields: f.fields.map((x) => ({ ...x, placeholder: x.placeholder ?? '', uid: x.key ?? newUid() })),
    consent_text: f.consent_text,
    phone_prefix: f.phone_prefix,
    thanks_message: f.thanks_message,
    redirect_url: f.redirect_url ?? '',
    queue_id: f.queue_id ?? '',
    owner_id: f.owner_id ?? '',
    pipeline_id: f.pipeline_id ?? '',
    stage_id: f.stage_id ?? '',
    extra_tag_id: f.extra_tag_id ?? '',
    mark_lead: f.mark_lead,
    mark_registration: f.mark_registration,
    follow_task: f.follow_up.task,
    follow_channel: f.follow_up.channel_id ?? '',
    follow_template: f.follow_up.template_id ?? '',
    follow_params: f.follow_up.params,
    follow_text: f.follow_up.text ?? '',
    follow_ai: f.follow_up.ai,
    design: f.design,
    domains: f.allowed_domains.join('\n'),
    booking: f.booking.type_id !== null,
    booking_type: f.booking.type_id ?? '',
    booking_agenda: f.booking.agenda_id ?? '',
    booking_order: f.booking.order,
    booking_channel: f.booking.channel_id ?? '',
    booking_template: f.booking.template_id ?? '',
    booking_params: f.booking.params,
    booking_days: f.booking.days ? cloneWeek(f.booking.days) : null,
    disqualified_message: f.disqualified_message,
    heading: f.heading ?? '',
    intro: f.intro ?? '',
  };
}

/** Un campo recién agregado con un botón rápido: el primer correo va al contacto; lo demás, solo al envío hasta que se elija otro dato. */
export function newField(kind: FieldKind, label: string, current: readonly FormField[]): DraftField {
  const maps = kind === 'email' && !current.some((f) => f.maps_to === 'email') ? 'email' : 'note';
  return { uid: newUid(), kind, label, maps_to: maps, required: false, options: isChoice(kind) ? ['Opción 1', 'Opción 2'] : null, placeholder: '' };
}

/** A qué tipos de campo personalizado puede ir lo que se contesta en cada tipo de campo: lo que no encaja, el servidor lo dejaría solo en el envío. */
const FITS: Record<FieldKind, readonly CustomFieldType[]> = {
  text: ['text', 'long_text', 'url'],
  long_text: ['long_text', 'text'],
  email: ['email', 'text'],
  phone: [],
  number: ['number', 'currency', 'percent'],
  select: ['select', 'text'],
  radio: ['select', 'text'],
  checkbox: ['boolean'],
  date: ['date'],
};

export interface Target {
  value: string;
  label: string;
}

/** Los datos del contacto donde se puede guardar un campo. El que ya tiene elegido se ofrece siempre, aunque no encaje, para que se vea. */
export function targetsFor(f: FormField, all: readonly FormField[], custom: readonly CustomField[]): Target[] {
  if (f.maps_to === 'name') return [{ value: 'name', label: 'Nombre del contacto' }];
  if (f.maps_to === 'phone') return [{ value: 'phone', label: 'Teléfono del contacto' }];
  const used = new Set(all.filter((x) => x !== f).map((x) => x.maps_to));
  const out: Target[] = [{ value: 'note', label: 'Solo guardar en el envío' }];
  if (f.kind === 'email' && !used.has('email')) out.push({ value: 'email', label: 'Correo del contacto' });
  for (const c of custom) {
    const value = `custom:${c.key}`;
    if (f.maps_to === value || (!c.archived_at && !used.has(value) && FITS[f.kind].includes(c.type))) out.push({ value, label: `Campo: ${c.name}` });
  }
  if (!out.some((t) => t.value === f.maps_to)) out.push({ value: f.maps_to, label: f.maps_to === 'email' ? 'Correo del contacto' : f.maps_to.replace(/^custom:/, 'Campo: ') });
  return out;
}

/** Cambia el tipo de un campo: conserva las opciones entre lista y opciones a la vista, y suelta el dato del contacto si ya no encaja. */
export function withKind(f: DraftField, kind: FieldKind, all: readonly FormField[], custom: readonly CustomField[]): DraftField {
  const next: DraftField = { ...f, kind, disqualify: isChoice(kind) ? (f.disqualify ?? null) : null, options: isChoice(kind) ? (f.options ?? ['Opción 1', 'Opción 2']) : null, placeholder: hasPlaceholder(kind) ? (f.placeholder ?? '') : '' };
  const probe = { ...next, maps_to: 'note' };
  return targetsFor(probe, all.map((x) => (x === f ? probe : x)), custom).some((t) => t.value === f.maps_to) ? next : probe;
}

export const hasPlaceholder = (k: FieldKind): boolean => k !== 'select' && k !== 'radio' && k !== 'checkbox' && k !== 'date';

export function moveField(list: readonly DraftField[], from: number, to: number): DraftField[] {
  const next = [...list];
  const [x] = next.splice(from, 1);
  if (x) next.splice(Math.max(0, Math.min(to, next.length)), 0, x);
  return next;
}

const cleanOptions = (o: readonly string[] | null): string[] => (o ?? []).map((x) => x.trim()).filter((x) => x !== '');
/** Las respuestas que no califican y siguen existiendo entre las opciones. */
export const disqualifying = (f: FormField): string[] => (isChoice(f.kind) ? cleanOptions(f.options).filter((o) => f.disqualify?.includes(o)) : []);
/** Cambia las opciones. Si solo se reescribió una línea, su marca de «no califica» la sigue. */
export function withOptions(f: DraftField, options: string[]): DraftField {
  const before = f.options ?? [];
  const marked = (o: string): boolean => f.disqualify?.includes(o.trim()) === true;
  const kept = before.length === options.length ? options.filter((_, i) => marked(before[i]!)) : options.filter(marked);
  return { ...f, options, disqualify: kept.map((o) => o.trim()) };
}
/** Marca o desmarca una respuesta. Una pregunta que filtra es obligatoria: en blanco se saltaría el filtro. */
export function withDisqualify(f: DraftField, option: string, on: boolean): DraftField {
  const disqualify = [...disqualifying(f).filter((o) => o !== option), ...(on ? [option] : [])];
  return { ...f, disqualify, required: f.required || disqualify.length > 0 };
}
/** Los campos como los recibe la API (sin lo que es de la pantalla). */
export const fieldsToSave = (d: Draft): FormField[] => d.fields.map((f) => ({ ...(f.key ? { key: f.key } : {}), kind: f.kind, label: f.label.trim(), maps_to: f.maps_to, required: f.required, options: isChoice(f.kind) ? cleanOptions(f.options) : null, placeholder: f.placeholder?.trim() ? f.placeholder.trim() : null, disqualify: disqualifying(f).length > 0 ? disqualifying(f) : null }));

export type Mark = 'bold' | 'list' | 'link';
/** Pone una marca de formato en el texto elegido (`from`–`to`) y dice qué queda marcado. Sin nada elegido deja una palabra de ejemplo para escribir encima. */
export function applyMark(text: string, from: number, to: number, mark: Mark): { text: string; from: number; to: number } {
  if (mark === 'list') {
    const start = text.lastIndexOf('\n', from - 1) + 1;
    const lines = text.slice(start, to).split('\n');
    const all = lines.every((l) => l.startsWith('- '));
    const next = lines.map((l) => (all ? l.slice(2) : l.startsWith('- ') ? l : `- ${l}`)).join('\n');
    return { text: text.slice(0, start) + next + text.slice(to), from: start + next.length, to: start + next.length };
  }
  const picked = text.slice(from, to);
  const inner = picked.trim() || 'texto';
  const lead = picked.trim() ? picked.slice(0, picked.indexOf(inner)) : '';
  const tail = picked.trim() ? picked.slice(lead.length + inner.length) : picked;
  const [open, close] = mark === 'bold' ? ['**', '**'] : ['[', '](https://)'];
  const at = from + lead.length + open!.length;
  const out = `${text.slice(0, from)}${lead}${open}${inner}${close}${tail}${text.slice(to)}`;
  // En un enlace con su texto ya elegido, lo que falta es la dirección
  return mark === 'link' && picked.trim() ? { text: out, from: at + inner.length + 2, to: at + inner.length + 10 } : { text: out, from: at, to: at + inner.length };
}

export const domainsOf = (text: string): string[] => text.split('\n').map((d) => d.trim()).filter(Boolean);

/** Todo lo que no son los campos, como lo recibe la API. */
export function patchOf(d: Draft): Required<Omit<FormPatch, 'description'>> {
  const withMessage = d.follow_channel !== '' && (d.follow_template !== '' || d.follow_text.trim() !== '');
  const confirm = d.booking && d.booking_channel !== '';
  return {
    name: d.name.trim(),
    consent_text: d.consent_text.trim(),
    phone_prefix: d.phone_prefix.trim(),
    thanks_message: d.thanks_message.trim(),
    redirect_url: d.redirect_url.trim() || null,
    queue_id: d.queue_id || null,
    owner_id: d.owner_id || null,
    pipeline_id: d.pipeline_id || null,
    stage_id: d.pipeline_id && d.stage_id ? d.stage_id : null,
    extra_tag_id: d.extra_tag_id || null,
    mark_lead: d.mark_lead,
    mark_registration: d.mark_registration,
    follow_up_task: d.follow_task,
    follow_up_channel_id: withMessage ? d.follow_channel : null,
    follow_up_template_id: withMessage && d.follow_template ? d.follow_template : null,
    follow_up_params: withMessage && d.follow_template ? d.follow_params : {},
    follow_up_text: withMessage && !d.follow_template ? d.follow_text.trim() : null,
    follow_up_ai: withMessage && d.follow_ai,
    button_color: d.design.button_color.toLowerCase(),
    button_shape: d.design.button_shape,
    button_text: d.design.button_text.trim(),
    allowed_domains: domainsOf(d.domains),
    booking_type_id: d.booking && d.booking_type ? d.booking_type : null,
    booking_agenda_id: d.booking && d.booking_agenda ? d.booking_agenda : null,
    booking_order: d.booking_order,
    booking_channel_id: confirm ? d.booking_channel : null,
    booking_template_id: confirm && d.booking_template ? d.booking_template : null,
    booking_params: confirm && d.booking_template ? d.booking_params : {},
    booking_days: d.booking && d.booking_type ? d.booking_days : null,
    disqualified_message: d.disqualified_message.trim(),
    heading: d.heading.trim() || null,
    intro: d.intro.trim() || null,
  };
}

const FOLLOW_KEYS = ['follow_up_channel_id', 'follow_up_template_id', 'follow_up_params', 'follow_up_text', 'follow_up_ai'] as const;
const BOOKING_KEYS = ['booking_type_id', 'booking_agenda_id', 'booking_channel_id', 'booking_template_id', 'booking_params', 'booking_days'] as const;

/** Qué hay que mandar para que lo guardado (`base`) quede como el borrador: los campos enteros si algo cambió, y del resto solo lo distinto. */
export function changesOf(base: Draft, d: Draft): { fields: FormField[] | null; patch: FormPatch | null } {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const fields = same(fieldsToSave(base), fieldsToSave(d)) ? null : fieldsToSave(d);
  const before = patchOf(base);
  const after = patchOf(d);
  const patch = Object.fromEntries(Object.entries(after).filter(([k, v]) => !same(before[k as keyof typeof before], v)));
  // La pantalla puede tener elegida una conexión todavía sin mensaje: es un cambio sin terminar, no algo que se pueda mandar
  // El primer mensaje se valida junto en el servidor (conexión, plantilla o texto y agente): si cambia una parte, viaja completo
  if (FOLLOW_KEYS.some((k) => k in patch)) for (const k of FOLLOW_KEYS) patch[k] = after[k];
  // Lo mismo con la agenda (tipo de cita, conexión y plantilla)
  if (BOOKING_KEYS.some((k) => k in patch)) for (const k of BOOKING_KEYS) patch[k] = after[k];
  return { fields, patch: Object.keys(patch).length > 0 ? (patch as FormPatch) : null };
}

/** ¿Hay algo sin guardar? Incluye lo que está a medias (una conexión elegida sin su mensaje). */
export function isDirty(base: Draft, d: Draft): boolean {
  const c = changesOf(base, d);
  return c.fields !== null || c.patch !== null || (d.follow_channel !== base.follow_channel && d.follow_channel !== '') || d.booking !== base.booking;
}

/** El primer motivo por el que no se puede guardar y el paso donde se arregla; null si todo está completo. */
export function problemOf(d: Draft, variables: readonly { id: string }[] | null, booking: { official: boolean; variables: readonly { id: string }[] | null } = { official: false, variables: null }): { step: StepKey; message: string } | null {
  const at = (step: StepKey, message: string) => ({ step, message });
  if (!d.name.trim()) return at('fields', 'Escribe el nombre del formulario.');
  for (const f of d.fields) {
    if (!f.label.trim()) return at('fields', 'Hay un campo sin etiqueta: escribe la pregunta que verá la persona.');
    if (isChoice(f.kind) && cleanOptions(f.options).length === 0) return at('fields', `«${f.label.trim()}» necesita al menos una opción.`);
  }
  if (d.consent_text.trim().length < 10) return at('fields', 'Escribe el texto del consentimiento (al menos 10 caracteres).');
  if (d.booking) {
    if (!d.booking_type) return at('agenda', 'Elige el tipo de cita que se va a agendar.');
    if (d.booking_days) {
      const days = d.booking_days;
      if (WEEKDAYS.every((w) => days[w.key].length === 0)) return at('agenda', 'Abre al menos un día en los horarios para agendar, o usa las horas de atención de la agenda.');
      const wrong = validateWeek(days);
      if (wrong) return at('agenda', wrong);
    }
    if (booking.official && !d.booking_template) return at('agenda', 'Elige la plantilla con la que sale la confirmación, o deja «No enviar por WhatsApp».');
    if (d.booking_template && booking.variables?.some((v) => (d.booking_params[v.id] ?? '').trim() === '')) return at('agenda', 'Escribe un valor para cada variable de la plantilla.');
    if (!d.disqualified_message.trim()) return at('agenda', 'Escribe el mensaje para quien no califica.');
  }
  if (d.follow_channel && !d.follow_template && !d.follow_text.trim()) return at('follow', 'Elige una plantilla o escribe el primer mensaje, o deja «Sin mensaje».');
  if (d.follow_template && variables && variables.some((v) => (d.follow_params[v.id] ?? '').trim() === '')) return at('follow', 'Escribe un valor para cada variable de la plantilla.');
  if (!HEX.test(d.design.button_color.toLowerCase())) return at('design', 'El color del botón debe tener la forma #6a44f2.');
  if (!d.design.button_text.trim()) return at('design', 'Escribe el texto del botón.');
  if (!d.thanks_message.trim()) return at('design', 'Escribe el mensaje de agradecimiento.');
  return null;
}

/** El formulario como lo dibuja el código público, con lo que hay en el borrador en este momento. Un color a medio escribir usa el último válido. */
/** Lo que la vista previa enseña de la agenda: horas de ejemplo en la zona de la empresa. */
export interface PreviewBooking {
  type_name: string;
  duration_minutes: number;
  timezone: string;
  modality: string;
  video: boolean;
  place: string | null;
}
export function previewOf(d: Draft, validColor: string, booking: PreviewBooking | null = null, step?: StepKey) {
  return {
    booking: d.booking && booking ? { ...booking, order: d.booking_order, days: d.booking_days && validateWeek(d.booking_days) === null ? d.booking_days : null, whatsapp: d.booking_channel !== '' } : null,
    screen: step === 'agenda' ? 'calendar' : 'start',
    name: d.name,
    heading: d.heading.trim() || null,
    intro: d.intro.trim() || null,
    consent_text: d.consent_text,
    thanks_message: d.thanks_message,
    captcha: null,
    design: { button_color: validColor, button_shape: d.design.button_shape, button_text: d.design.button_text.trim() || 'Enviar' },
    phone_prefix: d.phone_prefix.trim(),
    fields: d.fields.map((f) => ({ key: f.uid, kind: f.kind, label: f.label.trim() || 'Sin etiqueta', required: f.required, options: isChoice(f.kind) ? cleanOptions(f.options) : null, placeholder: f.placeholder?.trim() ? f.placeholder : null })),
  };
}
