# V26 · Fase A — Verificación previa: productos con fotos y agente de IA que las envía

> 2026-11-29 · Solo lectura. No se cambió código ni datos. `main` en `46a4792`. Borrador de decisión: **ADR-78 (PROPUESTO)** en [ADR.md](ADR.md).
> **Aprobado el 2026-11-29** con las recomendaciones (D1 a D6). Después de este informe la 0162 se usó para el retraso de respuesta: las migraciones de V26 corren un número (26.0 = 0163, 26.1 = 0164, 26.3 = 0165).
> Staging se consultó con transacciones de solo lectura y solo se leyeron conteos.

## 1. Resumen

- La base del prompt existe y V26 se puede construir sin cuentas ni proveedores nuevos.
- Hay **4 huecos en el código actual** que impiden cumplir tal cual el orden, las guardas y la pausa entre fotos (§4). Tres afectan también a lo que el agente envía hoy.
- Hay **3 puntos del prompt que ya no coinciden** con el sistema (§5). El prompt pide parar y preguntar: están en §7.
- Siguiente migración libre: **0162** (aplicadas en staging 162, de la `0000` a la `0161`; última marca `1797700000000`; la nueva debe llevar una mayor, fijada a mano). Si la Fase 2 de atribución se construye antes, V26 usará la 0163.

## 2. Estado verificado contra el código

| Pieza | Resultado |
|---|---|
| `queue_products` (nombre ≤ 120, tipo, precio, activo; hasta 200; sin DELETE; `queues.manage`) | Coincide. Sin descripción ni fotos. El nombre es único por departamento |
| `media_assets.usable_by_ai` | Coincide: la API ya permite cambiarlo (`PATCH /v1/library/assets/:id`, con bloqueo `VIRUS_SCAN_REQUIRED`), no tiene efecto y en la web el control está desactivado («próximamente») |
| `LibraryService.readForSend`, `ConversationAttachmentsService.fromLibrary` | Coincide. **Ninguno sirve tal cual para el agente**: ambos suponen una persona (permisos, auditoría «manual», dueño de la conversación) |
| Herramientas (`update_contact_fields`, `create_task`, `transfer_to_person`; `MAX_TOOL_ROUNDS = 2`, 4 llamadas por vuelta) | Coincide. `ai_tool_calls` tiene un `CHECK` con los tres nombres: la migración debe ampliarlo |
| Mensajes del agente (`sender_type = 'ai'`, texto, cola común) | Coincide. El hilo ya muestra «Agente de IA» sobre cualquier mensaje suyo, también imágenes |
| `message_attachments` sin origen | Coincide |
| `agents` sin opción de compartir productos | Coincide |
| `ai_limits` editable por el Súper Admin | Coincide (en staging: 100 pruebas, 50 sugerencias, 200 seguimientos, 300 imágenes, 200 transcripciones) |
| Tabla nueva | Debe registrarse en la auditoría del catálogo (permiso `DELETE` solo para el pivote, como `contact_tags`), en la prueba de superficie de la base, en «Descargar todo» y quedar cubierta por el borrado definitivo |

## 3. Cómo funciona hoy cada camino

### 3.1 Mensaje del agente
`AgentRuntimeService.runDue` toma una conversación (`FOR UPDATE … SKIP LOCKED`, arrendamiento de 3 min) → `AgentTurnService.run` (busca en documentos, llama al modelo, ejecuta herramientas) → `finish` abre **una** transacción: bloquea la conversación, descarta si está cerrada o si una persona escribió, inserta los textos con `sender_type = 'ai'`, estado `queued` y `sent_at` creciente (`sendReplies`), notas y estado.

- **Orden:** los dos despachadores (oficial y QR) no envían un mensaje mientras haya uno anterior de la conversación en cola (`(sent_at, id)`). La tarea de salida pasa cada 5 s.
- **Sin duplicados:** mensajes y «ya atendido» (`handled_until`) se guardan en la misma transacción; si falla, no queda nada y el turno se repite entero.

### 3.2 Adjunto de una persona
`fromLibrary` comprueba que la persona puede escribir → copia el objeto, lo revisa y crea un adjunto `ready` sin mensaje (vence solo a las 24 h) → `OutboundService.sendMedia` crea el mensaje humano, detiene el SLA y marca la conversación «esperando».

**Para el agente** hace falta un camino propio, sin `assertCanReply`, sin `stopOnReply`, sin cambiar estado ni no leídos, con auditoría de origen `ai`. Las respuestas rápidas con archivos (V25) ya hacen el patrón correcto: copiar fuera de la transacción e insertar todo en una.

### 3.3 Envío por QR (punto 6 del prompt)
Un mensaje de imagen del agente saldría por `QrOutboundService` → `EvolutionProvider.sendMedia`, **el mismo código** que usa una persona. No hay camino paralelo: los arreglos de los PR 145 y 146 le aplican sin hacer nada.

### 3.4 Calentamiento del QR (punto 5)
- **Confirmado:** una respuesta a un cliente que escribió en las últimas 24 h (que no sea de campaña) no se frena con el tope diario. Sus mensajes sí **cuentan** para el total de 24 h que limita campañas y contactos en frío, y para el aviso de volumen.
- **No se confirma la pausa de 4 s entre fotos:** ver hueco H3.

## 4. Huecos encontrados (leídos en el código; no reproducidos)

| # | Hueco | Efecto en V26 | Arreglo propuesto |
|---|---|---|---|
| H1 | Si el texto falla de forma definitiva, el despachador sigue con el siguiente de la cola | Saldrían **fotos sin texto**, contra la opción A | Cada foto recuerda su texto (`meta.after_message_id`); si ese falló, la foto se da por fallida con ese motivo (en los dos despachadores) |
| H2 | `finish` no vuelve a mirar el estado del agente: solo conversación cerrada y mensaje humano. Una **pausa con el botón** mientras el modelo piensa no descarta la respuesta; tampoco apagar el agente o quitarle la conexión | «Agente pausado ⇒ nada se envía» no se cumple hoy, ni para el texto | Revalidar bajo el mismo bloqueo: estado `active`, agente encendido y con la conexión, y que el turno siga siendo el propio |
| H3 | La pausa mínima del QR se mide contra `sent_at`, que es la hora en que se **creó** el mensaje, no la de envío | Con texto y 3 fotos creados a la vez, a partir de que pasan 4 s salen **seguidos, sin pausa**. Pasa hoy con respuestas divididas, respuestas rápidas con archivos y seguimientos | Columna `messages.dispatched_at` (la pone el envío) y la pausa se mide contra `coalesce(dispatched_at, sent_at)` |
| H4 | El agente en vivo **no mira el consentimiento** para contestar texto (solo las herramientas que tocan la ficha) | El prompt pide «mismas guardas que el texto» y «revocado ⇒ nada»: hoy son cosas distintas. En staging: 0 mensajes del agente a contactos revocados | Decisión D3 (§7) |

Además:
- **Turno de más de 3 minutos:** `finish` no comprueba que el arrendamiento siga siendo suyo; con varias instancias podría responder dos veces. Con las fotos se corrige con identificadores derivados del turno (el segundo intento choca y se deshace) y la revalidación de H2.
- **«No afirmar lo que no se envió»:** si la foto se copia al cerrar el turno, el modelo ya habrá escrito «aquí van». Por eso se propone **copiar y revisar la foto cuando el modelo llama a la herramienta** (queda un adjunto sin mensaje, que la tarea de siempre borra a las 24 h si no se usa) y al cierre solo crear los mensajes. Queda un caso inevitable: que Meta o Evolution rechacen la foto después; se verá en el hilo como fallida.
- **Respuesta sin texto:** si el modelo solo llama a la herramienta y no escribe, no se envían fotos y se aplica el reintento de «respuesta vacía».

## 5. Diferencias con el prompt

1. **PNG transparente (punto 6 y prueba 10).** El prompt pide conservar `.png` e `image/png`. Desde el PR 146 (aprobado hoy) una imagen enviada como foto sale **sobre fondo blanco, como `.jpg`**, porque Evolution la convierte a JPEG de todos modos. La prueba 10 debe decir: PNG transparente sale sobre blanco; sin extensión sale `.jpg`.
2. **«Texto primero (un mensaje)».** 5 de los 7 agentes de staging tienen **respuestas divididas**: el texto son varios mensajes. Decisión D1.
3. **Simulador.** No tiene conversación, así que no sabe de qué departamento tomar el catálogo. Hace falta un selector «Probar como cliente del departamento…» (D4).

## 6. Datos reales de staging

| Empresa | Productos activos (departamento) | Imágenes en biblioteca | Conversaciones abiertas sin departamento |
|---|---|---|---|
| ACADEMIA SICP | 3 | 4 (3 JPEG, 1 PNG; máx. 324 KB) | 36 de 421 |
| Growth Consulting | 2 | 1 (JPEG, 324 KB) | 0 de 5 |
| Jakilu Academy | 11 | 1 (JPEG, 272 KB) y 9 PDF (7 de más de 5 MB) | 243 de 797 |
| Pasiel | 1 | 0 | 0 de 577 |
| Emaus | 0 | 2 (PNG, hasta 2 MB) | 64 de 64 |

- **17 productos** en total, 11 como máximo en un departamento: el tope de 40 sobra hoy.
- **Ninguna** imagen está marcada «disponible para la IA».
- No hay WebP ni imágenes de más de 5 MB: la biblioteca solo admite JPEG y PNG de hasta 5 MB, así que no pueden existir.
- Agentes encendidos con una conexión vigente: ACADEMIA SICP (QR) y Growth Consulting (QR y oficial). Las tres conexiones tienen departamento. Jakilu tiene un agente encendido, pero sin una conexión vigente.
- El agente lleva 618 mensajes enviados (354 en 7 días).
- Todas las imágenes figuran sin revisar por antivirus (`skipped`).

### Cuántos productos mostrarle al modelo
Proponer **solo los que tienen al menos una foto disponible**, hasta 40, con la descripción recortada a 200 caracteres para el modelo (en la ficha siguen los 500). Si hubiera más de 40: primero los que comparten palabras (sin acentos) con los últimos mensajes del cliente y después por nombre. El peor caso son unos 10 000 caracteres (≈ 3 000 a 3 500 tokens, estimado) **en cada vuelta del modelo**, aunque el cliente no pida fotos: sube el costo en créditos de cada turno de ese agente.

## 7. Decisiones que necesito

| # | Pregunta | Recomendación |
|---|---|---|
| D1 | Con respuestas divididas, ¿todos los bloques de texto y después las fotos, o juntar el texto en uno cuando hay fotos? | **Todos los bloques y después las fotos** (respeta la configuración del agente) |
| D2 | ¿Arreglo H1, H2 y H3 en una rebanada previa «26.0», aunque cambien el comportamiento actual (texto del agente y pausa del QR)? | **Sí.** Sin ellos no se cumplen el orden, las guardas ni la pausa |
| D3 | Contacto con consentimiento revocado: ¿se bloquean solo las fotos, o también la respuesta de texto del agente? | **En V26 solo las fotos** (la herramienta no se ofrece). Callar al agente ante quien escribe es una decisión aparte |
| D4 | Simulador: ¿selector de departamento? | **Sí**, con el de la conexión del agente por omisión |
| D5 | PNG: ¿se mantiene el fondo blanco del PR 146 para las fotos del agente? | **Sí** |
| D6 | `source_asset_id`: ¿también en los envíos humanos? | **Sí**: son tres puntos y un campo cada uno (chat, respuestas rápidas, automatizaciones). Así «no repetir en 24 h» cuenta también lo que ya envió una persona |

Las decisiones 1 a 9 del prompt se toman como recomienda (la 7 ya aprobada); la 10 queda resuelta en D6.

## 8. Plan por rebanadas (un PR cada una)

| Rebanada | Contenido | Migración |
|---|---|---|
| **26.0** Envío fiable | H1, H2 y H3 con sus pruebas | 0162 (`messages.dispatched_at`) |
| **26.1** Modelo y API | `description`, `product_assets`, `source_asset_id`, `PUT …/photos`, ampliación del listado y de «usos» del archivo, A↔B, catálogo de auditoría y «Descargar todo» | 0163 |
| **26.2** Pantallas | Catálogo con descripción y fotos, «Disponible para la IA» con confirmación, «Usado en N productos», 320 px y tema oscuro | — |
| **26.3** Herramienta y opciones | `share_product_photos`, opciones del agente, topes (con candado por empresa), nota, auditoría y bloque en Comportamiento | 0164 (`agents`, `ai_limits.shares_per_day`, `ai_tool_calls`) |
| **26.4** Simulador y punta a punta | Fotos «en seco», selector de departamento, E2E | — |

Si no se aprueba D2, desaparece la 26.0 y las migraciones corren un número.

## 9. Lo que no se pudo verificar

- Que el modelo real use la herramienta, respete los códigos y no afirme envíos que no ocurrieron (OpenAI real).
- Varias imágenes seguidas por Meta y por Evolution reales; el efecto de la pausa en el bloqueo de números.
- Los huecos H1 a H3 están leídos en el código, no reproducidos con una prueba; la 26.0 empieza escribiendo la prueba que falla.
- El valor de `REQUIRE_VIRUS_SCAN` en staging (no se leyeron variables del servicio). Si estuviera activo sin antivirus, ninguna foto podría marcarse para la IA.
- Crecimiento del almacenamiento: cada envío copia el archivo y lo enviado no vence ni cuenta en el cupo de la biblioteca. Con el tope de 300 al día y fotos de 2 MB serían hasta 600 MB diarios por empresa.
- Costo real en créditos del catálogo dentro del mensaje; navegador real y lector de pantalla.
