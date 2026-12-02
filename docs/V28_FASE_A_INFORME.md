# V28 · Fase A — Informe de auditoría (2026-12-01)

Agendas, tipos de cita, videollamada con Google Meet y la IA que agenda. Prompt: `SALES_SMART_2.0_PROMPT_CODE_V28_IA_AGENDA_CON_DISPONIBILIDAD_V3.md` (decisiones D1–D18 aprobadas el 2026-12-01).
Alcance de este PR: **solo auditoría**. Lo único que cambia fuera de este documento son tres pruebas de concurrencia (sección 6) y una línea en `CLAUDE.md`. **No se construye nada hasta tu OK** (parada obligatoria de la sección 7 del prompt).
Rutas relativas a `apps/api/src/` salvo que se indique otra cosa. Staging consultado solo en lectura.

## 0. Resumen

- Los hechos de la sección 2 del prompt **se confirman** (sección 1). Salvo una corrección: el hueco de choques es peor de lo que dice «como hoy» (hoy no hay ninguna comprobación y las dos reservas simultáneas se cuelan; probado).
- **Hallazgos nuevos que cambian el diseño** (sección 2):
  1. `updateEvent` usa **PUT**: al actualizar un evento de Google sin reenviar la reunión, Google la quita. Con Meet, reprogramar **perdería el enlace** si no se cambia.
  2. `scopeOf()` lanza `ForbiddenError` sin usuario: la IA y las automatizaciones **no pueden pasar por el camino actual** de citas. Hace falta un camino por actor.
  3. El traspaso de citas (D15) tiene **un solo punto de enganche natural** (`ContactsService.reassignOwner`), con cuatro llamadores, pero **`contacts` no puede importar `appointments`** (ciclo): se necesita un aviso interno, no una llamada directa.
  4. La acción `assign_user` de las automatizaciones cambia el responsable del **contacto y sus oportunidades**, no el de la conversación ni el de la cita: confirma que hace falta una acción nueva.
  5. Los eventos de Google ya llevan la marca privada `sales_smart = 1`: sirve para reconocer lo que creó la app.
- **Cuatro migraciones**, `0167` a `0170` (sección 5), cada una con su OK.
- **Sin bloqueos para empezar por la Parte 0 (Meet).** Su riesgo real es externo: probar con Google real.

## 1. Hechos de la sección 2 del prompt — confirmados con archivo y línea

| Hecho | Evidencia |
|---|---|
| La columna del tipo es `kind` (texto 1–60, «Cita») | `db/schema/appointments.ts:30`, restricción `appointments_kind_shape` |
| `owner_id` y `created_by` NOT NULL con clave a `users` | `appointments.ts:26` y `:42` |
| `cancelled_by` con clave a `users`; cancelada ⇔ con fecha, autor y motivo | `appointments.ts:47`, `:61` (`appointments_cancel_consistent`) |
| Duración 5–1440 | `appointments.ts:56` y DTO |
| Sin comprobación de choques; una cita se asigna al responsable de la conversación | `modules/appointments/appointments.service.ts:165-213` (`createIn`); responsable sin asignar ⇒ `CONVERSATION_UNASSIGNED` en `:174` |
| `list()` y `visible()` filtran por `owner_id` si la persona no ve todo | `appointments.service.ts:311` y `:477` |
| Al agendar **no sale ningún mensaje**; los recordatorios son texto fijo | `reminderText` en `:91`; `deliver` en `:367-406` |
| Tope de recordatorios 3 y **5 por QR/Messenger/Instagram** | `:16-18`, `limitFor` en `:414` |
| Recordatorios por QR/GHL/ventana abierta salen como texto; con la ventana cerrada, plantilla | `deliver` `:381-400`; `hasWindow` en `modules/inbox/inbox.access.ts:153` |
| Los recordatorios **no miran el consentimiento** | sin referencias a `consent` en `modules/appointments/*` ni en `modules/inbox/*` |
| Al transferir no se mueven las citas | los cuatro cambios de responsable (sección 2.3) solo tocan contacto y oportunidades |
| Disparadores: `automations_trigger_valid` y `DOMAIN_EVENT_TYPES` | `db/migrations/0097_m93_automations.sql:61`; `modules/events/domain-event.bus.ts:9-18` |
| Avisos de campana: `notifications_type_valid` | `db/migrations/0147_v19_salud_conexion.sql:20` (6 tipos) |
| Herramientas de la IA: `ai_tool_calls_tool_valid` (**sí exige migración**) | `db/migrations/0165_v263_agente_fotos.sql:8` (4 herramientas) |
| `MAX_TOOL_ROUNDS = 2`, `MAX_CALLS_PER_ROUND = 4` | `modules/ai/tools/tool-defs.ts:17-19`; uso en `modules/ai/agents/agent-turn.service.ts:113` |
| Los topes diarios ya son configurables (`ai_limits`) | `db/schema/ai.ts:106-120` |
| Evento de Google: título «<tipo> · <contacto> · <asesor>», sin invitados ni recordatorio propio | `modules/calendar/calendar-sync.service.ts:180-190`; `google-calendar.provider.ts:158-167` |
| Horarios: `business_hours` (empresa/departamento) y `user_hours` | `db/schema/sla.ts:38` y `:119`; `modules/sla/sla.service.ts:67-98` |
| Última migración `0166` (`when` 1798200000000); ADR 79 y 80 libres | `db/migrations/meta/_journal.json:1170`; `docs/ADR.md` termina en ADR-78 |
| Permisos de citas existentes | `rbac/catalog.ts:42-46`: `appointments.read|write|view_all` y el heredado `appointments.manage` (`rbac/permission-groups.ts:75`) |

**Staging (lectura, 2026-12-01):** 4 citas en total, 3 tipos («Cita», «Visita al local», «Reunión virtual»), todas por QR y sin plantilla; un par de citas solapadas del mismo asesor en Growth Consulting; nadie tiene horario personal; Growth Consulting tiene Google Calendar en modo `existing` (`calendar.events`) desde el 2026-11-12.

## 2. Hallazgos por punto de la Fase A

### 2.1 Extraer un camino con actor de IA o de automatización (`createIn`, `update`, `cancel`)
- **Qué hace `createIn`** (`appointments.service.ts:165-213`), en este orden: idempotencia por llave → carga de la conversación **con el alcance de una persona** (`loadConversation(tx, scope, …)`) → comprobaciones de responsable y conexión → recordatorios (`checkReminders`) → inserta la cita con `ownerId = c.ownerId` y `createdBy = scope.userId` → inserta recordatorios → auditoría con origen fijo `'manual'` (`:204`) → etiqueta «Cita agendada» y evento `Schedule` (`attribution.onAppointmentCreated`, `attribution.service.ts:172`) → oportunidad a la etapa de cita (`opportunities.moveToAppointmentStage`, `opportunities.service.ts:131`) → `calendar.markDirty` → tiempo real.
- **Bloqueos para un actor sin usuario:** (a) `scopeOf` (`inbox.access.ts:28-31`) lanza `ForbiddenError` si el contexto no trae `userId`: el agente corre sin usuario; (b) `created_by` NOT NULL; (c) `cancelled_by` y su restricción; (d) la auditoría de `update`/`cancel`/`complete` tiene `source: 'manual'` fijo (`:259`, `:276`, `:292`).
- **Lo que ya está listo:** `AuditSource` incluye `'ai'` y `'automation'` (`modules/audit/audit.ts:5`); `moveToAppointmentStage` **ya acepta `userId: string | null`**; `markDirty`, `onAppointmentCreated` y los recordatorios no dependen de una persona.
- **Propuesta (cambio mínimo):**
  - Un tipo `AppointmentActor = { kind: 'user', userId } | { kind: 'ai', agentId } | { kind: 'automation', automationId }`.
  - Partir `createIn` en dos: un guardián por persona (lo de hoy: alcance, responsable, conexión) y un **núcleo** `createCore(tx, actor, hechos, input)` que hace lo demás. La IA entra por el núcleo con los hechos de la conversación que ya tiene su contexto (como hace `AgentToolsService`, que lee la conversación por id, `agent-tools.service.ts:171`).
  - `update`, `cancel` y `complete` reciben el actor para fijar el origen de la auditoría y `cancelled_by`.
  - Esquema: `owner_id`, `created_by` y `cancelled_by` **nulos**; la restricción de cancelación pasa a «cancelada ⇔ fecha + motivo» (el autor deja de ser obligatorio); columna nueva `created_via` (`manual|ai|automation|form`) para saber quién la creó; `agenda_id`, `type_id`, conteo de reprogramaciones y el texto congelado del recordatorio (D17). Detalle en la sección 5.

### 2.2 Horario de una agenda compartida y de la agenda personal
- `SlaService.calendars()` (`sla.service.ts:67-80`) devuelve la semana de la empresa y, por departamento, la propia si la tiene (`forQueue`). `userHours` guarda la semana personal (`sla.ts:119`) y hoy solo se usa para saber quién está fuera de horario en el reparto (`closedUsers`, `:86`).
- **Piezas reutilizables** en `modules/sla/calendar.ts`: `Week` (tramos por día, en minutos), `isOpenAt` (`:52`), `nextOpenAt` (`:58`), `addBusinessMinutes`, `parseWeek`/`weekFromJson`, feriados exactos y anuales, y el cambio de hora por zona.
- **Lo que falta** para disponibilidad: **enumerar los tramos abiertos dentro de una ventana** (hoy solo se pregunta «¿está abierto en este instante?» o «¿cuándo abre?»). Es el núcleo puro del PR 3; se construye sobre estas piezas, sin un segundo calendario laboral.
- **Regla D10** (horario propio activo → departamento de la conversación → empresa): factible. Una persona puede estar en **varios** departamentos (`queue_members`, `db/schema/queues.ts:73`): se usa el departamento **de la conversación**; sin conversación, el de la agenda por omisión del tipo.
- **Agenda compartida:** guarda su propia semana (misma forma que `business_hours.days`, 7 días de hasta 3 tramos) o «heredar» (un `queue_id` o la empresa). Propongo **tabla propia `agendas`** con `days jsonb` nulo y `inherit_queue_id` nulo, en vez de ampliar `business_hours` (cuya restricción `scope IN ('org','queue')` y sus dos índices únicos no encajan con varias agendas).

### 2.3 Traspaso de citas (D15) — dónde engancha
- Todo cambio del responsable del lead pasa por **`ContactsService.reassignOwner`** (`modules/contacts/contacts.service.ts:319`), con **cuatro llamadores**: transferir/compartir (`modules/inbox/sharing.service.ts:136`), desactivar o quitar a una persona (`modules/inbox/owner-release.service.ts:89`), reasignación por falta de respuesta (`modules/inbox/reassign.service.ts:137`) y la acción de automatización `assign_user` (`modules/automations/automation-actions.service.ts:120`). Transferir y desactivar a una persona además llaman a `opportunities.reassignOpenOwner`; **ninguno toca citas**.
- **Ciclo de módulos:** `appointments` importa `inbox` (`appointments.service.ts:8`) y `inbox` llama a `contacts`: si `contacts` o `inbox` importaran `appointments` se cierra un ciclo. **Propuesta:** un aviso interno `ContactOwnerChangedBus` (como `TagChangeBus` de etiquetas) que `reassignOwner` anuncia dentro de la transacción y `appointments` escucha para mover las citas abiertas del contacto, auditar, actualizar el evento de Google (`markDirty`) y avisar. Un solo gancho cubre los cuatro caminos y los futuros.
- No se bloquea el traspaso si el nuevo asesor ya tiene otra cita a esa hora (D15): se avisa a los administradores.

### 2.4 Cómo se guardan los tipos y cómo migrar
- Hoy `appointments.kind` es texto libre; la interfaz ofrece una lista fija más «Otro (escribir)…» (67c). La API acepta cualquier texto de 1 a 60 (`appointments.dto.ts`).
- **Migración:** crear un tipo por cada valor distinto de `kind` **por empresa**, con las reglas por omisión y **sin permisos para la IA**; la cita conserva su `kind` y gana `type_id` (nulo si el texto no coincide). Con 4 citas es trivial. Mientras exista `type_id` nulo, la API sigue aceptando `kind` libre (compatibilidad) y la pantalla lo muestra tal cual.

### 2.5 Recordatorios: texto, variables y plantillas
- Texto actual fijo: `reminderText(kind, at, tz)` (`appointments.service.ts:91`). Por plantilla: parámetros posicionales que la persona teclea **por cita** (`reminder_params`, `:196`), validados por `templates.prepare` (`modules/templates/template-model.ts:121`).
- **Motor de variables a reutilizar:** `modules/quick-replies/quick-reply-model.ts`: `BUILT_IN_VARIABLES` (`:12`), `resolve(body, ctx)` en una pasada que **devuelve `missing`** (lo que falta queda como `{{…}}`), y `{{contact.<campo>}}`. Es puro: se amplía el contexto con las variables de la cita (`fecha`, `hora`, `tipo`, `hecho`, `asesor`, `agenda`, `enlace_videollamada`). `missing` no vacío es exactamente la señal para «omitir el recordatorio con nota» de la sección 3.2 del prompt.
- **Con la ventana de 24 h cerrada en WhatsApp oficial** el mensaje debe ser una plantilla de Meta (variables posicionales, otro motor). Propuesta: el tipo guarda la plantilla **y la correspondencia de cada variable de la plantilla con una variable de la cita** (p. ej. `{{1}} → {{primer_nombre}}`), para no teclear valores por cita. Es más de lo que pide el prompt: lo dejo como opción para el PR 4. Los clientes actuales usan QR, donde no hay plantillas.
- **Congelar el texto (D17):** una columna `reminder_text` en la cita (el texto con sus variables, sin resolver) y se resuelve al enviar con los datos del momento (el nombre del asesor puede cambiar tras un traspaso).

### 2.6 Google: qué lleva el evento y qué cambia con Meet
- Cuerpo actual (`google-calendar.provider.ts:158-167`): `summary`, `description`, `start`, `end` y `extendedProperties.private.sales_smart = '1'`. Sin invitados, sin recordatorios.
- **Riesgo confirmado en el código:** `updateEvent` hace **PUT** (`:126`) con ese mismo cuerpo. En el PUT de Google las propiedades omitidas **se borran**, y `conferenceData` no se reenvía hoy. Con Meet, **reprogramar la cita quitaría la reunión** y cambiaría el enlace. (Comportamiento de Google según su documentación; no se probó contra Google real.) Hay dos arreglos: cambiar a **PATCH** con solo los campos que cambian, o reenviar `conferenceData` en cada actualización. Recomiendo **PATCH**, que además deja intactos los cambios que la persona haga en Google.
- La creación de la reunión se pide con `conferenceDataVersion=1` y `conferenceData.createRequest` con un `requestId` determinista (derivado del id de la cita y su generación, como el id del evento, `calendar-sync.service.ts`). La respuesta puede quedar `pending` unos segundos: hay que volver a consultar el evento.
- **El enlace no existe al instante:** el evento se crea con la tarea `calendar-sync` (cada 10 s; `markDirty` dentro de la transacción de la cita). Para la confirmación y para la IA se necesita una **espera acotada** (2 min para el mensaje; 8 s en la herramienta de la IA). Propuesta: un método `CalendarSyncService.syncNow(appointmentId, timeoutMs)` que reconcilia esa cita ya, fuera de la transacción, reutilizando el mismo camino (id determinista: sin duplicados si la tarea coincide).
- La marca `sales_smart = 1` ya permite reconocer los eventos de la app (útil si algún día se lee ocupado de Google).
- **El fake** (`calendar.fake.ts:146`) y el contract test deben cubrir: crear con reunión, `pending → ready`, actualizar sin perder la reunión y un fallo definitivo.

### 2.7 Herramientas de la IA
- Hoy: `update_contact_fields`, `create_task`, `transfer_to_person`, `share_product_photos` (`tool-defs.ts:11-14`), registradas en `ai_tool_calls` con **restricción por nombre** (`0165:8`): las cuatro nuevas exigen migración.
- El simulador («dry run») ya existe: `ToolContext.dryRun` y `conversationId` nulo (`agent-tools.service.ts:17-21`); cada herramienta responde `simulated`. `check_availability` (solo lectura) puede responder normal.
- Con `MAX_TOOL_ROUNDS = 2` caben «consultar → reservar» y la vuelta final sin herramientas; una conversación donde el cliente cambia de opinión se resuelve en el turno siguiente.
- La conversación que atiende el agente: sin asignar o pendiente (`modules/ai/runtime/agent-runtime.service.ts`, `claim`); con agenda del responsable y conversación sin asignar la herramienta debe devolver «sin agenda» y el agente pasa a una persona (D13).
- El tope «2 acciones de agenda por conversación en 24 h» se cuenta con `ai_tool_calls` (como el tope de tareas, `tool-defs.ts:27`) y su valor sale de `ai_limits` (columna nueva, D18).

### 2.8 Concurrencia — **probado**
- **Hoy dos reservas simultáneas a la misma hora se cuelan.** Prueba de caracterización añadida en `test/appointments/appointments.test.ts` (describe «choques de citas hoy»): dos `POST /v1/appointments` en paralelo del mismo asesor y la misma hora devuelven `201` los dos y quedan las dos citas; una reserva posterior que se solapa tampoco se rechaza. **Esas dos pruebas se reemplazan en el PR 5.**
- **`pg_advisory_xact_lock` por organización + clave funciona bajo RLS:** el patrón ya existe en el código (`conversations.service.ts`, `openConversation`; `contacts.service.ts:337`). Pruebas añadidas en `test/isolation/concurrency.test.ts`: dos transacciones por la misma agenda se serializan; otra agenda u otra empresa no esperan; el bloqueo se suelta al confirmar **y al fallar**; y con `SET LOCAL lock_timeout` quien espera de más recibe un error. **Pasan en local** (PostgreSQL 13).
- **A través de PgBouncer en modo transacción:** prueba añadida en `test/isolation/pgbouncer.test.ts` (2 conexiones de servidor para 12 de cliente): serializa y suelta al confirmar. **Aquí se omite** (no hay `pgbouncer` en esta máquina); **la corre la CI con `REQUIRE_PGBOUNCER=1`**. Su resultado es la evidencia que se necesita antes de aprobar el PR 5.
- **Riesgo de diseño:** con un pool pequeño, las transacciones que **esperan el bloqueo retienen una conexión de servidor**; con muchas reservas simultáneas a la misma agenda podrían agotar el pool. Mitigación: `SET LOCAL lock_timeout` de unos segundos (probado) y devolver «ocupada, reintenta» si vence.

### 2.9 Automatizaciones: disparadores y acción
- **Dónde se definen:** `DOMAIN_EVENT_TYPES` y la unión `DomainEvent` (`domain-event.bus.ts:9-18`), `triggerSchema` y `matchesTrigger` (`modules/automations/automation-model.ts:40-70`), la restricción `automations_trigger_valid` (`0097:61`) y el editor de la web. Sumar cuatro disparadores toca los cuatro lugares y exige **migración**.
- **Cómo se emiten hoy** los seis hechos: 12 puntos `events.emit(tx, …)` dentro de la transacción de quien los causa (contactos, mensajes, oportunidades, campos, ventas). Los de citas los emitiría `AppointmentsService` en crear/reprogramar/cancelar/completar con una llave por hecho; el contexto guarda ids (`contextOf`), nunca texto.
- **Condiciones** (`conditions` jsonb, hasta 10, `automations_shape`): tipo, agenda, con/sin asesor, creada por y estado entran como condiciones nuevas sin tocar la base.
- **«Asignar asesor o cola» hoy:** `assign_user` (`automation-actions.service.ts:117-124`) cambia el responsable del **contacto y de sus oportunidades abiertas**; `assign_queue` (`:126-138`) reparte una **conversación sin asignar**. Ninguna toca la cita. **Recomiendo una acción nueva** `assign_appointment_owner` (tres modos: persona, reparto de un departamento reutilizando `AssignmentService`, o el responsable de la conversación), porque su semántica, su contexto (necesita `appointment_id`) y sus efectos (evento de Google, aviso, nota) son distintos. Extender `assign_user` cambiaría reglas ya guardadas.

### 2.10 Permisos
- Ya existe `appointments.manage` (heredado, `rbac/permission-groups.ts:75`). Para agendas y tipos propongo el permiso nuevo **`agendas.manage`** (solo administrador, fuera del techo del asesor, como `pipelines.manage`). El catálogo de permisos tiene una parte en código (`rbac/catalog.ts`) y la matriz rol→permiso; se verifica en el PR 4 si la matriz también vive en una migración.

## 3. Incoherencias del prompt que quedaron resueltas con las decisiones

Las seis incoherencias que encontré en la versión 2 están resueltas en la versión 3 (D10–D14, D12 y el tope de recordatorios por canal). **No encontré ninguna nueva** al leer el código, salvo los hallazgos 1 a 5 del resumen, que no contradicen el prompt: lo completan.

## 4. Lo que no se pudo verificar (y cómo se cierra)

| Pendiente | Cómo se cierra |
|---|---|
| Que Google quita la reunión en un PUT que no la reenvía | Prueba manual contra Google real en el PR 2 (antes de cambiar a PATCH) |
| Que el alcance `calendar.app.created` (modo `own`) permite crear reuniones de Meet; y `calendar.events` (modo `existing`, el de Growth Consulting) | Prueba contra Google real en el PR 2 |
| Que el enlace funciona en cuenta personal y en Workspace | Prueba manual (ya no es del código) |
| La prueba de PgBouncer | La CI de este PR (`REQUIRE_PGBOUNCER=1`) |
| Estado de la app de Google (pruebas o producción) | Pregunta 2 del prompt; hasta saberlo se avisa de la caducidad de 7 días |
| Si la matriz rol→permiso vive también en una migración | PR 4 |

## 5. Migraciones previstas (todas hacia adelante; cada una **para y espera tu OK** antes de fusionar y de aplicarse en staging)

| N.º | PR | Contenido |
|---|---|---|
| **0167** | PR 2 — Meet | `appointments.video_call boolean not null default false`, `confirmation_requested`, `confirmation_sent_at`/`confirmation_message_id`; `appointment_calendar_events.meeting_url text`, `meeting_state` (`none|pending|ready|failed`) con su CHECK |
| **0168** | PR 4 — agendas y tipos | Tablas `agendas` y `appointment_types` (negocio, RLS forzada, sin DELETE); en `appointments`: `agenda_id`, `type_id`, `created_via`, `reschedule_count`, `reminder_text`; `owner_id`, `created_by` y `cancelled_by` nulos y `appointments_cancel_consistent` reescrita; índices `(organización, agenda, inicio)`; relleno de tipos desde `kind`; el aviso interno del traspaso no necesita tabla |
| **0169** | PR 5b — automatizaciones | `automations_trigger_valid` con los cuatro disparadores nuevos; `notifications_type_valid` con `appointment_unassigned`, `appointment_assigned` y `appointment_changed` |
| **0170** | PR 6 — IA | Columnas del agente (puede agendar, agenda, tipos permitidos), `ai_tool_calls_tool_valid` con las cuatro herramientas, `ai_limits.agenda_actions_per_conversation` (por omisión 2) |

El `when` de cada una se fija a mano y es mayor que el de la anterior (la `0167` mayor que 1798200000000). El PR 7 (reprogramar y cancelar) no necesita migración propia.

## 6. Qué agrega este PR
- `docs/V28_FASE_A_INFORME.md` (este documento) y una línea en `CLAUDE.md`.
- Tres pruebas de concurrencia: caracterización del hueco de hoy (`appointments.test.ts`), el bloqueo por organización + clave (`concurrency.test.ts`, 3 pruebas) y su variante a través de PgBouncer (`pgbouncer.test.ts`).
- Resultado local: **34 pruebas en verde, 5 omitidas** en los tres archivos (las omitidas son las de PgBouncer, que corre la CI).

## 7. Decisiones que necesito para empezar (con mi recomendación; si no respondes, uso la recomendación)
1. **Orden de entrega:** empezar por el **PR 2 (Meet)** como entrega independiente. *Recomiendo: sí.*
2. **Google en `updateEvent`:** cambiar a **PATCH**. *Recomiendo: sí, en el PR 2.*
3. **Traspaso de citas:** aviso interno `ContactOwnerChangedBus`, sin llamada directa entre módulos. *Recomiendo: sí, en el PR 4.*
4. **Acción de automatización:** `assign_appointment_owner` nueva. *Recomiendo: sí.*
5. **Tabla propia `agendas`** (en vez de ampliar `business_hours`). *Recomiendo: sí.*
6. **Plantilla de Meta con correspondencia de variables por tipo** (en vez de teclear valores por cita). *Recomiendo: dejarlo para después de las agendas.*
7. **Prueba con Google real** para el PR 2: necesito acceso a la cuenta de Google de Growth Consulting (la conectada) para crear una reunión de prueba. *Sin esto, el PR 2 se entrega con el simulador y la prueba real queda anotada como pendiente.*

**Parada:** no se construye el PR 2 hasta tu OK a este informe.
