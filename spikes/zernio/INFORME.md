# Informe del spike de Zernio (ADR-82, rebanada 82.0)

Fecha: 2026-12-03 · Cuenta de Zernio del responsable · Webhook de prueba sin secreto, limitado a una página de Facebook, apuntando a una ruta inexistente de staging (404; no se guardó nada). Los avisos se leyeron del registro de entregas de Zernio. El webhook **se borró** al terminar.
**Estado: parcial.** Solo Facebook Messenger, solo texto, imagen, audio y respuestas desde Meta Business Suite. Faltan Instagram y WhatsApp.

## Hallazgos que cambian el diseño de 82.2 y 82.3
1. **Las respuestas escritas fuera de la plataforma llegan** como `message.sent` (`direction: outgoing`), unos 10–13 s después de escritas. En Messenger **no traen un campo que diga de dónde salieron**: la única forma de distinguirlas de un envío nuestro es que el id del mensaje no sea de los nuestros. Hay que tratar la carrera «llega el aviso antes de que anotemos el id», como con Evolution (v9).
2. **La persona se identifica por `conversation.participantId`** (en Messenger, el identificador de la persona dentro de la página). Es igual a `platformConversationId` y, en los entrantes, a `message.sender.id`. En los salientes, `message.sender.id` es el id de la **cuenta en Zernio** (la lista de mensajes de la API devuelve, en cambio, el id de la página): nunca usar el remitente para saber quién es el cliente; usar `direction` y `participantId`.
3. **No hay teléfono ni nombre de usuario** en Messenger: solo identificador, nombre, foto y `contactId` de Zernio.
4. **Enrutar por `account.accountId`.** `profiles[]` trae el id del perfil; `externalId` **no aparece** en un perfil que no lo tiene (la documentación dice `null`). `account.profileId` no viene en `conversation.started`.
5. **`message.text` no existe** en un mensaje solo con archivo. `attachments` viene siempre (vacío o no) y cada archivo trae únicamente `type` (`image`, `audio`) y `url`: sin tipo MIME, tamaño ni nombre. Hay que reconocer el tipo por el contenido.
6. **Los archivos son enlaces temporales y firmados de Meta**: imagen en `*.fbcdn.net`, audio (`.ogg`) en `cdn.fbsbx.com`; las fotos de perfil, en `platform-lookaside.fbsbx.com`. Descargar pronto y solo de dominios permitidos. La lista de mensajes de la API añade un `refreshUrl` de Zernio para renovarlos; el aviso no lo trae.
7. **El orden no está garantizado:** `conversation.started` y el primer `message.received` salen casi a la vez. No depender de `conversation.started`.
8. Cada aviso trae `id` (UUID, para no procesarlo dos veces), `event`, `timestamp`, `message` (`id` de Zernio y `platformMessageId` de Meta; `sentAt`), `conversation`, `account` y `profiles`.
9. **No llegó ningún `message.delivered` ni `message.read`** para las respuestas escritas en Business Suite. Los salientes llegan con `isRead: true`.

## Avisos y latencia observada
| Prueba | Resultado |
|---|---|
| Texto entrante | `conversation.started` + `message.received`, unos 2–3 s después de enviado |
| Imagen y nota de voz entrantes | `message.received` con `attachments`, sin `text` |
| Respuesta desde Meta Business Suite (2) | `message.sent`, unos 10–13 s después |
| Aviso de ejemplo de Zernio (`message.received` de Instagram) | Trae `metadata.referral` (anuncio, titular, `source: ADS`) y `metadata.ad` (anuncio, conjunto, campaña, cuenta). Es una muestra documentada, **no un caso real** |

## Sin validar
Instagram y WhatsApp reales; la firma `X-Zernio-Signature` (el webhook de prueba no tenía secreto y nuestro servidor no recibió nada utilizable); estados de entrega y lectura de mensajes enviados por la API; ediciones, borrados y reacciones; `account.connected` y `account.disconnected`; anuncio real; reintentos y repetidos; envío (cuerpo de la respuesta y qué id devuelve).
