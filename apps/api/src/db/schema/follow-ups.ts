import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { agents } from './ai-agents';
import { automations } from './automations';
import { channelAccounts } from './channels';
import { contacts } from './crm';
import { conversations } from './conversations';
import { pipelineStages } from './pipelines';
import { tenantTable } from './helpers';
import { users } from './identity';
import { messageTemplates } from './templates';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Seguimientos automáticos de un agente de IA (v11 S5, ADR-68). Una fila por agente para `stopped_replying` («El contacto dejó de responder») y una por agente y etapa para `stage` («La oportunidad entra
 * en una etapa», ADR-99). La llave de cada secuencia es `scenario`: `stopped_replying` o `stage:<id de la etapa>` (así el índice único de siempre sirve para las dos). Sin DELETE: se apaga con `enabled`.
 * La secuencia de pasos vive en `agent_follow_up_steps`.
 */
export const agentFollowUps = tenantTable(
  'agent_follow_ups',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    agentId: uuid('agent_id').notNull(),
    scenario: text('scenario').notNull().default('stopped_replying'),
    /** ADR-99: la etapa de una secuencia `stage` (nulo en `stopped_replying`). */
    stageId: uuid('stage_id'),
    /** ADR-99: una secuencia de etapa también sale en chats que ya atiende una persona. */
    includeAttended: boolean('include_attended').notNull().default(false),
    enabled: boolean('enabled').notNull().default(false),
    /** ADR-87: si el agente arma solo una cadena cuando responde (`true`, como siempre) o la secuencia se usa solo cuando una persona la activa en una conversación. */
    autoStart: boolean('auto_start').notNull().default(true),
    updatedBy: uuid('updated_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_ups_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_follow_ups_stage_fk', columns: [t['organizationId']!, t['stageId']!], foreignColumns: [pipelineStages.organizationId, pipelineStages.id] }),
    uniqueIndex('agent_follow_ups_agent_scenario_uq').on(t['organizationId']!, t['agentId']!, t['scenario']!),
    check('agent_follow_ups_scenario_valid', sql`(${t['stageId']!} IS NULL AND ${t['scenario']!} = 'stopped_replying') OR (${t['stageId']!} IS NOT NULL AND ${t['scenario']!} = 'stage:' || ${t['stageId']!}::text)`),
  ],
);

/**
 * Los pasos de la secuencia (hasta 5). Cada uno espera `delay_minutes` (de 5 minutos a 7 días) desde el mensaje anterior y hace una de estas cosas, o las dos: enviar un mensaje (`ai`: lo escribe la IA al
 * momento; `fixed_text`: un texto con variables) y/o iniciar una automatización existente (`start_automation_id`). Al guardar la secuencia se reemplaza entera (por eso esta tabla sí lleva DELETE: son filas de
 * configuración, no historial; lo que ocurrió queda en `agent_follow_up_runs`).
 */
export const agentFollowUpSteps = tenantTable(
  'agent_follow_up_steps',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    followUpId: uuid('follow_up_id').notNull(),
    position: smallint('position').notNull(),
    delayMinutes: integer('delay_minutes').notNull(),
    /** `ai`: la IA escribe el mensaje · `fixed_text`: texto fijo con variables · `none`: no envía mensaje (solo inicia una automatización). */
    mode: text('mode').notNull(),
    fixedText: text('fixed_text'),
    startAutomationId: uuid('start_automation_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_up_steps_follow_up_fk', columns: [t['organizationId']!, t['followUpId']!], foreignColumns: [agentFollowUps.organizationId, agentFollowUps.id] }),
    foreignKey({ name: 'agent_follow_up_steps_automation_fk', columns: [t['organizationId']!, t['startAutomationId']!], foreignColumns: [automations.organizationId, automations.id] }),
    uniqueIndex('agent_follow_up_steps_position_uq').on(t['followUpId']!, t['position']!),
    check('agent_follow_up_steps_position_valid', sql`${t['position']!} BETWEEN 1 AND 5`),
    check('agent_follow_up_steps_delay_valid', sql`${t['delayMinutes']!} BETWEEN 5 AND 10080`),
    check('agent_follow_up_steps_mode_valid', sql`${t['mode']!} IN ('ai', 'fixed_text', 'none')`),
    check('agent_follow_up_steps_text_valid', sql`(${t['mode']!} = 'fixed_text' AND ${t['fixedText']!} IS NOT NULL AND length(btrim(${t['fixedText']!})) BETWEEN 1 AND 1000) OR (${t['mode']!} <> 'fixed_text' AND ${t['fixedText']!} IS NULL)`),
    check('agent_follow_up_steps_does_something', sql`${t['mode']!} <> 'none' OR ${t['startAutomationId']!} IS NOT NULL`),
  ],
);

/**
 * La plantilla aprobada de respaldo de un paso (ADR-94): sale cuando el paso cae fuera de la ventana de 24 h de WhatsApp. Las plantillas son de UNA conexión, así que hay a lo sumo una por paso y conexión.
 * Se reemplaza entera al guardar la secuencia (por eso lleva DELETE, como los pasos). `params` son los valores de sus variables, con `{{primer_nombre}}`, `{{nombre}}` y `{{mi_nombre}}` si se quiere.
 */
export const agentFollowUpStepTemplates = tenantTable(
  'agent_follow_up_step_templates',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    followUpId: uuid('follow_up_id').notNull(),
    stepPosition: smallint('step_position').notNull(),
    channelAccountId: uuid('channel_account_id').notNull(),
    templateId: uuid('template_id').notNull(),
    params: jsonb('params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** ADR-100: la plantilla alternativa, por si la primera no se puede enviar (pausada, borrada o sin un dato). */
    backupTemplateId: uuid('backup_template_id'),
    backupParams: jsonb('backup_params').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_up_step_templates_backup_fk', columns: [t['organizationId']!, t['backupTemplateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    foreignKey({ name: 'agent_follow_up_step_templates_follow_up_fk', columns: [t['organizationId']!, t['followUpId']!], foreignColumns: [agentFollowUps.organizationId, agentFollowUps.id] }),
    foreignKey({ name: 'agent_follow_up_step_templates_channel_fk', columns: [t['organizationId']!, t['channelAccountId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    foreignKey({ name: 'agent_follow_up_step_templates_template_fk', columns: [t['organizationId']!, t['templateId']!], foreignColumns: [messageTemplates.organizationId, messageTemplates.id] }),
    uniqueIndex('agent_follow_up_step_templates_slot_uq').on(t['organizationId']!, t['followUpId']!, t['stepPosition']!, t['channelAccountId']!),
    check('agent_follow_up_step_templates_position_valid', sql`${t['stepPosition']!} BETWEEN 1 AND 5`),
  ],
);

/**
 * Una CADENA de seguimiento de una conversación (ADR-87): el dato que ven la lista, los filtros, las reglas y los reportes. Una fila por cadena (no por conversación) para no perder historia: la vigente
 * de cada conversación lleva `is_current` (índice único parcial). Nace sola cuando el agente responde (`origin = auto`) o cuando una persona la activa en una conversación (`manual`) o la arranca el envío de un formulario (`form`, ADR-98). Los pasos que la
 * componen son las filas de `agent_follow_up_runs`. Sin DELETE. Las transiciones las hace SOLO `FollowUpStateService`, en la misma transacción que las causa.
 * `status`: `active` · `paused` (la pausó una persona) · `finished_no_reply` (la secuencia corrió completa sin respuesta) · `replied` (el cliente escribió) · `cancelled` (con `ended_reason`).
 * `silence_kind` se calcula UNA vez al armarla: `never_replied` (el contacto jamás escribió en esa conversación) o `stopped_replying`. `chain_inbound_at` es la clave con que se enlazan los pasos.
 */
export const agentFollowUpChains = tenantTable(
  'agent_follow_up_chains',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    conversationId: uuid('conversation_id').notNull(),
    contactId: uuid('contact_id').notNull(),
    agentId: uuid('agent_id').notNull(),
    /** ADR-99: la secuencia con que corre la cadena (nulo en las cadenas anteriores: la de «dejó de responder» del agente). */
    followUpId: uuid('follow_up_id'),
    origin: text('origin').notNull().default('auto'),
    activatedBy: uuid('activated_by').references(() => users.id),
    status: text('status').notNull().default('active'),
    totalSteps: smallint('total_steps').notNull(),
    lastStepSent: smallint('last_step_sent').notNull().default(0),
    nextSendAt: ts('next_send_at'),
    silenceKind: text('silence_kind').notNull(),
    chainInboundAt: ts('chain_inbound_at').notNull(),
    endedReason: text('ended_reason'),
    startedAt: ts('started_at').notNull().defaultNow(),
    endedAt: ts('ended_at'),
    repliedAt: ts('replied_at'),
    repliedStep: smallint('replied_step'),
    /** El cliente respondió DESPUÉS de que la secuencia terminó sin respuesta (dentro de la ventana de recuperación). */
    recovered: boolean('recovered').notNull().default(false),
    pausedAt: ts('paused_at'),
    pausedBy: uuid('paused_by').references(() => users.id),
    isCurrent: boolean('is_current').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_up_chains_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_follow_up_chains_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'agent_follow_up_chains_contact_fk', columns: [t['organizationId']!, t['contactId']!], foreignColumns: [contacts.organizationId, contacts.id] }),
    foreignKey({ name: 'agent_follow_up_chains_follow_up_fk', columns: [t['organizationId']!, t['followUpId']!], foreignColumns: [agentFollowUps.organizationId, agentFollowUps.id] }),
    check('agent_follow_up_chains_origin_valid', sql`${t['origin']!} IN ('auto', 'manual', 'form', 'stage')`),
    check('agent_follow_up_chains_status_valid', sql`${t['status']!} IN ('active', 'paused', 'finished_no_reply', 'replied', 'cancelled')`),
    check('agent_follow_up_chains_silence_valid', sql`${t['silenceKind']!} IN ('never_replied', 'stopped_replying')`),
    check('agent_follow_up_chains_steps_valid', sql`${t['totalSteps']!} BETWEEN 1 AND 5 AND ${t['lastStepSent']!} BETWEEN 0 AND ${t['totalSteps']!}`),
    check('agent_follow_up_chains_reason_len', sql`${t['endedReason']!} IS NULL OR length(${t['endedReason']!}) <= 80`),
    // Una cadena viva no ha terminado; las demás sí. Pausada ⇔ tiene hora de pausa. Respondió ⇒ tiene hora de respuesta. Manual ⇒ dice quién la activó
    check('agent_follow_up_chains_live_shape', sql`(${t['status']!} IN ('active', 'paused')) = (${t['endedAt']!} IS NULL)`),
    check('agent_follow_up_chains_paused_shape', sql`(${t['status']!} = 'paused') = (${t['pausedAt']!} IS NOT NULL)`),
    check('agent_follow_up_chains_replied_shape', sql`${t['status']!} <> 'replied' OR (${t['repliedAt']!} IS NOT NULL AND ${t['repliedStep']!} IS NOT NULL)`),
    check('agent_follow_up_chains_manual_shape', sql`${t['origin']!} <> 'manual' OR ${t['activatedBy']!} IS NOT NULL`),
    // La cadena vigente de cada conversación: una sola (y la lista une contra ella con un índice)
    uniqueIndex('agent_follow_up_chains_current_uq').on(t['organizationId']!, t['conversationId']!).where(sql`${t['isCurrent']!}`),
    index('agent_follow_up_chains_status_idx').on(t['organizationId']!, t['status']!).where(sql`${t['isCurrent']!}`),
    index('agent_follow_up_chains_contact_idx').on(t['organizationId']!, t['contactId']!).where(sql`${t['isCurrent']!}`),
    index('agent_follow_up_chains_agent_idx').on(t['organizationId']!, t['agentId']!, t['startedAt']!),
  ],
);

/**
 * Lo que ocurre en cada conversación (v11 S5, ADR-68): un paso programado o ya resuelto. **Un solo paso pendiente por conversación y escenario** (índice único parcial) y **una sola vez cada paso de cada cadena**
 * (índice único): repetir o reintentar nunca duplica. `chain_inbound_at` es la hora del último mensaje del cliente al armar la cadena: cada mensaje del cliente gana a lo sumo UNA cadena. `anchor_at` es la hora del
 * mensaje (de la IA o del paso anterior) desde el que se cuenta la espera; `owner_id` es el responsable al armarla (si cambia, se cancela). Sin DELETE.
 */
export const agentFollowUpRuns = tenantTable(
  'agent_follow_up_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    agentId: uuid('agent_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    scenario: text('scenario').notNull().default('stopped_replying'),
    chainInboundAt: ts('chain_inbound_at').notNull(),
    anchorAt: ts('anchor_at').notNull(),
    /** ADR-87: la cadena a la que pertenece este paso. */
    chainId: uuid('chain_id').notNull(),
    ownerId: uuid('owner_id').references(() => users.id),
    stepPosition: smallint('step_position').notNull(),
    dueAt: ts('due_at').notNull(),
    /** `pending` → `sent` (salió el mensaje y/o se inició la automatización) | `skipped` (no se pudo, con motivo) | `cancelled` (ya no hacía falta, con motivo). */
    status: text('status').notNull().default('pending'),
    reason: text('reason'),
    /** Arrendamiento de la tarea que lo está procesando (una tarea que murió a medias se retoma). */
    processingStartedAt: ts('processing_started_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    processedAt: ts('processed_at'),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_up_runs_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_follow_up_runs_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    foreignKey({ name: 'agent_follow_up_runs_chain_fk', columns: [t['organizationId']!, t['chainId']!], foreignColumns: [agentFollowUpChains.organizationId, agentFollowUpChains.id] }),
    index('agent_follow_up_runs_chain_idx').on(t['organizationId']!, t['chainId']!),
    uniqueIndex('agent_follow_up_runs_step_uq').on(t['organizationId']!, t['conversationId']!, t['scenario']!, t['chainInboundAt']!, t['stepPosition']!),
    uniqueIndex('agent_follow_up_runs_one_pending_uq').on(t['organizationId']!, t['conversationId']!).where(sql`${t['status']!} = 'pending'`),
    index('agent_follow_up_runs_due_idx').on(t['organizationId']!, t['status']!, t['dueAt']!),
    check('agent_follow_up_runs_scenario_valid', sql`${t['scenario']!} IN ('stopped_replying', 'stage')`),
    check('agent_follow_up_runs_step_valid', sql`${t['stepPosition']!} BETWEEN 1 AND 5`),
    check('agent_follow_up_runs_status_valid', sql`${t['status']!} IN ('pending', 'sent', 'skipped', 'cancelled')`),
    check('agent_follow_up_runs_reason_len', sql`${t['reason']!} IS NULL OR length(${t['reason']!}) <= 80`),
  ],
);

/**
 * Archivos de los pasos MANUALES (texto fijo) del seguimiento (v15, ADR-68). Un archivo se sube a la secuencia del agente (`follow_up_id`) y, al guardar la secuencia, se asigna a un paso por su posición
 * (`step_position`) y orden (`sort_order`): como guardar reemplaza los pasos, el archivo NO cuelga del id del paso. Sin asignar (`step_position` nulo) vence a las 24 h. `state = 'expired'` (quitado del paso,
 * agente borrado o sin asignar) → la tarea borra el objeto del almacenamiento y deja `storage_key` en nulo. Cada envío COPIA el archivo a un adjunto propio del mensaje (así un archivo quitado después no
 * rompe lo que ya se envió). Sin DELETE. El contenido y el nombre nunca van a logs ni a la auditoría.
 */
export const agentFollowUpFiles = tenantTable(
  'agent_follow_up_files',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    followUpId: uuid('follow_up_id').notNull(),
    stepPosition: smallint('step_position'),
    sortOrder: smallint('sort_order').notNull().default(0),
    kind: text('kind').notNull(),
    mimeType: text('mime_type').notNull(),
    filename: text('filename').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    storageKey: text('storage_key'),
    checksum: text('checksum').notNull(),
    scanStatus: text('scan_status').notNull(),
    state: text('state').notNull().default('ready'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_follow_up_files_follow_up_fk', columns: [t['organizationId']!, t['followUpId']!], foreignColumns: [agentFollowUps.organizationId, agentFollowUps.id] }),
    check('agent_follow_up_files_kind_valid', sql`${t['kind']!} IN ('image', 'video', 'audio', 'document')`),
    check('agent_follow_up_files_state_valid', sql`${t['state']!} IN ('ready', 'expired')`),
    check('agent_follow_up_files_scan_valid', sql`${t['scanStatus']!} IN ('clean', 'skipped')`),
    check('agent_follow_up_files_step_valid', sql`${t['stepPosition']!} IS NULL OR ${t['stepPosition']!} BETWEEN 1 AND 5`),
    check('agent_follow_up_files_order_valid', sql`${t['sortOrder']!} BETWEEN 0 AND 2`),
    check('agent_follow_up_files_size_valid', sql`${t['sizeBytes']!} BETWEEN 1 AND 104857600`),
    check('agent_follow_up_files_name_len', sql`length(${t['filename']!}) BETWEEN 1 AND 200 AND length(${t['mimeType']!}) BETWEEN 3 AND 127`),
    check('agent_follow_up_files_ready_has_key', sql`${t['state']!} <> 'ready' OR ${t['storageKey']!} IS NOT NULL`),
    uniqueIndex('agent_follow_up_files_slot_uq').on(t['followUpId']!, t['stepPosition']!, t['sortOrder']!).where(sql`${t['state']!} = 'ready' AND ${t['stepPosition']!} IS NOT NULL`),
    index('agent_follow_up_files_follow_up_idx').on(t['organizationId']!, t['followUpId']!, t['state']!),
  ],
);
