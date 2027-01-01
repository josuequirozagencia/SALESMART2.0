import type { QualificationSummary } from './qualification';
/** Contratos de la API que consume la web (ver apps/api: auth, trials). Snake_case tal como los envía el servidor. */
export type Role = 'super_admin' | 'agency' | 'client_admin' | 'advisor';

/** Nivel con el que una agencia entra a un cliente (ADR-11/41). «Sin acceso» = no está en su cartera. */
export type AccessLevel = 'read' | 'advisor' | 'admin';
/** Quién actúa dentro de una organización que no es la suya: el Súper Admin (soporte) o una agencia en un cliente. */
export type ActingAs = 'super_admin' | 'agency';
export type OrgKind = 'platform' | 'agency' | 'client';
/** «Ver como» (M10.5, ADR-56 B4): el rol cuya vista se puede mirar. Solo reduce y es de solo lectura. */
export type ViewAsRole = 'agency' | 'client_admin' | 'advisor';

/**
 * Quién soy y en qué contexto estoy. La web solo lo PINTA (banner, solo lectura): el servidor vuelve a verificar todo en cada petición.
 * `home` es la organización con la que empezó la sesión («Volver a mi agencia»).
 */
export interface Me {
  user: { id: string; email: string; full_name: string | null };
  organization: { id: string; name: string; kind: OrgKind };
  role: Role;
  home: { id: string; name: string; kind: OrgKind };
  acting_as: ActingAs | null;
  read_only: boolean;
  access_level: AccessLevel | null;
  /** «Ver como»: el rol cuya vista se está mirando ahora, o null. */
  viewing_as: ViewAsRole | null;
  /** Roles que puede elegir ahora para «ver como» (vacío = no hay selector). */
  view_as_options: ViewAsRole[];
}

export interface LoginResponse extends Me {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export type ExtensionStatus = 'none' | 'pending' | 'approved' | 'denied';

export interface Trial {
  status: 'active' | 'expired';
  started_at: string;
  ends_at: string;
  retention_days: number;
  extension_days: number;
  extension: { status: ExtensionStatus; can_request: boolean; requested_at: string | null; decided_at: string | null; days_granted: number | null };
}

/** Fila de la pestaña «Pruebas» de la consola de plataforma (solo la ve el Súper Admin). */
export interface PlatformTrialItem {
  id: string;
  organization_id: string;
  organization_name: string;
  owner_email: string;
  owner_name: string | null;
  owner_phone: string | null;
  /** Si la empresa ya tiene plan dejó de estar en prueba (ADR-38). */
  plan_name: string | null;
  status: 'active' | 'expired';
  started_at: string;
  ends_at: string;
  extension: { status: ExtensionStatus; can_request: boolean; requested_at: string | null; decided_at: string | null; days_granted: number | null; reason: string | null };
}

export interface PlatformTrialList {
  items: PlatformTrialItem[];
  next_cursor: string | null;
  pending_extensions: number;
  summary: { active: number; expiring_soon: number; pending: number; extension_days: number };
}

/** Plan de la plataforma (módulos que enciende y límites; null = ilimitado). Sin precios todavía. */
export interface Plan {
  id: string;
  name: string;
  description: string | null;
  max_users: number | null;
  max_connections: number | null;
  max_queues: number | null;
  features: Record<string, boolean>;
  /** Precio del cobro en línea (ADR-103); null = no se vende en línea. */
  price_amount: string | null;
  currency: string;
  billing_period: 'monthly' | 'yearly';
  archived: boolean;
  created_at: string;
  updated_at: string;
  /** Empresas que lo usan hoy. */
  companies: number;
}

export interface PlanList {
  items: Plan[];
  /** Módulos que un plan puede encender (los define el servidor). */
  feature_catalog: Array<{ key: string; label: string }>;
}

export type CompanyState = 'trial' | 'trial_expired' | 'active' | 'suspended' | 'invited' | 'deleted' | 'purged';
/** Dónde va el borrado definitivo de una empresa eliminada (F3c, ADR-59): `scheduled` (dentro del plazo de 7 días, se puede recuperar), `purging` (en curso), `purge_failed` (falló; se reintenta solo) o `purged` (ya no existe). */
export type DeletionProgress = 'scheduled' | 'purging' | 'purge_failed' | 'purged';

export interface Company {
  id: string;
  name: string;
  kind: 'client' | 'agency';
  state: CompanyState;
  plan: { id: string; name: string } | null;
  /** Agencia que administra al cliente (`null` = administración directa). */
  agency: { id: string; name: string } | null;
  /** Nivel con el que esa agencia entra al cliente (`null` si no tiene agencia). */
  agency_access_level: AccessLevel | null;
  users: number;
  owner_email: string | null;
  timezone: string;
  country: string | null;
  /** Tope de espacio de la biblioteca de archivos (V21), en bytes. */
  storage_quota_bytes: number;
  /** Cuentas de Facebook, Instagram y WhatsApp que puede conectar por Zernio (ADR-82). */
  social_account_limit: number;
  created_at: string;
  trial_ends_at: string | null;
  /** Invitación pendiente del dueño (solo en estado `invited`). */
  invitation: { email: string; expires_at: string; expired: boolean } | null;
  /** Eliminación en curso (solo en estado `deleted`, ADR-59): cuándo se borra definitivamente. El motivo solo lo ve el Súper Admin. */
  deletion: { requested_at: string; purge_after: string; reason: string | null; state: DeletionProgress; purge_error: string | null; purged_at: string | null } | null;
}

/** Lo que se muestra antes de eliminar una empresa (ADR-59 #13). */
export interface DeletionPreview {
  id: string;
  name: string;
  kind: 'client' | 'agency';
  state: 'active' | 'suspended' | 'deleted';
  plan: string | null;
  footprint: { users: number; contacts: number; sales: number; ai_credits: number; clients: number };
  blockers: Array<{ code: 'AGENCY_HAS_CLIENTS'; clients: Array<{ id: string; name: string }> }>;
  deletion: { id: string; requested_at: string; purge_after: string; reason: string; requested_by_email: string | null } | null;
  window_days: number;
}

/** La copia completa de los datos de una empresa eliminada (F3b, ADR-59 #8). Nunca trae claves del almacenamiento: solo nombre y tamaño de cada parte. */
export interface CompanyExportPart { n: number; filename: string; bytes: number }
export type CompanyExportState = 'queued' | 'running' | 'ready' | 'failed' | 'expired';
export interface CompanyExport {
  id: string;
  state: CompanyExportState;
  requested_via: 'platform' | 'owner';
  requested_at: string;
  finished_at: string | null;
  expires_at: string | null;
  parts: CompanyExportPart[];
  total_bytes: number;
  error: string | null;
}
/** Lo que ve el Súper Admin: ¿se puede pedir (empresa eliminada dentro de su plazo)? y el último paquete. */
export interface CompanyExportStatus { available: boolean; purge_after: string | null; export: CompanyExport | null }
/** Lo que ve el dueño desde el enlace de su correo. */
export interface OwnerExportStatus { organization_name: string; purge_after: string; export: CompanyExport | null }
export interface ExportDownloadLink { url: string; filename: string; expires_in_seconds: number }

/** `sent` = el correo salió (el enlace NO viaja); si no, `invite_url` va solo al Súper Admin para entregarlo por otro medio (ADR-39). */
export interface InvitationIssued {
  email: string;
  expires_at: string;
  delivery: 'sent' | 'failed' | 'unavailable';
  invite_url?: string;
}

export interface CompanyCreated {
  company: { id: string; name: string; kind: 'client' | 'agency'; state: 'invited'; plan: { id: string; name: string } | null; timezone: string; country: string };
  invitation: InvitationIssued;
}

export interface InvitationPreview {
  organization_name: string;
  email: string;
  role: string;
  expires_at: string;
  account_exists: boolean;
  /** La cuenta existe pero no tiene nombre: hay que escribirlo al aceptar (V25). */
  needs_name?: boolean;
}

export interface CompanyList {
  items: Company[];
  next_cursor: string | null;
}

export type AgencyState = 'active' | 'suspended' | 'invited';

export interface Agency {
  id: string;
  name: string;
  state: AgencyState;
  /** Dueño de la agencia o, mientras no acepte, el correo invitado. */
  owner_email: string | null;
  clients: number;
  timezone: string;
  country: string | null;
  created_at: string;
  invitation: { email: string; expires_at: string; expired: boolean } | null;
}

export interface AgencyList {
  items: Agency[];
  next_cursor: string | null;
}

export interface OwnershipHistoryItem {
  id: string;
  organization: { id: string; name: string };
  from: { id: string; name: string } | null;
  to: { id: string; name: string } | null;
  reason: string | null;
  notify_client: boolean;
  changed_by: string | null;
  changed_at: string;
}

export interface AssignAgencyResult {
  id: string;
  agency: { id: string; name: string } | null;
  changed: boolean;
  /** Avisos enviados al administrador del cliente. */
  notified: number;
}

/** Cliente al que la persona puede entrar con una membresía vigente (el selector «Cambiar de cliente»). */
export interface ContextOption {
  id: string;
  name: string;
  role: Role;
  access_level: AccessLevel | null;
}

export type AccessEndReason = 'switch' | 'return' | 'access_removed' | 'session_ended';

/** Una entrada de un Súper Admin o una agencia a otra organización (solo la ve el Súper Admin). */
export interface AccessSession {
  id: string;
  actor: { email: string; name: string | null };
  actor_role: 'super_admin' | 'agency';
  organization: { id: string; name: string; kind: OrgKind };
  started_at: string;
  ended_at: string | null;
  end_reason: AccessEndReason | null;
  open: boolean;
  duration_seconds: number;
}

export interface AccessSessionList {
  items: AccessSession[];
  next_cursor: string | null;
}

// ── Proveedores de la plataforma (M2.6, ADR-42; solo Súper Admin) ──
export type ProviderManaged = 'platform' | 'env' | 'client' | 'fixed';
export type ProviderMaturity = 'planned' | 'reserved' | 'candidate';

/** Un dato de un proveedor. NINGÚN valor llega jamás (ni claves ni URL): solo si existe y su final (últimos 4). `masked` = se teclea oculto. */
export interface ProviderField {
  key: string;
  label: string;
  masked: boolean;
  required: boolean;
  hint: string | null;
  set: boolean;
  last4: string | null;
}
export interface ProviderItem {
  key: string;
  label: string;
  maturity: ProviderMaturity;
  note: string | null;
  configured: boolean;
  fields: ProviderField[];
  updated_at: string | null;
}
export interface ProviderService {
  key: string;
  label: string;
  adapter: string;
  managed: ProviderManaged;
  note: string;
  active: string | null;
  /** Solo los servicios gestionados por variables de entorno (correo, anti-bots): su modo actual. */
  mode: string | null;
  /** Dirección que se pega en el panel del proveedor para que nos avise (webhook); null si el servicio no la usa. */
  webhook_url: string | null;
  /** Dirección de retorno que se autoriza en la consola del proveedor (OAuth); null si no aplica. */
  redirect_url?: string | null;
  providers: ProviderItem[];
}
/** El resultado de «Probar conexión» del almacenamiento (ADR-42): cada paso con su mensaje y, si falló, qué respondió el almacenamiento (sin claves) y qué revisar. */
export interface StorageProbeStep { key: 'upload' | 'download' | 'url' | 'delete'; label: string; ok: boolean; message: string | null; detail: string | null }
export interface StorageProbe { ok: boolean; provider: 's3' | 'fake'; steps: StorageProbeStep[]; hint: string | null; checked_at: string }
export interface ProvidersList {
  vault: { available: boolean };
  services: ProviderService[];
}

// ── Contactos (M3.1, ADR-43) ──
export type Consent = 'unknown' | 'granted' | 'revoked';

export interface Contact {
  /** Prospecto calificado (ADR-102); null si no lo está. */
  qualification?: QualificationSummary | null;
  id: string;
  name: string;
  email: string | null;
  /** El primero es el principal. Números en E.164. */
  phones: Array<{ e164: string; primary: boolean }>;
  owner: { id: string; name: string } | null;
  source: string;
  consent: Consent;
  consent_updated_at: string | null;
  /** Campos personalizados (M3.2): `{ variable: valor }`, solo los no vacíos de campos no archivados. */
  custom_fields: Record<string, CustomValue>;
  /** Etiquetas del contacto (M3.3): las del sistema las pone el sistema. */
  tags: ContactTag[];
  /** Empresas a las que pertenece (M3.6). */
  companies: CompanyRef[];
  /** Origen del lead por Click-to-WhatsApp (M3.3); null si no llegó por un anuncio. */
  attribution: ContactAttribution | null;
  /** Canal de entrada (M3.3 §11); lo manda siempre el servidor. */
  channel?: ContactChannel;
  /** Seguimiento de la IA de sus conversaciones abiertas (ADR-87); null si no tiene. */
  follow_up?: { status: string; step: number; total: number } | null;
  created_at: string;
  updated_at: string;
}

export interface ContactList {
  items: Contact[];
  next_cursor: string | null;
  /** Solo en la primera página. */
  total: number | null;
  /** Qué puede hacer quien consulta: la UI muestra u oculta acciones con esto (el servidor vuelve a verificar cada una). */
  access: ContactAccess;
  /** Zona horaria de la empresa: en ella se cuentan los días de los filtros «Creado» y «Actualizado» y se muestran esas fechas. */
  timezone?: string;
}

export interface ContactAccess {
  /** Puede registrar ventas (`sales.create`; en solo lectura es falso). */
  sell: boolean;
  message: boolean;
  view_all: boolean;
  write: boolean;
  delete: boolean;
  /** Importar y exportar CSV (M3.5): solo el administrador. */
  import: boolean;
  export: boolean;
}

export type ImportStatus = 'staging' | 'ready' | 'running' | 'done' | 'cancelled';
export interface ImportOptions {
  duplicates: 'skip' | 'update_empty';
  country_prefix: string;
  consent: 'unknown' | 'granted';
  tag_id: string | null;
  owner_id: string | null;
}
/** Una importación de contactos desde CSV (M3.5, ADR-47). */
export interface ContactImport {
  id: string;
  file_name: string;
  status: ImportStatus;
  total_rows: number;
  staged_rows: number;
  headers: string[];
  mapping: string[];
  options: ImportOptions;
  counts: { created: number; updated: number; skipped: number; rejected: number; pending: number };
  legal_basis_at: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}
export interface ImportPreview {
  total: number;
  new: number;
  duplicates_existing: number;
  duplicates_in_file: number;
  invalid: number;
  samples: Array<{ row_no: number; reasons: string[] }>;
}

/** Persona a la que se puede asignar un contacto (solo lo ve quien puede ver todos los contactos). */
export interface OwnerOption {
  id: string;
  name: string;
  email: string;
  role: Role;
}

// ── Campos personalizados (M3.2, ADR-44) ──
export type CustomFieldType = 'text' | 'long_text' | 'number' | 'currency' | 'percent' | 'date' | 'datetime' | 'boolean' | 'email' | 'phone' | 'url' | 'select' | 'multiselect';
/** Valor tal como lo manda y lo devuelve la API: texto, número, Sí/No o lista (selección múltiple). */
export type CustomValue = string | number | boolean | string[];

export interface CustomField {
  id: string;
  entity: 'contact';
  name: string;
  /** Variable de plantillas y automatizaciones: `{{contact.<key>}}`. No cambia nunca. */
  key: string;
  type: CustomFieldType;
  options: string[] | null;
  required: boolean;
  show_in_form: boolean;
  position: number;
  archived_at: string | null;
  created_at: string;
}

export interface CustomFieldList {
  items: CustomField[];
  /** `manage`: puede crear, cambiar, archivar y ordenar campos (el servidor vuelve a verificar cada acción). */
  access: { manage: boolean };
}

// ── Etiquetas del sistema y atribución de Meta (M3.3, ADR-45) ──
export interface ContactTag {
  id: string;
  name: string;
  color: string;
  system_key: 'lead' | 'registration' | 'appointment' | 'sale' | 'checkout' | null;
  is_system: boolean;
}
export interface ContactTouch {
  at: string;
  source: string | null;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  /** Id del anuncio de Meta (v20). */
  ad_id?: string | null;
}
/** Canal de entrada del contacto (M3.3 §11). */
export type ContactChannel = 'facebook' | 'instagram' | 'whatsapp' | 'manual' | 'other';
export interface ContactAttribution {
  ctwa_cl_id: string | null;
  /** Siempre lo manda el servidor; opcional aquí para no obligar a cada dato de ejemplo. */
  channel?: ContactChannel;
  first_touch: ContactTouch | null;
  last_touch: ContactTouch | null;
  /** Último evento Purchase hacia Meta (null si nunca hubo uno). */
  capi: { status: string; sent_at: string | null } | null;
}
export interface AttributionEndpoint {
  configured: boolean;
  id: string | null;
  path: string | null;
  created_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
}
/** Respuesta de generar o regenerar: el secreto viene SOLO aquí. */
export interface AttributionEndpointIssued {
  id: string;
  secret: string;
  rotated: boolean;
  path: string;
}

// ── Etiquetas personalizadas, listas y filtros (M3.4, ADR-46) ──
export interface TagList {
  items: ContactTag[];
  /** `manage`: puede crear, renombrar y borrar etiquetas personalizadas. */
  access: { manage: boolean };
}
/** Filtros guardados de una lista dinámica (los mismos que acepta el listado). */
export interface SavedFilters {
  q?: string;
  owner?: string;
  source?: string;
  consent?: Consent;
  /** Id de la empresa (M10.2). */
  company?: string;
  /** Seguimiento con IA (ADR-87): `any` = en curso o en pausa, o un estado de la cadena. */
  follow_up?: 'any' | 'active' | 'paused' | 'finished_no_reply' | 'replied' | 'cancelled';
  /** Prospecto calificado (ADR-102) y el periodo en que se calificó. */
  qualified?: 'yes' | 'no';
  qualified_preset?: string;
  qualified_from?: string;
  qualified_to?: string;
  tag?: string[];
  cf?: string[];
  /** Fecha de creación y de actualización: un atajo relativo (se evalúa al abrir la lista) o un rango `AAAA-MM-DD`. */
  created_preset?: string;
  created_from?: string;
  created_to?: string;
  updated_preset?: string;
  updated_from?: string;
  updated_to?: string;
}
export interface SavedList {
  id: string;
  name: string;
  kind: 'dynamic' | 'fixed';
  filters: SavedFilters;
  columns: string[] | null;
  sort: { key: 'created_at' | 'updated_at' | 'name'; order: 'asc' | 'desc' } | null;
  shared: boolean;
  /** ¿Es mía? Si no, otra persona la compartió. */
  mine: boolean;
  /** Contactos de una lista fija que YO puedo ver; null en las dinámicas. */
  member_count: number | null;
  created_at: string;
  updated_at: string;
}

// ── Empresas, notas y tareas (M3.6, ADR-48) ──
export interface CompanyRef {
  id: string;
  name: string;
}
export interface CrmCompany extends CompanyRef {
  website: string | null;
  phone: string | null;
  email: string | null;
  /** Contactos vinculados que esta persona puede ver. */
  contact_count: number;
  created_at: string;
  updated_at: string;
}
export interface CrmCompanyList {
  items: CrmCompany[];
  next_cursor: string | null;
  /** `manage`: crear, editar, borrar empresas y vincular contactos (administrador). `write`: notas y tareas de la empresa. */
  access: { manage: boolean; write: boolean };
}
export interface CrmCompanyContact {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}
export interface Note {
  id: string;
  body: string;
  author: { id: string; name: string };
  edited_at: string | null;
  created_at: string;
  can_edit: boolean;
  can_delete: boolean;
}
/** Cómo se repite una tarea (F2, ADR-58). Días de la semana: 0 = domingo … 6 = sábado. */
export type TaskRecurrenceEnds = { kind: 'never' } | { kind: 'on'; date: string } | { kind: 'after'; count: number };
export interface TaskRecurrence {
  freq: 'daily' | 'weekly' | 'monthly';
  interval: number;
  weekdays: number[] | null;
  day_of_month: number | null;
  ends: TaskRecurrenceEnds;
  /** Qué ocurrencia de la serie es esta tarea (la primera es la 1). */
  occurrence_no: number;
  occurrences_created: number;
}
export interface Task {
  id: string;
  title: string;
  description: string | null;
  due_at: string | null;
  status: 'open' | 'done';
  completed_at: string | null;
  assignee: { id: string; name: string };
  contact: { id: string; name: string } | null;
  company: { id: string; name: string } | null;
  created_by: string;
  /** Aviso anticipado del vencimiento (15, 60 o 1440 minutos antes); null = al vencer. */
  remind_before_minutes: number | null;
  /** La regla, si la tarea pertenece a una serie que sigue activa. */
  recurrence: TaskRecurrence | null;
  /** Solo al completar una tarea que se repite: la siguiente (null si la serie terminó). */
  next_task?: Task | null;
  overdue: boolean;
  can_edit: boolean;
  can_complete: boolean;
  created_at: string;
  updated_at: string;
}
export interface TaskList {
  items: Task[];
  next_cursor: string | null;
  /** Solo en la primera página. */
  total: number | null;
  access: { view_all: boolean; write: boolean };
}

// ── Pipelines y etapas (M4.1, ADR-49) ──
export type StageKind = 'open' | 'won' | 'lost';
export type StageColor = 'blue' | 'teal' | 'violet' | 'amber' | 'green' | 'red' | 'pink' | 'gray';
export interface PipelineStage {
  id: string;
  name: string;
  position: number;
  kind: StageKind;
  is_hidden: boolean;
  color: StageColor;
  /** Oportunidades de la etapa que esta persona puede ver. */
  opportunity_count: number;
}
export interface Pipeline {
  id: string;
  name: string;
  position: number;
  appointment_stage_id: string | null;
  opportunity_count: number;
  /** También las etapas ocultas. */
  stages: PipelineStage[];
}
export interface PipelineList {
  items: Pipeline[];
  /** `manage`: configurar pipelines y etapas (administrador). `write`: operar oportunidades. `view_all`: ve las oportunidades de todos. */
  access: { manage: boolean; write: boolean; view_all: boolean };
}

// ── Oportunidades (M4.2, ADR-49) ──
export interface OpportunityContact {
  qualification?: QualificationSummary | null;
  id: string;
  name: string;
  email: string | null;
  /** Teléfono principal. */
  phone: string | null;
  source: string;
  tags: ContactTag[];
  /** Seguimiento con IA del contacto (ADR-87): la cadena vigente de una conversación abierta, o null. */
  follow_up?: { status: string; step: number; total: number } | null;
}
export interface Opportunity {
  id: string;
  pipeline_id: string;
  stage_id: string;
  status: StageKind;
  /** Texto con 2 decimales («1500.00»): el dinero no pasa por flotantes. */
  amount: string;
  currency: string;
  owner: { id: string; name: string } | null;
  lost_reason: string | null;
  closed_at: string | null;
  stage_entered_at: string;
  created_at: string;
  contact: OpportunityContact;
}
export interface OpportunityHistoryEntry {
  id: string;
  at: string;
  from_stage: { id: string; name: string } | null;
  to_stage: { id: string; name: string };
  user: { id: string; name: string } | null;
  origin: string;
}
export interface OpportunityDetail extends Opportunity {
  history: OpportunityHistoryEntry[];
}
export interface OpportunityPage {
  items: Opportunity[];
  next_cursor: string | null;
  access: { write: boolean; view_all: boolean };
}
export interface StageSummary {
  stage_id: string;
  count: number;
  total: string;
}

// ── Conexiones de canales (M5.1, ADR-50) ──
export interface Channel {
  id: string;
  provider: 'meta_cloud';
  /** WhatsApp oficial (API de Meta). Las conexiones por QR (no oficiales) llegarán en otro hito. */
  is_official: boolean;
  name: string;
  status: 'active' | 'disabled';
  /** Departamento por defecto: a dónde van las conversaciones nuevas de este número. */
  queue_id: string | null;
  waba_id: string;
  phone_number_id: string;
  display_phone: string | null;
  verified_name: string | null;
  /** Últimos 4 caracteres del token; el valor completo no se puede leer jamás. */
  token_last4: string | null;
  last_check_at: string | null;
  last_error: string | null;
  /** Última vez que Meta avisó de algo de este número (mensaje o estado): sirve para saber si el webhook está llegando. */
  last_event_at: string | null;
  created_at: string;
  updated_at: string;
}
export interface ChannelList {
  items: Channel[];
  /** `false`: la plataforma aún no tiene la clave de cifrado y no se pueden guardar conexiones. */
  vault: { available: boolean };
}
export interface ChannelInput {
  name: string;
  waba_id: string;
  phone_number_id: string;
  access_token: string;
  /** Departamento por defecto (opcional). */
  queue_id?: string | null;
}

// ── App de Meta propia de la empresa (ADR-80) ──
export interface MetaApp {
  app_id: string;
  app_name: string | null;
  /** Últimos 4 del App Secret; el valor completo no se puede leer jamás. */
  app_secret_last4: string | null;
  /** Token que se pega en Meta. null: lo guardado ya no se puede abrir y hay que volver a pegar el App Secret. */
  verify_token: string | null;
  webhook_path: string;
  /** Dirección completa; null si el servidor no tiene configurada su dirección pública. */
  webhook_url: string | null;
  /** Cuándo verificó Meta la dirección con el token vigente. */
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}
export interface MetaAppState {
  app: MetaApp | null;
  vault: { available: boolean };
}

// ── Colas y reparto (M5.3, ADR-07) ──
export type QueueMode = 'equal' | 'weighted' | 'load';
export interface QueueMember {
  user_id: string;
  name: string;
  role: string;
  /** ADR-101: es un agente de IA. */
  is_agent?: boolean;
  /** Por qué el agente no recibiría leads de este departamento ahora; null = puede recibirlos (o es una persona). */
  agent_problem?: 'inactive' | 'no_connection' | 'no_credits' | null;
  active: boolean;
  weight: number;
  /** Conversaciones abiertas que atiende ahora. */
  open_count: number;
  /** Conversaciones que recibió hoy de esta cola. */
  today_count: number;
}
/** Una foto de un producto (V26): un archivo de la biblioteca. La miniatura se pide aparte a la biblioteca. */
export interface ProductPhoto {
  asset_id: string;
  position: number;
  name: string;
  available: boolean;
  problem: 'archived' | 'unscanned' | null;
  usable_by_ai: boolean;
}
/** Producto o servicio del catálogo de una cola (M6.1). `price` es texto con 2 decimales en la moneda de la empresa. */
export interface QueueProduct {
  id: string;
  queue_id: string;
  name: string;
  kind: 'product' | 'service';
  price: string;
  active: boolean;
  /** Precio negociable: con el permiso «Cambiar el precio de productos negociables», el total de la venta se puede ajustar. */
  negotiable: boolean;
  description: string | null;
  photos: ProductPhoto[];
  created_at: string;
  updated_at: string;
}
export interface QueueProductList {
  items: QueueProduct[];
  currency: string;
  limits: { max_products: number; max_photos: number };
}
export interface Queue {
  id: string;
  name: string;
  /** Dato de ejemplo creado por el sistema (M10.6): se marca «Ejemplo». */
  is_sample?: boolean | undefined;
  color: string;
  distribution_on: boolean;
  mode: QueueMode;
  batch: number;
  daily_cap: number;
  only_unassigned: boolean;
  /** Con «respetar el horario» la cola no reparte mientras está cerrada: las conversaciones esperan «sin asignar» y se reparten al abrir (M5.5b). */
  respect_hours: boolean;
  /** Minutos de horario laboral sin respuesta tras los cuales se reasigna a otra persona de la cola; 0 = no reasigna. */
  reassign_minutes: number;
  /** Cuántas veces se reasigna una conversación como máximo. */
  max_rotations: number;
  /** Saludo que se envía al cliente al abrir una conversación nueva (M5.5c); null = no se envía. */
  greeting: string | null;
  /** Aviso que se envía al cliente que escribe con la cola cerrada (M5.5c); null = no se envía. */
  out_of_hours_message: string | null;
  /** Horas sin mensajes tras la última respuesta después de las cuales se finaliza sola una conversación «esperando al cliente»; 0 = no finalizar. */
  auto_close_hours: number;
  /** Horario propio de la cola (siempre los siete días); null = usa el de la empresa. */
  hours: WeekHours | null;
  /** ¿La cola está abierta ahora (con su horario o el de la empresa)? */
  open_now: boolean;
  /** Todas las personas que pueden recibir trabajo, con su estado en ESTA cola. */
  members: QueueMember[];
  /** Conexiones (oficiales y por QR) cuyo departamento es este; se eligen en «Conexiones que usan este departamento». */
  channels: Array<{ id: string; name: string; kind: 'channel' | 'qr' | 'social' }>;
  unassigned_count: number;
  created_at: string;
  updated_at: string;
}
export interface QueueList {
  items: Queue[];
  limits: { max_queues: number };
}
export interface QueueSimulation {
  sequence: Array<{ user_id: string; name: string }>;
  counts: Array<{ user_id: string; name: string; count: number }>;
  stopped_early: boolean;
}
export interface QueueSettings {
  name?: string;
  color?: string;
  distribution_on?: boolean;
  mode?: QueueMode;
  batch?: number;
  daily_cap?: number;
  only_unassigned?: boolean;
  respect_hours?: boolean;
  reassign_minutes?: number;
  max_rotations?: number;
  greeting?: string | null;
  out_of_hours_message?: string | null;
  auto_close_hours?: number;
}
export interface QueueMemberInput {
  user_id: string;
  active: boolean;
  weight: number;
}

// ── SLA, horario laboral y feriados (M5.5b, ADR-07/50) ──
export type WeekdayKey = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
/** Tramos «HH:MM»–«HH:MM» de un día; un día sin tramos está cerrado. */
export type DayHours = Array<[string, string]>;
/** El horario semanal tal como lo devuelve la API: siempre los siete días. */
export type WeekHours = Record<WeekdayKey, DayHours>;
export interface Holiday {
  id: string;
  /** AAAA-MM-DD. */
  date: string;
  name: string;
  yearly: boolean;
}
export interface SlaSettings {
  policy: { target_minutes: number; risk_minutes: number };
  /** Horario de la empresa; null = abierta siempre. */
  hours: WeekHours | null;
  holidays: Holiday[];
  time_zone: string;
  open_now: boolean;
}
/** Estado del cronómetro de respuesta de una conversación. */
export type SlaState = 'ok' | 'risk' | 'late' | 'paused' | 'done';
export interface ConversationSla {
  kind: 'first' | 'followup';
  state: SlaState;
  started_at: string;
  /** Fecha límite en tiempo abierto; null cuando ya se respondió. */
  due_at: string | null;
  /** Cuánto tardó en responder (tiempo abierto), si ya se respondió. */
  response_seconds: number | null;
}

// ── Inbox (M5.4, ADR-16/50) ──
export type ConversationStatus = 'unassigned' | 'pending' | 'working' | 'waiting' | 'closed';
/** Pestañas: `working` = trabajando y esperando al cliente · `pending` = «Pendientes»: por aceptar (y sin asignar para quien ve todo) · `closed` = finalizadas. */
export type InboxTab = 'working' | 'pending' | 'closed';
/** Cómo se relaciona quien consulta con la conversación: dueño, colaborador (con o sin permiso de responder) o supervisor (la ve porque ve todo). */
export type MyAccess = 'owner' | 'collaborator_reply' | 'collaborator_view' | 'supervisor';
/** Una persona con acceso a la conversación además de su dueño (M5.5, ADR-14). */
export interface Participant {
  user: { id: string; name: string };
  permission: 'reply' | 'view';
  added_by: { id: string; name: string } | null;
  added_at: string;
}
/** Qué hace el agente de IA en una conversación (M8.5). `idle`: no ha intervenido; `active` atiende; `paused` lo detuvo una persona o faltan créditos; `handed_off` pasó a una persona. */
export interface AgentStatus {
  agent: { id: string; name: string; suggestions_enabled: boolean } | null;
  state: 'idle' | 'active' | 'paused' | 'handed_off';
  reason: string | null;
  /** Con el agente activo: `out_of_hours` = espera el horario de atención. */
  outcome?: 'out_of_hours' | null;
  /** `no_credits`: reanudar no serviría todavía (sin créditos de IA disponibles). */
  resume_blocked?: 'no_credits' | null;
  can_control: boolean;
}

/** El seguimiento con IA de una conversación como dato (ADR-87). */
export type FollowUpStatus = 'active' | 'paused' | 'finished_no_reply' | 'replied' | 'cancelled';
export interface FollowUpChain {
  id: string;
  status: FollowUpStatus;
  /** `form`: la arrancó el envío de un formulario (ADR-98). */
  origin: 'auto' | 'manual' | 'form' | 'stage';
  /** ADR-99: el nombre de la etapa si es el seguimiento de una etapa. */
  stage?: string | null;
  /** Último paso enviado (0 = todavía ninguno). */
  step: number;
  total: number;
  next_send_at: string | null;
  silence_kind: 'never_replied' | 'stopped_replying';
  ended_reason: string | null;
  activated_by: { id: string; name: string } | null;
  started_at: string;
  ended_at: string | null;
  replied_at: string | null;
  replied_step: number | null;
  recovered: boolean;
  paused_at: string | null;
}
export interface FollowUpStep {
  position: number;
  mode: string;
  status: 'pending' | 'sent' | 'skipped' | 'cancelled' | 'upcoming';
  due_at: string | null;
  processed_at: string | null;
  reason: string | null;
}
export interface FollowUpPanel {
  chain: FollowUpChain | null;
  steps: FollowUpStep[];
  agent: { id: string; name: string } | null;
  /** Desde cuándo el último mensaje (del equipo o del agente) no tiene respuesta. */
  silent_since: string | null;
  can: { activate: boolean; pause: boolean; resume: boolean; cancel: boolean };
  /** Por qué no se puede activar (null si se puede o si ya hay una cadena viva). */
  block: { code: string; message: string } | null;
  preview: Array<{ position: number; mode: string; delay_minutes: number; estimated_at: string; outside_window: boolean; template?: string | null }>;
}

/** La marca del seguimiento con IA en la lista del Inbox (ADR-87): la cadena vigente de la conversación. */
export interface FollowUpMark {
  status: FollowUpStatus;
  /** El paso que dice el chip: el que sigue si está en curso o en pausa; el que respondió; el último enviado en lo demás. */
  step: number;
  total: number;
  next_send_at: string | null;
  silence_kind: 'never_replied' | 'stopped_replying';
  replied_step: number | null;
  replied_at: string | null;
  recovered: boolean;
}

export interface Conversation {
  /** Prospecto calificado (ADR-102) del contacto. */
  qualification?: QualificationSummary | null;
  id: string;
  status: ConversationStatus;
  unread_count: number;
  last_message_at: string | null;
  last_inbound_at: string | null;
  assigned_at: string | null;
  closed_at: string | null;
  created_at: string;
  contact: { id: string; name: string; phone: string | null };
  /** `is_agent`: la lleva un agente de IA (ADR-101). */
  owner: { id: string; name: string; is_agent?: boolean } | null;
  participants: Participant[];
  my_access: MyAccess;
  queue: { id: string; name: string; color: string } | null;
  /** `kind`: 'ghl' = canal de GoHighLevel (sin ventana de 24 h ni plantillas ni adjuntos); 'social' = cuenta conectada con Zernio (ADR-82; `network` dice cuál; plantillas solo en WhatsApp); omitido o 'whatsapp' = WhatsApp. */
  channel: { id: string; name: string; state: 'active' | 'disabled' | 'removed'; kind?: 'whatsapp' | 'ghl' | 'qr' | 'social'; network?: SocialPlatform; /** Solo WhatsApp por QR: `open` · `connecting` (no es una caída) · `down` (hay que volver a escanear el QR). */ session?: 'open' | 'connecting' | 'down' };
  tags: ContactTag[];
  /** ¿La destacó con la estrella quien consulta? (personal). */
  favorite?: boolean;
  last_message: { direction: 'in' | 'out'; kind: string; preview: string; status: string; at: string } | null;
  /** Ventana de 24 h de Meta para escribir libremente al cliente. `human_until` (solo Messenger e Instagram, ADR-82): pasadas las 24 h, hasta cuándo puede escribir una persona, a mano. */
  window: { open: boolean; expires_at: string | null; human_until?: string };
  /** Lo que la persona puede hacer; es solo ayuda de presentación, el servidor vuelve a verificarlo. */
  can: { reply: boolean; note: boolean; accept: boolean; take: boolean; close: boolean; transfer: boolean; share: boolean; delete?: boolean; set_queue?: boolean };
  /** El cronómetro de respuesta; null si no hay nada que medir (sin asignar, o finalizada sin respuesta). */
  sla: ConversationSla | null;
  /** El seguimiento con IA vigente de la conversación (ADR-87); null si nunca lo tuvo. Opcional: las respuestas de antes no lo traen. */
  follow_up?: FollowUpMark | null;
}
export interface ConversationList {
  items: Conversation[];
  next_cursor: string | null;
  /** Solo en la primera página. */
  counts: { working: number; pending: number; closed: number; unread: number } | null;
}
export type MessageStatus = 'received' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'internal';
export interface ChatAttachment {
  id: string;
  kind: string;
  mime_type: string;
  filename: string | null;
  size_bytes: number | null;
  scan_status: 'pending' | 'clean' | 'skipped' | 'infected' | 'error';
  error: string | null;
  url: string | null;
  expires_at: string | null;
}
/** La cita que un mensaje lleva (v13 S3.3): el mensaje al que responde, en pocas palabras. */
export interface ReplyQuote {
  id: string;
  direction: 'in' | 'out';
  sender_type: string;
  author: { id: string; name: string } | null;
  kind: string;
  /** Texto o pie recortado; null si no tiene (una imagen sin pie, una ubicación…). */
  text: string | null;
}

export interface PendingMessageChange {
  action: 'edit' | 'delete';
  state: 'pending' | 'failed';
  text: string | null;
  reason: string | null;
  expires_at: string;
  can_cancel: boolean;
}

export interface ChatMessage {
  id: string;
  /** Si este mensaje responde citando a otro (v13 S3.3). */
  reply_to?: ReplyQuote | null;
  /** Se reenvió desde otra conversación (solo se ve aquí). */
  forwarded?: boolean;
  direction: 'in' | 'out';
  sender_type: string;
  author: { id: string; name: string } | null;
  kind: string;
  text: string | null;
  media: { mime_type: string | null; filename: string | null } | null;
  attachment: ChatAttachment | null;
  extra: Record<string, unknown> | null;
  /** Reacción del cliente a este mensaje (un emoji), o null. */
  reaction: string | null;
  /** Reacción NUESTRA a este mensaje del cliente (M5.8). */
  my_reaction?: string | null;
  /** Transcripción por IA de una nota de voz del cliente (v13 S5b, ADR-70); puede contener errores. */
  transcript?: { text: string; seconds: number } | null;
  /** Si quien lo escribió lo corrigió después (WhatsApp por QR); `hidden`: el texto nuevo solo se ve en WhatsApp. */
  edited?: { at: string; hidden: boolean } | null;
  /** Se eliminó para todos (WhatsApp por QR): cuándo. Aquí se conserva, marcado. */
  deleted_at?: string | null;
  /** El cliente lo borró «para todos» en su WhatsApp: el contenido sigue a la vista. */
  client_deleted_at?: string | null;
  /** Hasta cuándo puede quien consulta editarlo o eliminarlo en WhatsApp; null si no puede. */
  edit_until?: string | null;
  delete_until?: string | null;
  /** Edición o eliminación que espera a WhatsApp, o que no se pudo (ADR-84). */
  pending_change?: PendingMessageChange | null;
  status: MessageStatus;
  error: string | null;
  sent_at: string;
  /** Cuándo salió hacia el proveedor (solo salientes) y cuándo se guardó aquí: para «Info. del mensaje». */
  dispatched_at?: string | null;
  created_at?: string;
  delivered_at: string | null;
  read_at: string | null;
  is_note: boolean;
  /** Personas mencionadas con «@» en una nota (F1, ADR-57). */
  mentions?: Array<{ user_id: string; name: string }>;
  /** Si es una plantilla (M5.6a): cuál y sus botones; el texto armado va en `text`. */
  template: { name: string; language: string; category: string; buttons: TemplateButton[] } | null;
}
/** Una persona a la que se puede mencionar en una nota; `can_view` false = aún no ve la conversación (se muestra desactivada: mencionar no da acceso). */
export interface MentionOption {
  id: string;
  name: string;
  can_view: boolean;
}
/** Un aviso del centro de avisos: menciones en notas (F1, ADR-57) y avisos de tareas (F2, ADR-58). */
export interface AppNotification {
  /** Solo en «prospecto calificado» (ADR-102). */
  qualification?: QualificationSummary | null;
  id: string;
  type: 'mention' | 'contact_qualified' | 'follow_up_replied' | 'task_assigned' | 'task_due' | 'calendar_reconnect' | 'sale_created' | 'connection_health' | 'appointment_unassigned' | 'appointment_assigned' | 'appointment_changed' | 'appointment_clash' | 'meta_events_stuck';
  created_at: string;
  read_at: string | null;
  /** Null en un aviso de vencimiento o de una tarea que creó el sistema. */
  actor: { id: string; name: string } | null;
  /** Solo en las menciones. */
  conversation: { id: string; contact: { id: string; name: string } } | null;
  message_id: string | null;
  excerpt: string | null;
  /** Solo en los avisos de tareas. */
  task: { id: string; title: string; due_at: string | null; status: 'open' | 'done'; contact_id: string | null } | null;
  /** Solo en los avisos de una venta nueva (v13 S4.2). Opcional: los avisos de antes no lo traen. */
  sale?: { id: string; product: string; amount: string; currency: string; seller: { id: string; name: string } | null; contact: { id: string; name: string } } | null;
  /** Solo en las alertas de una conexión (v19 B1). Opcional: los avisos de antes no lo traen. */
  connection?: { id: string; name: string; reason: 'lag' | 'silent' | 'failed' | 'backlog' | 'token_rejected' } | null;
  /** Solo en los avisos de citas (V28). Opcional: los avisos de antes no lo traen. */
  appointment?: { id: string; kind: string; starts_at: string; status: 'scheduled' | 'completed' | 'cancelled'; contact: { id: string; name: string } } | null;
}
export interface NotificationPage {
  items: AppNotification[];
  next_cursor: string | null;
  /** Solo en la primera página. */
  unread: number | null;
}
export interface ChatMessagePage {
  /** De la más antigua a la más reciente. */
  items: ChatMessage[];
  /** Para pedir los más antiguos; null si ya no hay más. */
  next_cursor: string | null;
}
/** Una persona a la que se puede transferir o con la que se puede compartir (M5.5). `in_queue` null = la conversación no tiene cola. */
export interface PersonOption {
  id: string;
  name: string;
  role: string;
  open_count: number;
  in_queue: boolean | null;
  is_owner: boolean;
  is_self: boolean;
  collaborator: 'reply' | 'view' | null;
  /** ADR-101: un agente de IA (solo se le puede transferir) y, si no puede recibirla ahora, por qué. */
  is_agent?: boolean;
  problem?: 'inactive' | 'no_connection' | 'not_member' | 'no_credits' | null;
}
export interface TransferOptions {
  items: PersonOption[];
  queue: { id: string; name: string } | null;
  can: { transfer: boolean; share: boolean };
}
export interface TransferResult {
  id: string;
  status: ConversationStatus;
  owner: { id: string; name: string };
  /** ¿Quien la transfirió sigue viéndola? */
  still_visible: boolean;
}
export interface RevokeResult {
  id: string;
  user_id: string;
  revoked: true;
  still_visible: boolean;
}
// ── Plantillas de WhatsApp (M5.6a, ADR-50) ──
export interface TemplateButton {
  type: string;
  text: string;
  url: string | null;
  phone: string | null;
}
/** Una variable que la plantilla pide: `id` es la clave con la que se envía su valor (`body:1`, `header:1`, `button:0:1`). */
export interface TemplateVariable {
  id: string;
  part: 'header' | 'body' | 'button';
  key: string;
  buttonIndex: number | null;
  example: string | null;
}
export interface Template {
  id: string;
  channel_id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  parameter_format: string;
  header: { format: string; text: string | null } | null;
  body: string;
  footer: string | null;
  buttons: TemplateButton[];
  variables: TemplateVariable[];
  /** ¿Se puede enviar desde el Inbox? Si no, `unsupported_reason` dice por qué. */
  sendable: boolean;
  unsupported_reason: string | null;
  /** El archivo que pide el encabezado (imagen, video o documento); null si no lleva (ADR-86). */
  header_media: 'image' | 'video' | 'document' | null;
  /** ¿Se puede enviar desde una conversación del Inbox, eligiendo el archivo? (`sendable` no cuenta las plantillas con archivo.) */
  inbox_sendable: boolean;
  inbox_unsupported_reason: string | null;
  /** El archivo de la biblioteca que se propone al enviarla; null si no hay o ya no sirve. */
  default_media: { asset_id: string; name: string; format: 'image' | 'video' | 'document' } | null;
  rejected_reason: string | null;
  synced_at: string;
}
/** Mensaje programado (M5.6c, ADR-50): un texto que sale solo a una hora, dentro de la ventana de 24 h. `reason` explica por qué no salió. */
/** Ventana para editar antes de enviar (ADR-83): un texto que todavía no salió. `held` lo distingue de un mensaje ya creado en la respuesta de «enviar». */
export interface HeldMessage {
  held: true;
  id: string;
  text: string;
  reply_to_message_id: string | null;
  status: 'waiting' | 'editing' | 'unsent' | 'sent' | 'discarded';
  reason: string | null;
  send_after: string;
  /** Segundos que faltaban según el servidor al responder. */
  seconds_left: number;
  delay_seconds: number;
  message_id: string | null;
  mine: boolean;
}

/** Las ventanas que cada persona puede elegir, en segundos (0 = apagada). */
export type SendDelay = 0 | 10 | 30 | 60;

export interface ScheduledMessage {
  id: string;
  text: string;
  send_at: string;
  status: 'scheduled' | 'sent' | 'cancelled' | 'failed';
  reason: string | null;
  created_at: string;
  resolved_at: string | null;
  author: { id: string; name: string };
  mine: boolean;
  can_cancel: boolean;
}

/** Un mensaje programado en la vista global (M5.10), con la conversación a la que pertenece. */
export interface ScheduledListItem extends ScheduledMessage {
  conversation: { id: string; channel_name: string; contact: { id: string; name: string } };
}
export interface ScheduledPageData {
  items: ScheduledListItem[];
  next_cursor: string | null;
  /** Solo en la primera página. */
  counts: { scheduled: number; not_sent: number; sent: number } | null;
}

/** Respuesta rápida (M5.6b, ADR-50): texto guardado que se inserta con `/atajo`. El texto trae las variables sin resolver. */
export interface QuickReply {
  id: string;
  shortcut: string;
  body: string;
  shared: boolean;
  mine: boolean;
  can_edit: boolean;
  variables: string[];
  updated_at: string;
  /** Archivos de la biblioteca, en orden (V25). Vacío o ausente: solo texto. */
  assets?: QuickReplyAsset[];
}
export interface QuickReplyAsset {
  id: string;
  kind: string;
  size_bytes: number;
  /** null en una conversación: el chat nunca muestra nombres de archivo. */
  name: string | null;
  usable_by_advisors: boolean;
  problem: 'archived' | 'not_for_advisors' | 'unscanned' | null;
}
export interface QuickReplyList {
  items: QuickReply[];
  access: { share: boolean; attach?: boolean };
  built_in_variables: Array<{ key: string; label: string }>;
}
/** Una respuesta lista para insertar en una conversación: `text` ya trae lo que se pudo resolver y `missing` lo que falta. */
export interface ResolvedQuickReply extends QuickReply {
  text: string;
  missing: string[];
}
export interface TemplateList {
  items: Template[];
  synced_at: string | null;
  sync_error: string | null;
}
/** Una conexión de WhatsApp que puede tener plantillas (82.4a): oficial (`meta`) o cuenta conectada con Zernio. `connected: false`: se ven las que había. */
export interface TemplateChannel {
  id: string;
  name: string;
  via: 'meta' | 'zernio';
  detail: string | null;
  connected: boolean;
  synced_at: string | null;
  sync_error: string | null;
}
/** Una plantilla nueva tal como la pide el servidor (82.4a). */
export interface NewTemplateInput {
  name: string;
  language: string;
  category: 'utility' | 'marketing';
  header: { text: string; example?: string } | null;
  body: { text: string; examples: string[] };
  footer: string | null;
  buttons: Array<{ type: 'quick_reply' | 'url' | 'phone' | 'request_contact'; text: string; url?: string; phone?: string }>;
}
export interface TemplateSync {
  synced_at: string;
  total: number;
  added: number;
  updated: number;
  removed: number;
}

export interface InboxOptions {
  queues: Array<{ id: string; name: string; color: string }>;
  channels: Array<{ id: string; name: string; state: 'active' | 'disabled' }>;
  /** Solo para quien ve todas las conversaciones. */
  owners: Array<{ id: string; name: string }>;
  /** Agentes de IA que integran un departamento o llevan alguna conversación (ADR-101). */
  agents?: Array<{ id: string; name: string }>;
  tags: ContactTag[];
}
export interface InboxFilters {
  tab: InboxTab;
  q: string;
  owner: string;
  queue: string;
  channel: string;
  tag: string;
  unread: boolean;
  /** «Recientes» (v10): solo las de las últimas 24 h (por el último mensaje). Se aplica en el navegador sobre lo ya cargado: el servidor no tiene ese filtro. */
  recent: boolean;
  /** «Destacadas» (v10b, ADR-66): solo las que ESTA persona marcó con la estrella (personal; lo filtra el servidor). */
  favorite: boolean;
  /** «Con el agente IA» (ADR-101): solo las que lleva un agente de IA. */
  agent: boolean;
  /** Por el cronómetro de respuesta: `late` vencidas · `risk` en riesgo · `ok` al día; vacío = todas. */
  sla: '' | 'late' | 'risk' | 'ok';
  /** Seguimiento con IA (ADR-87): `any` = en curso o en pausa; o un estado en concreto; vacío = todas. */
  followUp: '' | 'any' | 'active' | 'paused' | 'finished_no_reply' | 'replied';
  /** El paso que dice la marca (1 a 5); vacío = cualquiera. */
  followUpStep: '' | '1' | '2' | '3' | '4' | '5';
  /** Si el cliente nunca había respondido o dejó de responder; vacío = cualquiera. */
  followUpSilence: '' | 'never_replied' | 'stopped_replying';
}

// ── Usuarios del equipo (M10.3–M10.4, ADR-56) ──────────────────────────────────────────────
export type TeamRole = 'client_admin' | 'advisor';
export type TeamStatus = 'active' | 'deactivated';
export interface TeamDepartment { id: string; name: string; color: string }
export interface TeamMember {
  user_id: string;
  name: string;
  email: string;
  phone: string | null;
  role: TeamRole;
  status: TeamStatus;
  joined_at: string;
  deactivated_at: string | null;
  custom_permissions: boolean;
  last_access_at: string | null;
  departments: TeamDepartment[];
}
export interface PermissionOverrides { grant: string[]; deny: string[] }
export interface TeamMemberFull extends TeamMember {
  hours: WeekHours | null;
  overrides: PermissionOverrides;
  /** Lo que da la plantilla del rol, sin ajustes. */
  template: string[];
  /** Lo que realmente puede hacer hoy. */
  effective: string[];
  open_conversations: number;
}
export interface TeamInvitation {
  id: string;
  email: string;
  role: TeamRole;
  expires_at: string;
  expired: boolean;
  sent_count: number;
  last_sent_at: string;
  setup: { grant: string[]; deny: string[]; queue_ids: string[] };
}
export interface TeamList { items: TeamMember[]; invitations: TeamInvitation[] }
export interface InviteResult { id: string; email: string; delivery: 'sent' | 'unavailable' | 'failed'; invite_url?: string }
export type PermissionReach = 'own' | 'all' | 'config';
export interface PermissionItem {
  key: string;
  label: string;
  hint: string;
  reach: PermissionReach;
  in_role: { client_admin: boolean; advisor: boolean };
  grantable_to_advisor: boolean;
  /** ¿Puede quien consulta concederlo? */
  holder_can_grant: boolean;
}
export interface PermissionGroup { id: string; label: string; items: PermissionItem[] }
export interface PermissionCatalog {
  roles: Array<{ id: TeamRole; label: string; description: string }>;
  groups: PermissionGroup[];
}
/** Restablecer el acceso de una persona (ADR-71). El enlace NUNCA viaja aquí: llega solo al correo de la persona. */
export interface AccessResetResult {
  user_id: string;
  sessions_revoked: number;
  email_hint: string;
  mail_sent: boolean;
  notified: number;
}
export interface AccessResetItem {
  id: string;
  actor: { email: string; name: string | null };
  actor_role: 'client_admin' | 'agency' | 'super_admin';
  actor_org: { id: string; name: string } | null;
  organization: { id: string; name: string } | null;
  target: { id: string; email_hint: string; name: string | null };
  reason: string | null;
  sessions_revoked: number;
  mail_sent: boolean;
  created_at: string;
}
export interface AccessResetList { items: AccessResetItem[]; next_cursor: string | null }

export interface LeaveInput { conversations: { action: 'transfer' | 'unassign'; to_user_id?: string } }
export interface LeaveResult {
  user_id: string;
  status: 'deactivated' | 'removed';
  conversations: { action: 'transfer' | 'unassign'; moved: number; to_user_id: string | null };
  collaborations_removed: number;
  sessions_revoked: number;
}

/** Facebook, Instagram y WhatsApp conectados por Zernio (ADR-82). */
export type SocialPlatform = 'facebook' | 'instagram' | 'whatsapp';
export interface SocialAccount {
  id: string;
  platform: SocialPlatform;
  username: string | null;
  display_name: string | null;
  status: 'connected' | 'needs_reconnect' | 'disconnected';
  connected_at: string;
  last_check_at: string | null;
  /** La conexión de la bandeja de esta cuenta, para ponerle departamento; null hasta que se crea. */
  channel?: { id: string; queue_id: string | null } | null;
}
export interface SocialOverview {
  available: boolean;
  unavailable_reason: 'provider' | 'encryption' | 'base_url' | 'platform_credentials' | null;
  limit: number;
  used: number;
  accounts: SocialAccount[];
}
