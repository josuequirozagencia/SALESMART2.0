# Fase A — tres mejoras (informe, sin código)

Fecha: 2026-12-09. Estado: **PROPUESTO, a la espera del OK del responsable**. Nada de esto está construido. Ninguna migración se aplica sin aprobación.

Orden de trabajo (de lo más simple a lo más complejo; una fase por PR):

1. **Parte 2 — Filtros de fecha en Contactos** (sin tablas nuevas; un índice).
2. **Parte 1 — La IA actualiza el nombre del contacto** (una migración pequeña).
3. **Parte 3 — Plantillas de WhatsApp con archivos** (la más compleja; depende de Meta y de Zernio). Se propone **reordenar sus fases** (ver §3.8).

Cómo se verificó: lectura del código (rutas citadas abajo), documentación de Meta (páginas «Template media», «Template components» y «Graph API › Resumable Upload») y la documentación de Zernio. Lo que **no** se pudo confirmar se marca **SIN VERIFICAR** y se resuelve con una prueba real antes de construir esa pieza. No se consultó la base de staging.

---

## PARTE 2 — Filtrar Contactos por fecha de creación y de actualización

### 2.1 Qué existe hoy
- `contacts.created_at` y `contacts.updated_at` existen. La API ya **ordena** por ambos (`sort=created_at|updated_at`, `contacts.repository.ts:123`) y la tabla ya tiene las columnas opcionales «Creado» y «Actualizado» (`apps/web/src/features/contacts/columns.ts`). **Faltan solo los filtros.**
- El esquema de filtros (`contacts/contact-filters.ts`, `contactFiltersShape`) lo comparten `GET /contacts`, las listas dinámicas, la exportación y la audiencia de campañas. Si se amplía ahí, llega a todos sin duplicar.
- Índices: existe `contacts_org_created_idx (organización, created_at, id)` parcial a vigentes. **No existe uno para `updated_at`**: ordenar por esa columna ya hoy recorre la empresa entera.
- La tabla muestra `shortDate` (`apps/web/src/lib/format.ts:13`): usa la zona horaria **del navegador** y solo día/mes, sin año. Hay que pasarla a la zona de la empresa (la web ya tiene `lib/zone.ts` y `time_zone` de la empresa).
- Los filtros de Contactos viven en `useState` (`ContactsPage.tsx`), **no en la dirección de la página**. Reflejarlos es trabajo nuevo.
- Helpers de zona horaria ya probados en la API: `time/zone.ts` (`localDate`, `addDays`, `instantAt`, `offsetMs`, cambio de hora incluido).

### 2.2 Qué mueve `updated_at` hoy (verificado)
| Camino | ¿Actualiza `updated_at`? |
|---|---|
| Editar la ficha (`PATCH`): nombre, correo, teléfonos, responsable, consentimiento, etiquetas personalizadas y campos personalizados | Sí (si hubo cambios) |
| Importar y «completar vacíos» | Sí |
| Cambiar responsable (asignación, tomar) y borrar el contacto | Sí |
| Conceder o revocar consentimiento (formulario, «BAJA») | Sí |
| Atribución de un anuncio (primer y último toque) y completar perfil desde GoHighLevel | Sí |
| Aprender un teléfono nuevo (`learnSharedPhone`, `learnGhlPhone`) | **No** |
| Etiquetas del sistema (Lead, Cita agendada, Venta) y etiquetas puestas por otros caminos | **No** |
| Campos personalizados escritos por la IA, por formularios o por importación | **No** (solo cuando pasan por `PATCH`) |
| Vincular o desvincular una empresa de contactos | **No** |
| Foto de perfil, canal fijado al crear | No (correcto: no son cambios de la ficha) |

### 2.3 Definición propuesta de «Actualizado»
> **Última vez que cambió un dato de la ficha del contacto:** nombre, correo, teléfonos, responsable, consentimiento, etiquetas (personalizadas y del sistema), campos personalizados, empresa vinculada y atribución.

**No cuenta:** llegar o enviar un mensaje, notas, tareas, oportunidades, ventas, citas, foto de perfil ni leer el contacto. (Para «última actividad» ya existe la conversación.)

**Corrección mínima:** una función común `touchContacts(tx, ids)` (un `UPDATE contacts SET updated_at = now()`) llamada desde los caminos de la tabla marcados «No». Se usa una función y **no un trigger**: un trigger contaría también la foto de perfil y otros cambios que no son de la ficha. No se rellena historia (no hay forma de reconstruirla); las fechas antiguas quedan como están.

### 2.4 Diseño
**API.** Dos filtros independientes (`created`, `updated`), cada uno con **un atajo** o **un rango**:
- Atajo: `created_preset` / `updated_preset` ∈ `today | yesterday | last_7d | last_30d | this_month | last_month`.
- Rango: `created_from`, `created_to` (y `updated_*`), fechas `AAAA-MM-DD` **de la empresa**; cualquiera de las dos puede faltar.
- Validación con Zod: atajo y rango son excluyentes; fechas reales (no 31 de febrero); `desde ≤ hasta`; todo error es `400 VALIDATION_ERROR` con el campo y un mensaje en español.
- Semántica (zona de la **empresa**, no UTC ni la del navegador): el día es `[00:00 del día, 00:00 del siguiente)`, calculado con `instantAt`, así «hasta el 15» incluye todo el día 15 y los cambios de hora no rompen nada. «Últimos 7 días» = hoy y los 6 anteriores; «Últimos 30 días» = hoy y los 29 anteriores; «Este mes» = del 1 a hoy; «Mes pasado» = el mes calendario anterior completo.
- Una función pura `resolveDateFilter(filtro, zona, ahora) → { from: Date | null, to: Date | null }` con sus pruebas.
- **Listas dinámicas**: se guarda el atajo (`last_7d`), no las fechas calculadas, y se evalúa al abrir la lista; las fechas absolutas quedan fijas. **Campañas**: la audiencia ya se congela al lanzar, así que un atajo se evalúa en ese momento (se documenta en la pantalla de vista previa).
- Exportación y búsqueda usan el mismo esquema; el alcance de cada persona (el asesor ve solo lo suyo; 404 uniforme) no cambia: los filtros solo restringen más.
- Cursor: el orden por fecha ya usa cursor `(fecha, id)`; no cambia.

**Datos (necesita tu OK).** Una sola migración: `contacts_org_updated_idx` sobre `(organization_id, updated_at, id) WHERE deleted_at IS NULL`. Se revisa el plan de consulta (`EXPLAIN`) con 200 000 contactos de prueba antes de cerrar la Fase 1.

**Web.** Un componente `DateRangeFilter` (dos instancias: «Creado» y «Actualizado») dentro de `FilterBar`: atajos, «Personalizado» con dos `<input type="date">`, «Limpiar». Todos los filtros de Contactos (no solo las fechas) viajan en la dirección de la página (`useSearchParams`, `replace`, con funciones `toSearch`/`fromSearch` probadas) para poder compartir y recargar. Columnas «Creado» y «Actualizado» con año y zona de la empresa. Accesible: etiquetas visibles, objetivos táctiles ≥ 44 px en móvil, sin desborde a 360 px, contraste AA en los cuatro temas.

### 2.5 Riesgos y decisiones para ti
1. **Definición de «Actualizado»** (§2.3) y la corrección de los caminos marcados «No» (cambia cuándo se «mueven» contactos que hoy no se mueven).
2. **Migración del índice** (0179, `when` mayor que el de la 0178).
3. «Últimos 7 días» = **7 días calendario incluyendo hoy** (no «hace 7×24 h»).
4. «Seleccionar todos los que cumplen el filtro» **no existe hoy** (la selección es de los contactos cargados, hasta 500). No lo agrego; solo se asegura que la selección respete los filtros.

### 2.6 Fases
- **Fase 1:** esquema de filtros, función de fechas, `touchContacts`, índice, listas dinámicas, exportación y campañas; pruebas unitarias y de API con PostgreSQL real (A↔B, alcance del asesor, combinación con otros filtros, cursor, listas, exportación, rango inválido, plan de consulta).
- **Fase 2:** interfaz (filtros, atajos, dirección de la página, columnas), pruebas de componentes y E2E en Edge (escritorio y móvil, claro y oscuro).

---

## PARTE 1 — La IA actualiza el nombre del contacto

### 1.1 Qué existe hoy
- `contacts.name` es obligatorio (1–200). **No se guarda el origen del nombre.** Un nombre de perfil de WhatsApp no se distingue de uno escrito por una persona.
- El nombre del perfil entra **solo al crear** el contacto (`findOrCreateByPhone`, `resolveWhatsapp`, `resolveSocial`, GoHighLevel). Si no hay nombre, el contacto queda con su teléfono («+593…»), «Contacto sin teléfono», «Contacto de Messenger/Instagram» o «Contacto de GoHighLevel».
- La IA ya tiene `update_contact_fields` (solo campos personalizados) con reglas que sirven de modelo: nunca pisa lo que escribió una persona (`updated_by`), no vacía campos, no toca contactos con consentimiento revocado, audita con origen `ai` y deja el registro en `ai_tool_calls`.
- El nombre **no se copia** en ninguna tabla (la bandeja, las listas y las respuestas rápidas lo leen del contacto). Excepción: los **mensajes programados** guardan el texto ya armado.
- Hacia GoHighLevel el nombre solo viaja cuando se crea o vincula el contacto o en la siguiente sincronización de etiquetas (`upsertContact`); no hay un envío propio del nombre.

### 1.2 Propuesta de datos (necesita tu OK; una sola migración)
1. `contacts.name_source text NOT NULL DEFAULT 'manual'` con CHECK `IN ('profile','manual','ai','import','form')`.
2. `agents.update_name_enabled boolean NOT NULL DEFAULT false`.
3. Ampliar `ai_tool_calls_tool_valid` con `update_contact_name`.

**Quién escribe cada valor:** canal al crear (WhatsApp, Messenger, Instagram, GHL) → `profile`; alta manual y edición de la ficha → `manual`; importación → `import`; formulario → `form`; la herramienta → `ai`; `completeProfile` de GoHighLevel → `profile`.

**Relleno de los contactos existentes (prudente).** Por defecto `manual`. Se pasa a `profile` solo si **las tres** se cumplen: `created_by IS NULL`, `source IN ('whatsapp','messenger','instagram','ghl')` y no existe en `audit_logs` (de solo inserción) un cambio de `name` hecho por una persona. `source = 'import'` → `import`; `source = 'form'` → `form`. Antes de aplicarla en staging, la Fase 1 deja el conteo por valor para tu revisión.

*Alternativa sin columna:* deducirlo siempre de `audit_logs`. No la recomiendo: cada camino futuro que cree contactos tendría que auditar bien o el nombre quedaría protegido o desprotegido sin avisar.

### 1.3 Reglas de la herramienta `update_contact_name`
- **Se ofrece al modelo solo si** el agente tiene la opción activa y el contacto es reemplazable: `name_source IN ('profile','ai')` **o** el nombre es un valor automático (teléfono, «Contacto sin teléfono», «Contacto de Messenger/Instagram/GoHighLevel», «Sin nombre»). Nunca pisa `manual`, `import` ni `form` (salvo nombre automático). El servidor vuelve a comprobarlo al ejecutar (el modelo no manda).
- **Consentimiento revocado:** no se toca.
- **Validación en el servidor** (`validateContactName`, pura): normaliza Unicode, quita espacios sobrantes, de 2 a 60 caracteres, hasta 5 palabras, **solo letras, marcas, espacios, apóstrofo, punto y guion** (sin dígitos, «@», «/», «:», saltos de línea). Si todo viene en minúsculas o en mayúsculas se pasa a mayúscula inicial por palabra, conservando partículas (`de`, `del`, `la`, `los`, `y`, `van`, `von`); un nombre mezclado («McDonald», «de la Cruz») no se toca. Esto impide enlaces, teléfonos y correos y deja muy poco espacio para texto de instrucciones; no puede detectar el sentido. Por eso el nombre sigue tratándose como **dato**, nunca como instrucción (regla fija ya existente).
- **Tope:** **2 cambios por conversación** (el primero y una corrección), contados desde `ai_tool_calls`. El servidor no puede saber si el cliente «corrigió de forma explícita», así que el tope numérico sustituye esa condición. La IA puede pisar un nombre puesto por la IA, nunca uno `manual`.
- **Cada cambio:** auditoría con origen `ai` (campo `name`, valor anterior y nuevo, nada más), nota interna «El agente actualizó el nombre de X a Y» y `name_source = 'ai'`; `updated_at` se actualiza (con la función de la Parte 2). Si una persona vuelve a editar el nombre, pasa a `manual`.
- **Simulador «Probar»:** solo muestra «cambiaría el nombre de X a Y» (`dryRun`), sin escribir.

### 1.4 Propagación (verificado)
- Bandeja, listas, avatar con siglas, exportaciones, `{{primer_nombre}}`/`{{nombre}}` de respuestas rápidas, plantillas, campañas y seguimientos leen el nombre **en el momento de usarlo**: se actualizan solos.
- **Mensajes programados** ya armados conservan el nombre viejo (aceptable; se documenta).
- **GoHighLevel:** hoy el nombre solo viaja en la creación/vinculación y en la próxima sincronización de etiquetas. Propagar cada cambio exigiría un tipo nuevo de envío. **Recomiendo dejarlo fuera de esta parte** (lo decides tú).
- GoHighLevel no podrá volver a pisar el nombre puesto por la IA: `completeProfile` solo reemplaza nombres automáticos.

### 1.5 Interfaz
Agentes IA › Comportamiento › «Qué puede hacer con los datos del cliente»: casilla **«Actualizar el nombre del contacto»** con el texto «Solo cuando el cliente te dice su nombre y no lo escribió una persona». Apagada por omisión; sin cambios para los agentes actuales.

### 1.6 Riesgos y decisiones para ti
1. Migración (columna, opción y CHECK) y la regla de relleno (§1.2).
2. Tope de 2 por conversación (§1.3).
3. Dejar fuera la propagación a GoHighLevel (§1.4).
4. Un nombre dado por el cliente puede ser **solo el primer nombre** («Soy Juan») y reemplazar uno más completo del perfil. Es el comportamiento pedido; si prefieres no empeorar un nombre completo, se puede exigir que el nuevo tenga al menos tantas palabras que el actual (lo dejo fuera salvo que lo pidas).

### 1.7 Fases
- **Fase 1:** migración, `validateContactName`, `name_source` en todos los caminos, herramienta, reglas, auditoría, nota, simulador en seco y pruebas (A↔B, no pisa manual, sí pisa perfil o vacío, consentimiento revocado, validaciones, tope, auditoría y nota; marcas nuevas en el fake de IA).
- **Fase 2:** interfaz (casilla), pruebas de componente y E2E, verificación de la propagación.

---

## PARTE 3 — Plantillas de WhatsApp con archivos adjuntos

### 3.1 Qué existe hoy
- **Crear** (`templates/new-template.ts`, 82.4a): solo encabezado de **texto**; cuerpo, pie y hasta 3 botones (incluye `REQUEST_CONTACT_INFO`). Adaptadores: Meta (`MetaCloudProvider.createTemplate`) y Zernio (`ZernioProvider.createTemplate`).
- **Sincronizar:** el normalizador conserva `header.format` (`text|image|video|document|location|other`). Una plantilla con encabezado multimedia se guarda pero queda **no enviable** («Lleva una imagen en el encabezado: se podrá usar cuando estén los adjuntos», `template-model.ts:63`).
- **Enviar:** `WhatsAppProvider.sendTemplate` y la tarea de salida llenan solo parámetros de **texto**. Por Zernio, en una conversación existente se manda `template.elements[].components`; al abrir una conversación (ADR-85) se manda `templateParams` como lista plana de texto.
- `MetaCloudProvider.sendMedia` ya **sube** archivos a Meta (`POST /{número}/media`, devuelve un id) y las plantillas no lo usan.
- **Quién más envía plantillas** (todos por `OutreachService.sendTemplate` → `TemplatesService.getSendable`): campañas, automatizaciones y seguimiento de formularios. Además, el selector del Inbox y «Iniciar conversación» (ADR-85).
- Los adjuntos usan un solo proceso (tipo por contenido, tamaño por tipo, antivirus, clave `org/<empresa>/…`, URL firmada) y la Biblioteca (ADR-75) ya sabe **copiar** un archivo a un adjunto propio del mensaje.

### 3.2 Tabla de límites de Meta (documentación vigente)
| Tema | Dato verificado | Fuente |
|---|---|---|
| Tipos de encabezado | TEXT, IMAGE, VIDEO, GIF, DOCUMENT, LOCATION; un solo encabezado por plantilla | «Template components» |
| **Audio** | **No es un tipo de encabezado** (no figura entre los formatos ni entre los tipos que admite la subida) | «Template components», «Resumable Upload» |
| GIF | MP4 de hasta 3,5 MB; solo en la «Marketing Messages API» → **se excluye** | «Template components» |
| Imagen | JPEG y PNG, 8 bits RGB/RGBA, **5 MB** | «Media» |
| Video | MP4 y 3GPP, H.264 + AAC, **16 MB** | «Media» |
| Documento | El encabezado admite «un documento, como un PDF»; la subida de la muestra solo acepta `application/pdf`. **Decisión: solo PDF en la v1** | «Template components», «Resumable Upload» |
| Muestra al **crear** | Subida reanudable: `POST /<APP_ID>/uploads` (nombre, tamaño, MIME) → `upload:<id>`; luego `POST /upload:<id>` con `file_offset: 0` y **token de usuario** → `{"h": "<handle>"}`. El `header_handle` va en `example.header_handle` | «Template media», «Graph API › Upload» |
| Al **enviar** | Parámetro de encabezado `{type:"image"\|"video"\|"document", …:{ id \| link }}`; `id` = medio subido a `/{número}/media`; `link` = URL pública que Meta descarga | «Template media» |
| Vida de los ids | Los ids de `/media` duran 30 días (fuente secundaria); el `handle` de la muestra **no es un id de medio** y no sirve para enviar; su duración **SIN VERIFICAR** → subirlo y crear la plantilla en la misma operación | búsqueda de Meta |
| ¿El archivo al enviar puede ser distinto de la muestra? | La muestra se usa en la revisión; Meta no lo dice en las páginas leídas. **SIN VERIFICAR** → se prueba con Meta real en la Fase 1 | — |
| Nombre del documento al enviar | No documentado en lo leído. **SIN VERIFICAR** | — |

**Tope efectivo en Sales Smart** (el menor entre Meta y nuestro proceso de adjuntos): imagen 5 MB, video 16 MB, PDF 25 MB.

### 3.3 Zernio (lo que se pudo y no se pudo confirmar)
- La guía de creación de Zernio (`POST /v1/whatsapp/templates`) solo muestra un componente de cuerpo; la lista de formatos de encabezado (texto, imagen, video, gif, documento, ubicación) sale del cliente generado de Zernio, no de una guía.
- **No hay documentación** de cómo entregar la muestra del encabezado (`header_handle`) ni de cómo enviar un encabezado multimedia: la guía de envío solo describe `templateParams` (lista plana de texto) para abrir conversaciones.
- Conclusión: **SIN VERIFICAR**. Hace falta una prueba real con una cuenta de WhatsApp conectada por Zernio (o una consulta a su soporte) **antes** de prometer plantillas con medios por Zernio. Si no lo soportan: esas cuentas siguen con plantillas de texto y las plantillas con medios se crean en Meta y se sincronizan, con el mensaje claro «Esta plantilla lleva archivo y por este canal aún no se puede enviar».

### 3.4 Problemas que romperían algo (y cómo se evitan)
1. **Campañas, automatizaciones y seguimiento de formularios** llaman al mismo `getSendable`. Si una plantilla con medios pasa a «enviable», esos tres caminos la mandarían **sin archivo** y Meta la rechazaría. → `sendable` pasa a significar «se puede enviar desde el Inbox con archivo»; `OutreachService` (campañas, automatizaciones, formularios) **sigue rechazando** las plantillas con medios con el motivo «lleva archivo» hasta la Fase 4. Se agrega una prueba que lo exige.
2. **«Iniciar conversación» (ADR-85)** usa el mismo selector: o lleva el archivo o bloquea esas plantillas; por Zernio se bloquea mientras no esté verificado.
3. **El archivo por defecto no puede ser el de Meta**: la muestra que Meta devuelve es un enlace propio que caduca. Hace falta guardar el nuestro.
4. **Crear con medios necesita el App ID y un token de usuario.** Hoy el App ID solo existe para empresas con su propia app de Meta (ADR-80, `meta_apps`); y el adaptador usa el token de acceso del número. **SIN VERIFICAR:** que un token de usuario del sistema sirva para `POST /<APP_ID>/uploads`. Es el mayor riesgo de la creación → prueba real antes de construirla.
5. **Enlaces firmados que caducan:** se generan **en el momento real del envío** (no al poner el mensaje en cola) con 15 minutos de vida, y de nuevo en cada reintento. Con Meta oficial se prefiere subir el archivo y mandar su `id` (no depende de un enlace).
6. **Reenviar** una plantilla (Fase 2 del menú) la convierte a texto: no cambia.

### 3.5 Propuesta de datos (necesita tu OK; una migración)
Tabla `message_template_media` (negocio, RLS forzada, sin DELETE): `id`, `template_id` (FK compuesta con la empresa; única), `format` (`image|video|document`), `asset_id` (archivo de la **Biblioteca**), `created_by`, fechas. El archivo por defecto reutiliza la Biblioteca (antivirus, cupo, URL firmada). Si el archivo se archiva, la plantilla queda «sin archivo por defecto» y quien envía debe elegir uno. Una plantilla creada directamente en Meta no tiene archivo por defecto: quien envía lo elige. **No** se guardan nombres de archivo ni URL en registros ni auditoría.

`sendable` sigue derivándose al sincronizar; las plantillas ya sincronizadas se reevalúan en la siguiente sincronización (cada 30 minutos o con «Sincronizar»).

### 3.6 Diseño de envío
- `POST /v1/conversations/:id/template` gana `header_media`: `{ attachment_id }` (subido desde el equipo) **o** `{ asset_id }` (Biblioteca); sin él se usa el archivo por defecto; sin ninguno, `400 TEMPLATE_MEDIA_REQUIRED`. Se valida que el **formato coincida** con el del encabezado (imagen/video/PDF).
- El archivo se **copia a un adjunto propio** del mensaje (mismo proceso, mismo antivirus) y el mensaje se ve como una plantilla con su miniatura.
- `WhatsAppProvider` gana `uploadMedia(...) → id` (extraído de `sendMedia`) y `sendTemplate` acepta el parámetro de encabezado multimedia (fake, adaptador de Meta contra un servidor simulado y contract test común).
- Permisos como hoy (`inbox.reply`); consentimiento, ventana de 24 h, categoría y estados sin cambios. Aviso de costo para `marketing` (el de campañas se reutiliza).
- Errores de Meta traducidos al español; el motivo de rechazo de una plantilla se sigue mostrando.

### 3.7 Diseño de creación (después del envío)
- `POST /v1/channels/:id/templates` gana `header_media: { format, attachment_id | asset_id }` (solo `image|video|document`; sin audio, sin GIF). El servidor valida tipo por contenido, tamaño y formato **antes** de llamar a Meta, sube la muestra por la subida reanudable y crea la plantilla con `example.header_handle` en la misma operación.
- Interfaz: tipo de encabezado (Ninguno, Texto, Imagen, Video, Documento), zona de arrastrar y soltar, vista previa tipo burbuja de WhatsApp, estado de carga y el texto «El audio no se puede incluir en una plantilla de WhatsApp. Puedes enviarlo como mensaje normal cuando la ventana de 24 h esté abierta».

### 3.8 Fases (con un reorden propuesto)
Propongo **enviar antes que crear**: da valor ya (las plantillas con medios creadas en Meta empiezan a funcionar) y deja para el final la parte más riesgosa (token y App ID).

| # | Fase | Contenido | Depende de |
|---|---|---|---|
| A | Este informe | — | tu OK |
| 1 | Envío por WhatsApp oficial (servidor) | tabla del archivo por defecto, `uploadMedia`, parámetro de encabezado, guardas en campañas/automatizaciones/formularios/«Iniciar conversación», ADR-86 | OK de la migración |
| 2 | Selector en la interfaz | elegir archivo (equipo y Biblioteca), vista previa y errores | Fase 1 |
| 3 | Envío por Zernio | solo si la prueba real confirma el soporte; si no, se bloquea con mensaje claro | prueba con Zernio |
| 4 | Crear con medios (servidor e interfaz del creador) | subida reanudable, `header_handle` | prueba del token y App ID |
| 5 | Campañas, automatizaciones y seguimientos con medios | solo si lo apruebas | Fases 1–4 |

### 3.9 Decisiones para ti
1. **Solo PDF** como documento en la v1 y **sin GIF** (§3.2).
2. Archivo por defecto = **archivo de la Biblioteca** (tabla nueva) (§3.5).
3. **Reorden** de fases (§3.8).
4. **Pruebas reales previas:** una cuenta de Zernio (§3.3) y un token de Meta con permiso para la subida reanudable (§3.4).
5. La Fase 5 (campañas, automatizaciones y seguimientos) **no se incluye** salvo que la apruebes.

### 3.10 Pruebas previstas
Unitarias del modelo (tipo, formato, tamaño, variables, cuerpo de envío); contrato de `WhatsAppProvider` (fake y Meta simulado) y de Zernio si se confirma; API con PostgreSQL real (A↔B, permisos, sincronizar con medios, enviar dentro y fuera de las 24 h, archivo infectado o demasiado grande, plantilla rechazada, guardas de campañas/automatizaciones/formularios); componentes y E2E en Edge (crear con imagen, ver el estado, enviarla desde una conversación).

---

## Resumen de migraciones que se pedirán (una por parte, cada una con su OK)

| Parte | Migración | Contenido |
|---|---|---|
| 2 | `0179` | índice `contacts_org_updated_idx` |
| 1 | `0180` | `contacts.name_source`, `agents.update_name_enabled`, CHECK de `ai_tool_calls` |
| 3 | `0181` | `message_template_media` |

(El `when` del diario de cada una se fija a mano y mayor que el de la anterior.)

## Qué queda sin validar al terminar (por parte)
Meta real, Zernio real, Evolution real (no aplica a estas partes), navegador real, aparatos reales y lector de pantalla. El aumento del límite de tamaño de archivos queda **fuera** de este trabajo.
