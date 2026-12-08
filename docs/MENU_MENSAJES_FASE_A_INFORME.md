# Menú de mensajes y ventana para editar antes de enviar — Fase A (informe, sin código)

Fecha: 2026-12-07. Base revisada: `main` en `cd46800`.

## 1. ¿Es posible?

Sí. El menú, el estilo glass, Responder, Copiar, Info, Reaccionar, Reenviar y la ventana para editar se pueden construir. **Editar y Eliminar un mensaje ya enviado solo existe en WhatsApp por QR.** En los demás canales lo único posible es la ventana previa (editar o deshacer antes de que salga).

Para **Jakilu**, que usa WhatsApp vía Zernio: no tendrá Reaccionar (hoy), ni editar ni eliminar después de enviado. Sí tendrá la ventana previa.

## 2. Orden de envío (decidido el 2026-12-08)

**Sale lo que está listo.** Ningún mensaje espera a otro por haberse escrito antes, para que un archivo o un mensaje que no se envía no trabe el chat. Queda anotado como enmienda al ADR-50 y se corrige en un cambio aparte (QR y la tarea de reintentos). La ventana para editar respeta esta regla: lo que espera su cuenta atrás no retiene a nada más.

## 3. Qué admite cada canal

| Acción | Oficial (Meta) | WhatsApp vía Zernio | Messenger / Instagram | WhatsApp QR | GoHighLevel |
|---|---|---|---|---|---|
| Info | Sí | Sí | Sí | Sí | Sí, sin «entregado» ni «leído» |
| Responder citando | Sí | Sí | No | Sí | No |
| Copiar | Sí | Sí | Sí | Sí | Sí |
| Reaccionar (a mensajes del cliente) | Sí, 24 h | No hoy | No hoy | No hoy | No |
| Reenviar hacia ese canal | Texto y archivos, 24 h | Texto y archivos, 24 h | Texto y archivos, 24 h (una persona hasta 7 días) | Texto y archivos | Solo texto |
| Editar ya enviado | No | No | No | **Sí, 15 min** | No |
| Eliminar para el cliente | No | No | No | **Sí, 2 días** | No |
| Editar o deshacer antes de salir | Sí | Sí | Sí | Sí | No (según el pedido) |

Fuentes:
- **Meta:** la documentación describe la edición y el borrado como avisos que *llegan* (del cliente, o de la app de WhatsApp Business en Coexistence). No encontré ninguna operación para que la plataforma edite o borre.
- **Zernio:** su documentación marca «Edit: No» para WhatsApp, Instagram y Facebook, y limita el borrado a Telegram, X, Bluesky y Reddit. Sí ofrece **enviar reacciones** en WhatsApp, Instagram y Messenger: se podría añadir después; no está en este pedido.
- **Evolution 2.3.7 (código fuente):** existen `POST /chat/updateMessage/{instancia}` y `DELETE /chat/deleteMessageForEveryone/{instancia}`.
- **Plazos de WhatsApp** (centro de ayuda): [editar hasta 15 minutos y eliminar para todos hasta 2 días](https://faq.whatsapp.com/1370476507114859/?cms_platform=web).

## 4. Acción por acción

**Info.** Ya se guardan las horas de entregado y leído (`delivered_at`, `read_at`) y la de salida real (`dispatched_at`). Se mostrarán cuando existan; el cliente puede tener las confirmaciones de lectura apagadas. Falta exponer en la API `dispatched_at` y la hora de recepción. Sin migración.

**Responder.** Ya existe (`reply_to_message_id`). El menú usa la misma regla (`canQuote`).

**Copiar.** Texto, pie o transcripción, con respaldo si `navigator.clipboard` no está. Sin texto, la opción no aparece.

**Reaccionar.** Ya existe: solo oficial, mensajes del cliente, 24 h. Sin cambios en la API.

**Reenviar.** Necesita una ruta nueva: `POST /v1/conversations/:id/messages/:messageId/forward` con `{ to_conversation_id }` (`inbox.reply`; origen no visible = 404; en el destino, las mismas reglas que responder).
- Los archivos se copian a un adjunto propio del destino, como la Biblioteca.
- Una plantilla se reenvía como texto normal. Ubicaciones, tarjetas de contacto, stickers y notas internas no se reenvían.
- La marca «Reenviado» se verá **solo en Sales Smart**: el cliente recibe un mensaje normal.
- Con la ventana de 24 h cerrada en el destino no se puede reenviar (una plantilla no admite contenido libre).
- Hoy responder a mano no bloquea a un contacto «No contactar»; para reenviar propongo bloquearlo.
- El buscador de destino reutiliza la búsqueda de la Bandeja. Sin migración.

**Editar y Eliminar en QR** (Fase 4):
- El control de 15 minutos de Evolution **no funciona** (compara segundos con milisegundos): el plazo lo debe imponer Sales Smart.
- Solo texto y pies de foto o video.
- Evolution exige que el identificador del chat coincida; con contactos `@lid` puede fallar. Hay que guardar el que devuelve cada envío.
- WhatsApp no confirma si el borrado llegó al teléfono del cliente; el texto de confirmación debe decirlo.
- El borrado lo conozco por un resumen del código, no por lectura literal: **la Fase 4 empieza probando ambas operaciones con un número tuyo.**
- La fila no se borra: queda marcada y auditada.

**Notas internas.** Hoy **no existe** editar ni borrar notas del chat (las reglas de autor son de las notas del contacto, que son otra cosa). Propongo ofrecer solo Copiar.

## 5. Ventana para editar antes de enviar

### Dónde guardar lo que espera

| | A. Columna `send_after` en `messages` + estado «cancelado» | B. Tabla aparte `held_messages` (recomendada) |
|---|---|---|
| Qué hay que tocar | Todo lo que lee mensajes debe ignorar lo no enviado: hilo, vista previa de la lista, contexto y pausa del agente de IA, seguimientos, analítica, exportaciones, citas | Nada de eso: el mensaje nace cuando sale |
| Cronómetro de respuesta | Hay que moverlo del encolado a la salida | Se detiene solo al salir |
| Pintar la espera | Igual que un mensaje | Burbuja aparte (ya se hace con los programados) |

B da la misma experiencia con mucho menos riesgo de que algo quede mal.

### Modelo y API (una migración, `0177`)
- `held_messages` (RLS forzada, sin DELETE): conversación, autor, texto, cita, `send_after`, estado (en espera, en edición, enviado, deshecho, no salió), motivo y el mensaje que generó.
- `organization_members.send_delay_seconds` (0, 10, 30 o 60; por omisión 0). Va en el servidor para que valga en el teléfono y en el computador. La pantalla: **Mi perfil**, con el aviso «Tus mensajes tardarán ese tiempo en salir».
- `POST /v1/conversations/:id/messages` (la de siempre) devuelve el mensaje en espera si la persona tiene ventana.
- `POST …/held/:heldId/edit`, `PATCH …/held/:heldId` y `DELETE …/held/:heldId` (deshacer: devuelve el texto al redactor).
- Salida: temporizador en el propio servidor más una tarea de respaldo cada 5 s para lo que quede tras un reinicio.

### Reglas propuestas
- Al salir se vuelven a comprobar permisos y ventana. Si no se puede, no sale y se ve como «No salió» con el motivo.
- **Orden:** los demás envíos (archivo, plantilla…) no esperan a lo que está en su cuenta atrás ni la cortan.
- **Finalizar o transferir** suelta primero lo pendiente.
- Cerrar sesión o el navegador: sale igual al vencer.
- Mientras algo espera, el agente de IA no contesta y la conversación no se reasigna por falta de respuesta.
- Si el cliente escribe mientras tanto, el mensaje sale igual.
- **Al editar**, la cuenta se pausa; guardar la reinicia. Si se abandona la edición 5 minutos, **no sale solo**: queda «Sin enviar» para decidir.
- Editar o deshacer algo que ya salió responde «Ya salió» (bloqueo de fila).

Solo aplica a texto escrito por una persona. No aplica a archivos, plantillas, notas, programados, automáticos, IA, campañas ni seguimientos.

Requiere un ADR nuevo (ADR-83).

## 6. Gestos y diseño

- **Arrastrar para responder y mantener pulsado** conviven: moverse más de 10 px cancela la pulsación.
- **Imagen, documento, audio y video:** tras una pulsación larga se ignora el toque; no se activa sobre los controles del reproductor.
- **Selección de texto en móvil:** choca de verdad con la pulsación larga (es el mismo gesto). Propongo que abra el menú, como WhatsApp, y que el texto se pueda seleccionar en «Info». En escritorio no cambia; el clic derecho respeta el menú del navegador si hay texto seleccionado.
- **Botón atrás en móvil:** los paneles actuales no lo manejan; hay que añadirlo sin romper el «Atrás» del chat.
- **Botones actuales ☺ y ↩** junto a la burbuja: **se quedan** (decidido el 2026-12-08). El menú y su flechita ⌄ se suman; hay que cuidar que no se encimen.
- `ui/Menu.tsx` no alcanza (no usa portal, no detecta bordes): componente nuevo que reutiliza su teclado, el selector de emojis y `Modal`/`Drawer` para «Info».
- Cuatro temas (índigo, verde, rojo, WhatsApp) en claro y oscuro. Con el fondo con dibujo, la opacidad 0,72 podría no llegar a AA: se mide y, si falta, se sube.

## 7. Fases

| Fase | Contenido | Migración |
|---|---|---|
| 1 | Menú, apertura, estilo glass, Responder, Copiar, Info, Reaccionar | No |
| 2 | Reenviar | No |
| Aparte | Que nada trabe el envío (§2) | No |
| 3 | Ventana para editar antes de enviar | Sí (`0177`) |
| 4 | Editar y eliminar reales en QR, previa prueba con un número tuyo | No prevista |

## 8. Decisiones

El responsable pidió arrancar la Fase 1 «con tus recomendaciones» (2026-12-08): quedan adoptadas las de la tabla. El orden de envío ya se corrigió (PR #189).

| # | Pregunta | Recomendación |
|---|---|---|
| 1 | Orden de envío | **Decidido:** sale lo que está listo |
| 2 | ¿Tabla aparte (B) o columna en `messages` (A)? | B |
| 3 | Si se abandona una edición, ¿sale o queda sin enviar? | Queda sin enviar |
| 4 | Al finalizar o transferir con algo en espera | Sale en ese momento |
| 5 | Notas internas: ¿solo Copiar, o construyo editar y borrar? | Solo Copiar |
| 6 | ¿Quieres «Ocultar en Sales Smart» (no toca el teléfono del cliente)? | No por ahora: permitiría esconder lo que el cliente sí recibió |
| 7 | Reenviar a un contacto «No contactar» | Bloquearlo |
| 8 | Botones ☺ y ↩ actuales | **Decidido:** se quedan |
| 9 | En móvil, pulsación larga abre el menú y el texto se selecciona en «Info» | Sí |

## 9. Hallazgos fuera de este pedido

- Si un cliente **edita o borra** un mensaje en WhatsApp oficial o vía Zernio, hoy no se refleja en Sales Smart (ambos envían avisos para ello). En QR las ediciones sí.

## 10. Sin verificar

Ninguna operación de editar o eliminar contra Evolution real; el comportamiento con contactos `@lid`; la lectura literal del borrado en Evolution; y, como siempre, aparatos reales y lector de pantalla.
