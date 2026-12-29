import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, numeric, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '@sales-smart/shared';
import { agendas, appointmentTypes } from './agendas';
import { channelAccounts } from './channels';
import { conversations } from './conversations';
import { tenantTable } from './helpers';
import { users } from './identity';
import { knowledgeDocuments } from './ai-knowledge';
import { queues } from './queues';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Agente de IA de la empresa (M8.3, ADR-20/53). Su personalidad, objetivo e información adicional van en TRES bloques de texto con variables `{{…}}`; el modelo se elige de la lista de la plataforma
 * (`ai_model_prices`, validado al guardar). `active` decide si puede responder (M8.5); un agente nuevo nace apagado. Los ajustes de comportamiento (dividir respuestas, transferir a una persona,
 * 24/7) se guardan aquí y se aplican cuando el agente responde en vivo. Borrado lógico; el nombre es único entre los vigentes de la empresa.
 */
export const agents = tenantTable(
  'agents',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    /** Qué hace el agente, en una línea («Asesora de ventas de cursos»). */
    role: text('role'),
    /** Clave de la foto en el almacenamiento privado (`org/<empresa>/agents/<id>/<uuid>`); se entrega con URL firmada. */
    photoKey: text('photo_key'),
    /** Color de portada de la tarjeta: una clave de la paleta fija. */
    cover: text('cover').notNull().default('violet'),
    active: boolean('active').notNull().default(false),
    model: text('model').notNull(),
    temperature: numeric('temperature', { precision: 3, scale: 2 }).notNull().default('0.30'),
    maxTokens: integer('max_tokens').notNull().default(500),
    /** Largo máximo (en caracteres) de cada respuesta al cliente. */
    maxChars: integer('max_chars').notNull().default(800),
    personality: text('personality').notNull().default(''),
    objective: text('objective').notNull().default(''),
    extraInfo: text('extra_info').notNull().default(''),
    /** Al responder con datos de un documento, mencionar de cuál salió. */
    showSource: boolean('show_source').notNull().default(false),
    splitEnabled: boolean('split_enabled').notNull().default(false),
    splitBlocks: integer('split_blocks').notNull().default(2),
    transferEnabled: boolean('transfer_enabled').notNull().default(true),
    /** Cola a la que pasa la conversación cuando el agente transfiere; sin cola, la de la conexión. */
    transferQueueId: uuid('transfer_queue_id'),
    /** Responde a toda hora (sin respetar el horario de la cola). */
    alwaysOn: boolean('always_on').notNull().default(true),
    /** Segundos que el agente espera desde el último mensaje del cliente antes de contestar (0 = en cuanto puede). Si el cliente sigue escribiendo, la espera vuelve a empezar. */
    replyDelaySeconds: integer('reply_delay_seconds').notNull().default(0),
    /** Variables de los campos personalizados del CONTACTO que el agente puede rellenar con la herramienta de captura (M8.5b); vacío = ninguna. */
    captureFields: text('capture_fields').array().notNull().default(sql`'{}'::text[]`),
    /** El agente puede crear tareas de seguimiento para el responsable de la conversación (M8.5b). */
    tasksEnabled: boolean('tasks_enabled').notNull().default(false),
    /** La IA puede poner el nombre que el cliente dice (apagado por omisión; nunca pisa lo que escribió una persona). */
    updateNameEnabled: boolean('update_name_enabled').notNull().default(false),
    /** Las personas del equipo pueden pedirle un borrador de respuesta en el Inbox (v11 S4, ADR-61): el agente no envía nada, solo sugiere. Por omisión apagado (cada sugerencia gasta créditos). */
    suggestionsEnabled: boolean('suggestions_enabled').notNull().default(false),
    /** El agente lee las imágenes que manda el cliente (v13 S5, ADR-70): se envían al proveedor de IA; solo con un modelo con visión. Por omisión apagado. */
    readImages: boolean('read_images').notNull().default(false),
    /** El agente escucha las notas de voz del cliente (transcripción; ADR-70, rebanada S5b). Por omisión apagado. */
    transcribeAudio: boolean('transcribe_audio').notNull().default(false),
    /** Al pasar una conversación a una persona, el agente deja una nota interna con el resumen (gasta créditos). Apagado por omisión. */
    handoffSummaryEnabled: boolean('handoff_summary_enabled').notNull().default(false),
    /** V23-D: texto fijo que el agente envía (una vez por conversación) cuando no puede escuchar un audio; null = no envía nada. */
    audioFallbackText: text('audio_fallback_text'),
    /** V26 · 26.3 (ADR-78): el agente puede enviar las fotos de los productos del departamento de la conversación. */
    shareProductsEnabled: boolean('share_products_enabled').notNull().default(false),
    /** El pie de la foto (y el catálogo que ve el modelo) incluye el precio referencial. */
    sharePrices: boolean('share_prices').notNull().default(false),
    /** V28 · PR 6 (ADR-79): el agente puede consultar horas libres y agendar citas. Apagado por omisión. */
    agendaEnabled: boolean('agenda_enabled').notNull().default(false),
    /** `owner` = la agenda personal de quien atiende la conversación; `shared` = la agenda compartida `agendaId` (D12: la agenda del agente manda para la IA). */
    agendaMode: text('agenda_mode').notNull().default('owner'),
    agendaId: uuid('agenda_id'),
    /** ADR-96: el agente conoce la etapa de la oportunidad del contacto y puede avanzarla a las etapas de `pipelineRules`. Apagado por omisión. */
    pipelineEnabled: boolean('pipeline_enabled').notNull().default(false),
    /** A qué etapas puede mover y cuándo. Una etapa borrada u oculta después se ignora al atender. */
    pipelineRules: jsonb('pipeline_rules').$type<Array<{ stage_id: string; when: string }>>().notNull().default(sql`'[]'::jsonb`),
    /** Si el contacto no tiene ninguna oportunidad, crearla en la etapa a la que avanza. */
    pipelineCreate: boolean('pipeline_create').notNull().default(false),
    /** ADR-102: el agente marca como calificado al cliente que dice qué le interesa y pregunta horarios o precios. Apagado por omisión. */
    qualifyEnabled: boolean('qualify_enabled').notNull().default(false),
    /** Aclaración del negocio sobre qué cuenta y qué no (opcional). */
    qualifyNotes: text('qualify_notes').notNull().default(''),
    /** Dato de ejemplo (M10.6, ADR-56 B5): lo crea el sistema al abrir la empresa; se puede editar y borrar como cualquier otro. */
    isSample: boolean('is_sample').notNull().default(false),
    /** Clave estable del ejemplo (única por empresa): hace idempotente su creación. */
    sampleKey: text('sample_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    foreignKey({ name: 'agents_agenda_fk', columns: [t['organizationId']!, t['agendaId']!], foreignColumns: [agendas.organizationId, agendas.id] }),
    check('agents_agenda_mode_valid', sql`${t['agendaMode']!} IN ('owner', 'shared') AND ((${t['agendaMode']!} = 'shared') = (${t['agendaId']!} IS NOT NULL))`),
    foreignKey({ name: 'agents_transfer_queue_fk', columns: [t['organizationId']!, t['transferQueueId']!], foreignColumns: [queues.organizationId, queues.id] }),
    check('agents_reply_delay_valid', sql`${t['replyDelaySeconds']!} BETWEEN 0 AND 600`),
    check('agents_audio_fallback_len', sql`${t['audioFallbackText']!} IS NULL OR length(btrim(${t['audioFallbackText']!})) BETWEEN 1 AND 300`),
    check('agents_name_shape', sql`length(btrim(${t['name']!})) BETWEEN 1 AND 60`),
    check('agents_role_len', sql`${t['role']!} IS NULL OR length(${t['role']!}) <= 120`),
    check('agents_cover_valid', sql`${t['cover']!} IN ('violet', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'slate')`),
    check('agents_model_shape', sql`${t['model']!} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'`),
    check('agents_temperature_valid', sql`${t['temperature']!} >= 0 AND ${t['temperature']!} <= 1.5`),
    check('agents_max_tokens_valid', sql`${t['maxTokens']!} BETWEEN 100 AND 2000`),
    check('agents_max_chars_valid', sql`${t['maxChars']!} BETWEEN 100 AND 4000`),
    check('agents_pipeline_rules_valid', sql`jsonb_typeof(${t['pipelineRules']!}) = 'array' AND jsonb_array_length(${t['pipelineRules']!}) <= 20`),
    check('agents_qualify_notes_len', sql`length(${t['qualifyNotes']!}) <= 300`),
    check('agents_capture_fields_valid', sql`cardinality(${t['captureFields']!}) <= 10`),
    check('agents_blocks_valid', sql`${t['splitBlocks']!} BETWEEN 1 AND 5`),
    check('agents_texts_len', sql`length(${t['personality']!}) <= 4000 AND length(${t['objective']!}) <= 4000 AND length(${t['extraInfo']!}) <= 8000`),
    uniqueIndex('agents_sample_key_uq').on(t['organizationId']!, t['sampleKey']!).where(sql`${t['sampleKey']!} IS NOT NULL`),
    uniqueIndex('agents_name_uq').on(t['organizationId']!, sql`lower(${t['name']!})`).where(sql`${t['deletedAt']!} IS NULL`),
    index('agents_list_idx').on(t['organizationId']!, t['createdAt']!, t['id']!).where(sql`${t['deletedAt']!} IS NULL`),
  ],
);

/** Documentos de la biblioteca que un agente puede usar (M8.3, ADR-20). Siempre de la MISMA empresa (claves foráneas compuestas). Se borran y se vuelven a escribir al cambiar la selección. */
export const agentDocuments = tenantTable(
  'agent_documents',
  {
    agentId: uuid('agent_id').notNull(),
    documentId: uuid('document_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t['organizationId']!, t['agentId']!, t['documentId']!], name: 'agent_documents_pk' }),
    foreignKey({ name: 'agent_documents_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_documents_document_fk', columns: [t['organizationId']!, t['documentId']!], foreignColumns: [knowledgeDocuments.organizationId, knowledgeDocuments.id] }),
    index('agent_documents_document_idx').on(t['organizationId']!, t['documentId']!),
  ],
);

/** Tipos de cita que un agente puede agendar (V28 · PR 6, ADR-79). Siempre de la MISMA empresa; solo cuentan los tipos con la regla «la IA puede agendar». Tabla de enlace: se borra y se reescribe al cambiar la selección. */
export const agentAppointmentTypes = tenantTable(
  'agent_appointment_types',
  {
    agentId: uuid('agent_id').notNull(),
    typeId: uuid('type_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t['organizationId']!, t['agentId']!, t['typeId']!], name: 'agent_appointment_types_pk' }),
    foreignKey({ name: 'agent_appointment_types_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_appointment_types_type_fk', columns: [t['organizationId']!, t['typeId']!], foreignColumns: [appointmentTypes.organizationId, appointmentTypes.id] }),
    index('agent_appointment_types_type_idx').on(t['organizationId']!, t['typeId']!),
  ],
);

/** Conexiones donde responde un agente (M8.3, ADR-20). **Una conexión usa como máximo UN agente** (índice único por conexión). */
export const agentChannels = tenantTable(
  'agent_channels',
  {
    agentId: uuid('agent_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t['organizationId']!, t['agentId']!, t['channelId']!], name: 'agent_channels_pk' }),
    foreignKey({ name: 'agent_channels_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'agent_channels_channel_fk', columns: [t['organizationId']!, t['channelId']!], foreignColumns: [channelAccounts.organizationId, channelAccounts.id] }),
    uniqueIndex('agent_channels_channel_uq').on(t['organizationId']!, t['channelId']!),
  ],
);

/**
 * Un turno del simulador de prueba de un agente (M8.4, ADR-20/53). Solo METADATOS —quién, cuándo, si hubo respaldo en los documentos, tokens y créditos—: **el texto de la prueba no se guarda**. Sirve
 * para el tope diario de pruebas por empresa y para saber cuánto cuestan. Solo de inserción.
 */
export const agentTestRuns = tenantTable(
  'agent_test_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    agentId: uuid('agent_id').notNull(),
    userId: uuid('user_id').references(() => users.id),
    /** ¿Se encontraron fragmentos de los documentos para esa pregunta? */
    grounded: boolean('grounded').notNull(),
    hits: integer('hits').notNull().default(0),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    credits: integer('credits').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'agent_test_runs_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    check('agent_test_runs_counts_valid', sql`${t['hits']!} >= 0 AND ${t['tokensIn']!} >= 0 AND ${t['tokensOut']!} >= 0 AND ${t['credits']!} >= 0`),
    index('agent_test_runs_recent_idx').on(t['organizationId']!, t['createdAt']!),
  ],
);

/**
 * Metadatos de cada SUGERENCIA de respuesta pedida por una persona en el Inbox (v11 S4, ADR-61): quién, sobre qué conversación y con qué agente, cuántos créditos y tokens costó. **Nunca el texto** (ni de la
 * sugerencia ni de lo que escribió el cliente). Sirve para el tope diario por empresa y para saber cuánto cuestan. Solo de inserción.
 */
export const aiSuggestionRuns = tenantTable(
  'ai_suggestion_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    agentId: uuid('agent_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id').references(() => users.id),
    /** ¿Se encontraron fragmentos de los documentos para esa pregunta? */
    grounded: boolean('grounded').notNull(),
    hits: integer('hits').notNull().default(0),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    credits: integer('credits').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'ai_suggestion_runs_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'ai_suggestion_runs_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    check('ai_suggestion_runs_counts_valid', sql`${t['hits']!} >= 0 AND ${t['tokensIn']!} >= 0 AND ${t['tokensOut']!} >= 0 AND ${t['credits']!} >= 0`),
    index('ai_suggestion_runs_recent_idx').on(t['organizationId']!, t['createdAt']!),
  ],
);

/**
 * Metadatos de cada medio (imagen o audio) del cliente que un agente leyó o intentó leer (v13 S5, ADR-70). **Nunca el contenido** (ni los bytes, ni la descripción, ni la transcripción). Sirve para el tope
 * diario por empresa y para soporte. `message_id` es nulo en las pruebas del simulador. Solo de inserción.
 */
export const aiMediaRuns = tenantTable(
  'ai_media_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    agentId: uuid('agent_id').notNull(),
    conversationId: uuid('conversation_id'),
    messageId: uuid('message_id'),
    /** `image` o `audio`. */
    kind: text('kind').notNull(),
    mimeType: text('mime_type').notNull(),
    bytes: integer('bytes').notNull(),
    model: text('model').notNull(),
    /** Duración del audio en segundos (nula para imágenes). */
    seconds: integer('seconds'),
    /** `ok`: se procesó; `failed`: el proveedor falló. */
    outcome: text('outcome').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: 'ai_media_runs_agent_fk', columns: [t['organizationId']!, t['agentId']!], foreignColumns: [agents.organizationId, agents.id] }),
    foreignKey({ name: 'ai_media_runs_conversation_fk', columns: [t['organizationId']!, t['conversationId']!], foreignColumns: [conversations.organizationId, conversations.id] }),
    check('ai_media_runs_kind_valid', sql`${t['kind']!} IN ('image', 'audio')`),
    check('ai_media_runs_outcome_valid', sql`${t['outcome']!} IN ('ok', 'failed')`),
    check('ai_media_runs_counts_valid', sql`${t['bytes']!} >= 0 AND (${t['seconds']!} IS NULL OR ${t['seconds']!} >= 0)`),
    index('ai_media_runs_recent_idx').on(t['organizationId']!, t['kind']!, t['createdAt']!),
  ],
);
