# Fase A — «Seguimiento de la IA como dato»

**Estado:** informe, SIN código. A la espera de tu OK y de las decisiones de la sección 9.
**Fecha:** 2026-12-10. Base revisada: `main` con las migraciones hasta la `0181`.
**Documentos leídos:** CLAUDE.md, ADR-46, 49, 50, 53, 54, 57, 60 y 68; el módulo `follow-ups`, la lista del Inbox, el motor de automatizaciones, los hechos de dominio, el Kanban, las notificaciones, los permisos y el tiempo real.

---

## 1. Veredicto

**Es compatible y se puede implementar.** El motor de seguimientos (ADR-68) ya hace lo difícil: horario del departamento, ventana de 24 h, créditos, consentimiento, tope diario, un paso pendiente por conversación y revalidación bajo bloqueo antes de cada envío. Lo que falta no es el motor, sino **convertirlo en un dato consultable** y abrirle una puerta de entrada manual.

Pero hay **seis hallazgos que cambian el diseño** del prompt (sección 3). Los dos más importantes:

1. **Hoy el estado del seguimiento NO existe como dato.** `agent_follow_up_runs` guarda una fila **por paso**, no por conversación, y no tiene «pausado», «total de pasos», tipo de silencio ni motivo de fin de la cadena. Además la cancelación es **perezosa**: si el cliente responde, el paso sigue «pendiente» hasta que le toca la hora. Para una marca en la lista y un aviso inmediato hace falta estado propio y transiciones **en el momento**.
2. **Un seguimiento activado a mano se cancelaría solo.** Hoy `cancelReason` exige que el agente esté `active` en la conversación; en cuanto una persona acepta o escribe, el agente queda `paused`. Una activación manual sobre un chat que ya aceptaste caería de inmediato en `agent_stopped`. Hay que distinguir cadenas manuales de automáticas.

---

## 2. Lo que ya existe (verificado en el código)

| Tema | Hecho verificado | Dónde |
|---|---|---|
| Granularidad | `agent_follow_up_runs`: una fila por **paso** (único por conversación + escenario + `chain_inbound_at` + paso). Índice único parcial: **un solo `pending` por conversación**. | `db/schema/follow-ups.ts` |
| Estados del paso | `pending`, `sent`, `skipped`, `cancelled` + `reason`. No hay «pausado», ni total, ni origen (auto/manual), ni quién lo activó. | idem |
| Cómo nace | Solo `arm()`, que escucha `AgentReplyBus` (el agente respondió y sigue activo). `shouldStartChain` exige un mensaje del cliente (`lastInboundAt` no nulo). | `follow-up-runner.service.ts`, `follow-up-rules.ts` |
| Cómo cancela | `cancelReason()` se evalúa **solo al llegar la hora** del paso: cliente respondió (`last_inbound_at > chain_inbound_at`), mensaje humano posterior a `anchor_at`, agente ≠ `active`, cambió el dueño, conversación cerrada/eliminada, consentimiento revocado, escenario apagado, paso quitado. | `follow-up-rules.ts` |
| Mensaje humano | `humanWroteAfterAnchor`: mensajes `out` + `human` no internos con `sent_at > anchor_at`. `anchor_at` se actualiza en cada paso. | `load()` |
| Envío | El paso inserta el mensaje `queued` (`ai` o `automation` si lleva archivos): lo despacha el despachador normal (pausa mínima y calentamiento de QR). No es respuesta humana ni detiene el SLA. | `processOne` |
| Tope | 200/día por empresa (configurable por el Súper Admin) contando pasos `sent` de 24 h. | `AiLimitsService` |
| Lista del Inbox | `GET /v1/conversations`: filtros por `exists(...)` correlacionados, `hydrate()` carga los extras **por página** (no por join). No trae nada de seguimiento. Pestañas: Trabajando · Esperando · Finalizadas. | `inbox.service.ts` |
| Hechos de dominio | `message_received` se emite **dentro de la transacción de ingesta** (con `historical` para lo recuperado) y **antes** de actualizar `last_inbound_at`. Seis hechos + cuatro de citas. | `domain-event.bus.ts`, `conversations.service.ts` |
| Automatizaciones | Las condiciones se evalúan **una sola vez, al encolar**, con `ContactFacts` (solo datos del contacto: campos, etiquetas, origen, responsable, consentimiento). **Tras «Esperar» la ejecución continúa con las acciones «como eran al empezar» y no vuelve a comprobar nada** (confirmado en `automation-runner.service.ts`). | `automation-enqueue.service.ts`, `automation-runner.service.ts` |
| `move_stage` por regla | `moveByRule` **solo mueve a etapas abiertas** (`kind !== 'open'` → `invalid_stage`). No puede mandar a «perdida» ni poner motivo. | `opportunities.service.ts:158` |
| Etapas | `open`, `won` (exactamente una) y **`lost` (a lo sumo UNA por pipeline**: índice `pipeline_stages_one_lost_uq`). Perder exige `lost_reason` (texto libre 1–200). Analítica cuenta el embudo por tipo de etapa; **no hay reporte de motivos de pérdida**. | `db/schema/pipelines.ts` |
| Avisos | Tabla `notifications` con `CHECK` de tipos (hoy 10) y restricciones de forma por tipo. Precedente exacto de «campana + en vivo + push»: `sale_created`. | `db/schema/notifications.ts` |
| Permisos | Configurar la secuencia: `agents.manage` (solo administrador). Escribir en una conversación: `inbox.reply` (asesor sobre lo suyo, ya resuelto por `abilities()`). «Ver como» y solo lectura bloquean toda escritura con 403 `VIEW_AS_READ_ONLY`. | `rbac/catalog.ts` |
| Triggers | `automations_trigger_valid` es un `CHECK` en la base: **agregar disparadores exige migración** (como la `0170`). | `db/schema/automations.ts:60` |

---

## 3. Hallazgos que cambian el diseño

1. **Sin estado consultable** (arriba). Hay que modelarlo.
2. **Cancelación perezosa.** Para el chip, el filtro y el aviso «el cliente respondió» el cambio de estado debe ser inmediato. El gancho natural ya existe: el hecho `message_received` dentro de la transacción de ingesta. Para lo que no tiene hecho (mensaje humano por cualquiera de las muchas rutas de envío, consentimiento, agente desvinculado) propongo un **barrido de reconciliación** en la misma tarea de 30 s que evalúa `cancelReason` para **todas** las cadenas vivas (no solo las vencidas). Así el estado converge en ≤ 30 s aunque se me escape una ruta.
3. **Cadenas manuales ≠ automáticas.** La manual debe ignorar `agentState` (el agente suele estar `paused` por la persona que aceptó) pero seguir exigiendo: agente existente, activo y vinculado a la conexión. «Intervino una persona DESPUÉS» se resuelve solo con el ancla: `anchor_at` = hora de la activación; los mensajes humanos anteriores no cuentan (ya es el comportamiento de `humanWroteAfterAnchor`). La enmienda es de condición de entrada, no de mecanismo.
4. **«Nunca respondió» en WhatsApp oficial no puede enviar texto.** Si el cliente nunca escribió, `lastInboundAt` es nulo ⇒ ventana cerrada ⇒ todo paso `ai`/`fixed_text` se omite con `window_closed` (una plantilla enviada por nosotros no abre la ventana de 24 h). Los pasos de seguimiento **no soportan plantillas** (ADR-68, segunda rebanada que nunca se construyó). Consecuencias: (a) en esas conversaciones el botón debe estar **desactivado con el motivo**; (b) la parte que sí sirve ahí son las **automatizaciones**, que sí envían plantillas (tu ejemplo lo hace); (c) si quieres seguimiento de IA con plantilla por paso es una fase aparte que requiere tu aprobación. Por QR no hay ventana: funciona.
5. **Descalificar por regla no existe.** `move_stage` solo va a etapas abiertas y solo hay **una** etapa perdida por pipeline. Ver sección 7.
6. **Disparadores nuevos = migración.** El `CHECK` de `automations.trigger_type` y el de `notifications.type` hay que ampliarlos.

Menor: el motor llama `windowOf(lastInboundAt, now, provider)` sin pasar la red social; en la Fase 1 verifico que Messenger/Instagram/WhatsApp-Zernio respeten la política de `sendPolicy` (hoy nada envía automáticamente por Zernio fuera de 24 h; no lo amplío).

---

## 4. Propuesta de datos (lo mínimo)

**Una tabla nueva por CADENA** (no por conversación): `agent_follow_up_chains` — RLS forzada, FK compuestas, **sin DELETE**.

| Columna | Para qué |
|---|---|
| `id`, `organization_id`, `conversation_id`, `contact_id` (desnormalizado: filtros de contactos), `agent_id` | identidad |
| `origin` (`auto`\|`manual`), `activated_by` (user, nulo si auto), `activated_at` | quién y cómo |
| `status` (`active`\|`paused`\|`finished_no_reply`\|`replied`\|`cancelled`) | estado |
| `total_steps` (congelado al armar), `last_step_sent`, `next_send_at` | «2 de 3» y «Próximo envío» |
| `silence_kind` (`never_replied`\|`stopped_replying`), congelado al armar | tipo de silencio |
| `ended_reason`, `ended_at`, `replied_at`, `replied_step` | cierre y recuperación |
| `paused_at`, `paused_by` | pausa manual |
| `is_current` + índice único parcial `(organización, conversación) WHERE is_current` | la cadena vigente de cada conversación |

- `agent_follow_up_runs` gana `chain_id` (nulo en filas viejas; la migración rellena una cadena por `(conversación, chain_inbound_at)` con su estado derivado) y `origin`. Las filas por paso siguen siendo la **cola de trabajo**.
- `agent_follow_ups` gana `auto_start` (por omisión `true`): permite tener la secuencia **solo para uso manual** sin que arranque sola (ver D3).
- **Por qué una fila por cadena y no por conversación:** con una sola fila por conversación, la siguiente cadena **borraría** la anterior y la analítica «por periodo, por agente y por paso» perdería historia. Con una fila por cadena, el historial queda y la lista une solo contra `is_current` (un índice único: barato).
- **Un servicio único** (`FollowUpStateService`) hace TODAS las transiciones, siempre en la misma transacción que la causa (activar, pausar, reanudar, paso enviado/omitido, respuesta del cliente, cierre…), con auditoría (`audit_logs`, origen `automation`/`ai`/`manual`, y quién la activó) y aviso en vivo **después** de confirmar (`Database.afterCommit`).
- **Sin etiquetas por paso.** Confirmado: el dato se filtra y se usa en reglas; la etiqueta solo la pone una regla si quiere.

### Estados y transiciones

```
(activar / armar) → active ⇄ paused
active → finished_no_reply   (se envió/omitió el último paso sin respuesta)
active | paused | finished_no_reply → replied   (el cliente escribe; desde finished solo dentro de 7 días: «recuperado»)
active | paused → cancelled  (con ended_reason)
```
`ended_reason`: `client_replied`, `human_intervened`, `conversation_closed`, `owner_changed`, `consent_revoked`, `agent_unavailable`, `disabled`, `step_removed`, `no_credits`, `window_closed`, `daily_limit`, `channel_unavailable`, `attachment_*`, `sequence_finished`, `cancelled_by_user`. (Son los que el motor ya produce, más los manuales.) `finished_no_reply` se usa **solo** si la secuencia corrió completa; si se corta antes por un motivo, es `cancelled` con ese motivo.

### Definición de `silence_kind`

Por **conversación** (decisión D4 abajo), calculado al armar la cadena y guardado:
- `never_replied`: no existe ningún mensaje entrante (`direction = 'in'`, no nota, no interno) del contacto en esa conversación.
- `stopped_replying`: existe al menos uno.
- Reacciones y estados de entrega **no son mensajes** (viven en `meta`/estado), así que no cuentan por construcción. Salientes (humanos, IA, automáticos) no cuentan. **Recomiendo contar los mensajes recuperados («ponerse al día»)**: son mensajes reales del cliente; excluirlos marcaría como «nunca respondió» a alguien que sí escribió y le mandaría un mensaje de reactivación que no merece (el prompt los excluye: lo dejo a tu decisión, D4).
- Para las condiciones de reglas el mismo cálculo se hace en vivo (una consulta `EXISTS` por contacto, solo cuando una condición lo pide).

---

## 5. Cómo se construye cada parte

### Parte 1 — «Activar seguimiento con IA» (API en Fase 1, pantalla en Fase 2)
- `GET /v1/conversations/:id/follow-up` → estado de la cadena vigente + **si se puede activar y el motivo si no** (sin agente, secuencia vacía o apagada, sin créditos, consentimiento revocado, WhatsApp oficial sin ventana, ya hay seguimiento, conversación finalizada, no es suya, solo lectura). + vista previa de pasos con la hora estimada de cada uno (horario del departamento aplicado) y aviso de los que caerían fuera de la ventana de 24 h.
- `POST /v1/conversations/:id/follow-up` (`Idempotency-Key`; permiso `inbox.reply` sobre la conversación) → bloquea la conversación `FOR UPDATE`, revalida y crea la cadena `origin = manual`, `anchor_at = chain_inbound_at = ahora` (así cualquier mensaje del cliente posterior es «respondió» y cualquier mensaje humano posterior cancela). Nota interna del sistema («Josué activó el seguimiento con IA») y auditoría.
- `POST …/follow-up/pause|resume|cancel`. Al reanudar, `next_send_at = max(vencimiento, ahora)` (D11).
- **Cuándo se cuenta el paso 1:** recomiendo **desde la activación** (predecible: «Próximo envío: …» en la confirmación) y no desde el último mensaje (que podría disparar un envío inmediato al pulsar).
- **Condición del botón «sin respuesta»:** el último mensaje no interno de la conversación es saliente (persona, IA o automático). «Sin respuesta desde hace N» = ahora − hora de ese mensaje (consulta puntual sobre `messages`, solo en el detalle, no en la lista).
- Concurrencia: dos pestañas ⇒ el índice único de cadena vigente + el de «un paso pendiente» dan 409 `FOLLOW_UP_ALREADY_ACTIVE`; activar justo cuando llega una respuesta ⇒ ambos bloquean la fila de la conversación; si gana la respuesta, la activación ve que el último mensaje es entrante y responde 409; si gana la activación, el hecho `message_received` la cierra como `replied`.
- Interfaz (Fase 2): barra sobre el redactor (escritorio) y compacta (móvil) + tarjeta en el panel del contacto junto al bloque del agente; confirmación en ventana (escritorio) u hoja inferior (móvil); botones ≥ 44 px; «Ver pasos» con estado y hora de cada uno.

### Parte 2 — Marcas y filtros en la lista (Fase 3)
- `follow_up: { status, step, total, next_send_at, silence_kind, replied_step }` por conversación, cargado **por página en `hydrate()`** (una consulta `WHERE conversation_id = ANY(...) AND is_current`), sin join en la consulta principal.
- Filtros del servidor: `follow_up_status`, `follow_up_step`, `follow_up_silence` y el atajo `follow_up=any` (= activo o pausado) como `EXISTS` sobre la cadena vigente; índice `(organización, status) WHERE is_current`. Entran también en `counts`. **No hay pestaña nueva.**
- Chips con ícono + texto (nunca solo color); en móvil un solo chip compacto en la fila de etiquetas, con `aria-label` completo. «Respondió al paso N» se ve **48 h** (D5); el filtro «Respondió» sigue disponible.
- **Volumen:** en la Fase 3 mido `EXPLAIN` con una base de prueba de 200 000 conversaciones antes de cerrar.

### Parte 3 — Aviso cuando el cliente responde (Fase 1)
- Oyente del hecho `message_received` (no histórico) dentro de la transacción de ingesta: si hay cadena vigente `active|paused` ⇒ `replied` (`replied_at`, `replied_step`), cancela el paso pendiente, deja nota interna y crea el aviso **una sola vez por mensaje** (índice único parcial). Destinatarios: el responsable de la conversación y quien la activó si es otra persona.
- `notifications.type = 'follow_up_replied'` (migración: ampliar el `CHECK` y su forma, igual que se hizo para las citas). Campana + en vivo + push **después** de confirmar. El push de «mensaje nuevo» de esa misma respuesta **se sustituye** por el de «respondió a tu seguimiento» (no dos avisos; D12).
- Si el agente está activo, atiende la respuesta como siempre (no cambia).

### Parte 4 — Automatizaciones (Fase 4)
- **Disparadores** (migración del `CHECK`): `follow_up_activated`, `follow_up_step_sent` (filtro opcional: paso N), `follow_up_finished_no_reply`, `follow_up_replied`. Se anuncian por `DomainEventBus` **dentro de la transacción** del servicio de estado.
- **Condiciones nuevas:** estado del seguimiento, paso (≥ N), tipo de silencio, días sin respuesta y «el cliente nunca ha respondido». Hoy `ContactFacts` es solo del contacto: se amplía con `followUp` (de la cadena vigente del contacto) y `neverReplied`, **cargados de forma perezosa** (solo si una condición los pide, para no encarecer cada `message_received`).
- **Re-evaluación tras «Esperar»** (corrige el límite actual): el paso `wait` gana la opción `cancel_if_client_replies` (D10). Al despertar, antes de continuar, el motor comprueba si el cliente escribió (mensaje entrante no histórico) **después de que empezó la ejecución**; si sí, cierra la ejecución como `skipped` con «El cliente respondió mientras esperaba» y deja los pasos restantes registrados como omitidos. Alternativa más general: condiciones de reanudación (descartada por ahora: más superficie). Límites (30 ejecuciones/hora por regla y contacto, profundidad 5, ciclos) **se mantienen**; los eventos nuevos se emiten con bajo volumen (uno por paso) y los emite el motor de seguimientos fuera de cualquier ejecución (profundidad 0).
- **Acciones:** sin cambios, salvo `move_stage` hacia «perdida» (sección 7). Verificado y dejado claro: oficial fuera de 24 h solo plantillas; **las automatizaciones no envían plantillas por Zernio** (no lo toco); QR respeta calentamiento y pausa; consentimiento revocado nunca.
- «Probar en seco» (`automation-dry-run.service.ts`): muestra cada condición nueva evaluada con un contacto real, incluida «nunca respondió».
- Editor: ya es «disparador → condiciones → acciones»; se añaden los campos y se revisa el apilado móvil con «Probar en seco» y «Guardar» siempre visibles.
- Tu ejemplo («terminó sin respuesta + nunca respondió → mover etapa → etiqueta → tarea → esperar 3 días → si sigue sin responder, plantilla») **queda soportado** con: disparador nuevo + condición nueva + `wait.cancel_if_client_replies` + `move_stage`.

### Parte 5 — Kanban (Fase 5)
Chip en la tarjeta (`GET /v1/opportunities` trae el resumen del seguimiento del contacto), filtro del tablero por estado. **Mover una tarjeta a mano NO cancela ni reinicia el seguimiento** (D9): el seguimiento es de la conversación, no de la etapa. Decisión de etapas en la sección 7.

### Parte 6 — Contactos y Analítica (Fases 5 y 6)
- Contactos: filtro y columna opcional «Seguimiento» con semántica de contacto = **«alguna de sus conversaciones abiertas tiene la cadena vigente en ese estado»** (`EXISTS`), usable en listas dinámicas, exportación CSV (anti-fórmulas, auditada) y audiencia de campañas (respetando consentimiento y topes). El asesor ve solo lo suyo (404 uniforme).
- Analítica: «Seguimientos del periodo» desde `agent_follow_up_runs` (enviados por agente y paso) + `agent_follow_up_chains` (respuestas, `replied_step`, terminados sin respuesta, recuperados), zona horaria de la empresa, permisos de analítica, descarga auditada.

---

## 6. Enmiendas y ADR

- **ADR-87 nuevo — «Seguimiento de la IA como dato»** (estado por cadena, transiciones eager + barrido, activación manual, avisos). Dentro de él:
  - **Enmienda al ADR-68:** (1) «solo el agente inicia la cadena» pasa a «el agente, o una persona **explícitamente**»; (2) «un mensaje humano cancela» pasa a «un mensaje humano **posterior al ancla** cancela» (la cadena manual toma `anchor_at` = activación); (3) las cadenas manuales no exigen agente `active` en la conversación; (4) `finished_no_reply`/`replied`/`paused` son estados nuevos; (5) escenario con `auto_start`.
  - **Enmienda al ADR-54:** disparadores y condiciones de seguimiento; `wait.cancel_if_client_replies`; `move_stage` puede cerrar como perdida con motivo (si eliges esa opción).
  - Notas a **ADR-57** (tipo de aviso nuevo), **ADR-50** (chip en la lista, barra en el chat) y **ADR-49** (etapa perdida por regla).
- Ninguna decisión contradice un ADR vigente: todas son ampliaciones. Si algo de lo anterior prefieres no ampliarlo, lo dejo fuera.

---

## 7. Kanban: «Descalificado» vs «No respondió» (necesito tu elección)

Hechos: hay **una sola** etapa perdida por pipeline; perder exige motivo; `move_stage` por regla hoy no puede ir a perdida; analítica cuenta perdidas por tipo de etapa y no agrupa motivos.

| | **Opción A — «Descalificado» = la etapa perdida, motivo «Sin respuesta» puesto por la regla** | **Opción B — «No respondió» = etapa **abierta** aparte** |
|---|---|---|
| Qué cambia | `move_stage` acepta la etapa perdida con motivo (campo `lost_reason` de la acción, por omisión «Sin respuesta»); la oportunidad se **cierra** (`closedAt`). | Nada en `moveByRule` (ya mueve a etapas abiertas). |
| Reportes | Cuenta como **perdida** en el embudo y en «pérdidas»; el motivo queda en la oportunidad. | Sigue como **abierta** (no infla pérdidas); se ve su volumen por etapa. |
| Reversibilidad | Cerrada: si el cliente vuelve, hay que reabrir/crear otra. | Abierta: si responde, se mueve a mano o por regla. |
| Riesgo | Descalificar por silencio sin intervención humana; no distingue «Perdido por precio» de «sin respuesta» salvo por el texto del motivo (no hay reporte por motivo hoy). | Se acumula en una columna si nadie la limpia. |

**Mi recomendación:** **B por defecto** («No respondió» como etapa abierta, que es lo que haces con tu flujo) y **A como segundo paso opcional** a los N días sin respuesta (esperar + «si sigue sin responder» → perdida con motivo «Sin respuesta»). Así lo reversible va primero y solo se cierra cuando ya pasó el tiempo. Construyo A solo si lo apruebas (agrega un cambio en `moveByRule` y en el editor de la acción).

---

## 8. Plan de fases, migraciones y pruebas

| Fase | Contenido | Migración (solo con tu OK; `when` > `1799600000000`) |
|---|---|---|
| **1** | Tabla de cadenas + servicio de estado + activar/pausar/reanudar/cancelar (API) + oyente de respuesta + aviso + barrido de reconciliación | `0182`: tabla, `chain_id`/`origin` en runs, `auto_start`, `notifications.type` + forma + único, relleno de cadenas históricas |
| **2** | Barra y botón en la conversación (escritorio y móvil) + panel del contacto | — |
| **3** | Resumen y filtros en la lista + chips | índice(s) si el `EXPLAIN` lo pide |
| **4** | Disparadores, condiciones, re-evaluación tras esperar, «Probar en seco» y editor | `CHECK` de `automations.trigger_type` |
| **5** | Kanban (chip, filtro, y A/B de etapas) y Contactos (filtro, columna, listas, CSV, campañas) | — |
| **6** | Tarjeta en Analítica | — |

Pruebas por fase como pides: unitarias (silencio, transiciones, qué botón se ofrece, re-evaluación), API con PostgreSQL real con A↔B y todos los casos de concurrencia (dos pestañas, activar vs respuesta, tareas simultáneas sin doble envío ni dos pasos pendientes), proveedores falsos (IA, WhatsApp oficial, QR, Zernio), componentes y E2E en Edge (1280/1440 y 360/390/412, claro y oscuro, sin desborde, contraste). CLAUDE.md se actualiza al terminar cada fase con lo que queda sin validar.

**Sin validar de antemano (lo diré en cada fase):** OpenAI real escribiendo el seguimiento, WhatsApp oficial real (ventana, plantillas), Evolution real (calentamiento, entrega), Zernio real, navegador y aparatos reales, lector de pantalla y volumen real.

---

## 9. Decisiones que necesito de ti (con mi recomendación)

| # | Decisión | Recomendación |
|---|---|---|
| **D1** | Modelo: tabla por cadena (historial, analítica) vs derivar todo de `runs` | **Tabla por cadena** |
| **D2** | Paso 1 de una activación manual se cuenta… | **Desde la activación** (no desde el último mensaje) |
| **D3** | ¿Secuencia solo manual sin arrancar sola? | **Sí: `auto_start`** (si no, hay que tener el escenario encendido y arrancaría solo) |
| **D4** | `silence_kind` por conversación o por contacto; ¿contar mensajes recuperados? | **Por conversación; contar los recuperados** (el prompt los excluye: confírmame) |
| **D5** | «Respondió al paso N» visible en la fila; ventana de recuperación | **48 h en la fila; 7 días para marcar «recuperado»** |
| **D6** | Cliente que nunca escribió por WhatsApp **oficial** | **Botón desactivado con motivo**; seguimiento con plantilla por paso = fase aparte (la apruebas aparte) |
| **D7** | Kanban A, B o B + A diferido | **B por defecto + A opcional a los N días** |
| **D8** | Permiso de activar | **Reutilizar `inbox.reply`** (administrador y asesor sobre lo suyo; sin migración de permisos) |
| **D9** | Mover la tarjeta a mano | **No cancela ni reinicia** el seguimiento |
| **D10** | «Esperar» → re-comprobación | **Opción `cancel_if_client_replies`** en el paso de espera (no condiciones genéricas) |
| **D11** | Reanudar tras pausa | **`max(vencimiento, ahora)`**; lo vencido sale en el siguiente tramo abierto |
| **D12** | Aviso de respuesta | **Sustituye** al de «mensaje nuevo» para esa respuesta (un solo aviso) |
| **D13** | Documentar todo en **ADR-87** (con las enmiendas a 68 y 54) | **Sí** |

No escribo código ni aplico migraciones hasta tu OK y tus respuestas a D1–D13 (puedes responder «todas con tus recomendaciones», salvo la D4 y la D7 que quiero que confirmes tú).
