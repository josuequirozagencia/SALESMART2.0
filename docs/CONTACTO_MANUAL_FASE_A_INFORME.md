# Contactos creados a mano: iniciar conversación y registrar venta — Fase A

Informe sin código (2026-12-08). **Es viable, sin migraciones y sin permisos nuevos.** Requiere enmendar dos ADR.

**Aprobado el 2026-12-08** con las recomendaciones de la sección 5, más una: por **WhatsApp vía Zernio** el primer mensaje se envía con plantilla (entra en la fase 2; la sección 3 decía que quedaba fuera). La enmienda es **ADR-85**.

**Construidas las dos fases el 2026-12-08.** Las precisiones de cada una y lo que queda sin validar están en ADR-85.

## 1. Choque con ADR (hay que aprobar la enmienda)
- ADR-08, punto 3: «**Registrar venta** parte de la conversación».
- ADR-51, M6.2: «Desde una conversación… La vendedora es la dueña de la conversación».

La enmienda permite vender también desde el contacto y define quién queda como vendedor. `docs/FLUJOS.md` (F14) se actualiza con ella.

## 2. Qué existe hoy
### Venta
- La base ya admite ventas sin conversación: `sales.conversation_id` es opcional. `queue_id`, `product_id` y `seller_id` son obligatorios.
- Solo lo exigen la validación (`createSaleSchema`), `GET /v1/sales/options?conversation_id=` y `SalesService.createIn` (que saca de la conversación el contacto, el departamento y el vendedor).
- Etiqueta «Venta», Purchase y oportunidad ganada ya trabajan por contacto. La oportunidad se marca ganada **si hay una abierta**; no se crea ninguna.
- Meta: sin clic de anuncio (`ctwa_clid`) o sin teléfono, el Purchase queda `skipped` con su motivo. Ya hace lo que pides.
- Trampa a corregir: la comprobación de `Idempotency-Key` compara `conversation_id`; sin conversación, repetir la misma petición daría `IDEMPOTENCY_MISMATCH`.
- El panel del contacto en el Inbox ya lista las ventas por contacto: la venta manual se verá en la conversación que se abra después.

### Conversación
- `OutreachService` **no sirve tal cual**: marca el mensaje como automático o de campaña (no detiene el SLA) y asigna «por reparto» (cuenta para el tope diario).
- Lo correcto: `ConversationsService.openFor` (abre o reutiliza, con el mismo candado que los mensajes entrantes) y el camino humano de `OutboundService` (permisos, ventana, plantilla, despachador, SLA). Sin duplicar lógica.
- Al responder el cliente: no se reparte (ya tiene dueño), no hay saludo, no se pone «Lead» ni se crea toque. El agente de IA no la toma.

### Reportes
- Ninguno llega a las ventas a través de la conversación: la venta manual saldrá en Ventas, tablero y Analítica.
- Ningún reporte de ventas agrupa por canal hoy. El contacto creado a mano ya queda `channel = manual`.
- «Anuncio ganador» y rendimiento de anuncios no ven un contacto sin clic.
- **Riesgo de mezcla:** si ese cliente toca un anuncio *después*, los dos reportes cuentan todas sus ventas, también las anteriores. Corrección propuesta: contar solo las ventas (y citas) posteriores al primer toque.
- El indicador «Leads» del tablero cuenta contactos nuevos, incluidos los manuales (comportamiento actual).

## 3. Propuesta mínima
### Fase 1 — venta sin conversación
- `POST /v1/sales`: `conversation_id` **o** `contact_id` + `queue_id` (exactamente una de las dos formas).
- `GET /v1/sales/options?contact_id=`: departamentos con catálogo activo, sus productos y la moneda.
- Alcance: el contacto debe ser visible (el asesor, solo los suyos; 404 uniforme). Permiso `sales.create` (ya lo tienen administrador y asesor; `sales.manage` es solo la moneda y `sales.write` no existe).
- Columna «Origen» en el reporte de Ventas y su CSV.
- Web: «Registrar venta» en la ficha y en la fila, reutilizando el formulario actual.

### Fase 2 — iniciar conversación
- `GET /v1/contacts/:id/conversation/start-options` y `POST /v1/contacts/:id/conversation/start` (`inbox.reply`, `Idempotency-Key`).
- QR: texto libre. WhatsApp oficial: texto si la ventana está abierta; si no, plantilla aprobada.
- `assignment_source = manual`; si el contacto no tiene responsable, pasa a serlo quien inicia.
- Conversación abierta que atiende otra persona (o sin asignar) y que no puedes ver: se explica, no se duplica.
- WhatsApp vía Zernio, Messenger, Instagram y GoHighLevel: fuera de esta fase, con su motivo.

## 4. Qué podría romper y cómo se evita
| Riesgo | Medida |
|---|---|
| La venta desde el chat | El camino actual no cambia; pruebas actuales intactas |
| Columna fija de acciones en móvil (hoy 6 iconos de 44 px en 360 px) | En móvil, agrupar en «⋯»; las tarjetas del tablero no ganan iconos |
| Ventas duplicadas por reintento | Idempotencia también por contacto |
| Bloqueo del chip QR al escribir en frío | Cuenta para el límite diario de calentamiento y se avisa |
| Respuesta por QR identificada solo con `@lid` | Podría crear un contacto y un chat aparte (ADR-73). Sin validar |
| Plantillas oficiales | Meta las cobra; sin plantilla aprobada no se puede iniciar |

## 5. Decisiones (con recomendación)
1. **Vendedor sin conversación:** el responsable del contacto; si no tiene, quien registra.
2. **Si ya hay conversación abierta visible:** «Registrar venta» usa esa conversación (igual que hoy).
3. **Departamentos para vender:** cualquiera con catálogo activo.
4. **Conexiones para que un asesor inicie:** las de sus departamentos (hoy no existe permiso por conexión).
5. **Consentimiento sin definir:** permitir (es uno a uno) con aviso; «No contactar», nunca.
6. **Reportes de anuncios:** contar solo lo posterior al primer toque.
7. **Administrador que inicia un chat de un cliente de un asesor:** queda asignado al administrador, como pides; ojo, una venta hecha desde ese chat sería suya.

## 6. Sin validar (aplicará al construir)
Meta real, Evolution real (envío en frío y `@lid`), aparatos reales y lector de pantalla.
