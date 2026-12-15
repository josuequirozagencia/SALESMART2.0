# Plantillas con encabezado de archivo por Zernio — Fase A (solo informe)

**Fecha:** 2026-12-15. **Alcance:** por qué hoy una plantilla de WhatsApp con imagen/video/documento en el encabezado no se puede enviar desde una conexión de WhatsApp vía Zernio (ADR-82, 82.4a), y si se puede construir. Sin código.

## Veredicto

**No es que Zernio no lo soporte. Es que Sales Smart integra la API v1 de Zernio, y la v1 no tiene ningún campo para el encabezado con archivo. Zernio sí lo soporta, pero solo en su API v2.**

- La v1 (que es la que usa `modules/social/zernio.provider.ts`: `POST /v1/inbox/conversations` para abrir conversación y `POST /v1/inbox/conversations/{id}/messages` para responder) manda una plantilla con campos sueltos: `templateName`, `templateLanguage` y `templateParams` — un arreglo plano **de solo texto**. No existe ahí ningún campo para un archivo de encabezado.
- La v2 de Zernio (`POST /v2/messages`, documentada en «Map WhatsApp template fields») manda la plantilla como un objeto `template: { name, language, components }` con la misma forma que la Cloud API de Meta, y documenta explícitamente el encabezado con archivo:
  `headerMedia: { type: "image", link }` → `{ "type": "header", "parameters": [{ "type": "image", "image": { "link": "https://..." } }] }` (video y documento igual; `id` en vez de `link` para un id de medio de Meta, y `filename` para el documento).
- Esto cubre los dos casos que nos interesan: el objeto `template` de v2 se manda **tanto al abrir una conversación nueva como al responder dentro de una**.
- v1 y v2 **usan la misma clave de API y los mismos `accountId`** (la guía de migración de Zernio lo dice explícitamente), así que se pueden mezclar: seguir en v1 para todo lo demás y llamar a v2 solo para este caso, sin migrar el resto de la integración.
- v1 sigue soportada hasta el 7 de marzo de 2027 (no hay prisa por migrar todo lo demás).

## Dónde está la limitación en nuestro código

- `apps/api/src/modules/social/social.ports.ts` — `SocialSendInput.template` no tiene ningún campo de archivo de encabezado (comentario propio: «va sola, sin texto ni archivo»). `SocialStartInput.template` tampoco.
- `apps/api/src/modules/social/zernio.provider.ts` — `sendMessage` y `startConversation` arman el cuerpo contra `/v1/inbox/conversations[...]` con `templateParams`/`templateName`; no hay manera de meter un archivo ahí aunque quisiéramos.
- `apps/api/src/modules/inbox/outbound.service.ts:173` — el bloqueo está puesto a mano: `if (channel.provider !== 'meta_cloud') throw new ConflictError('TEMPLATE_MEDIA_UNSUPPORTED', ...)`. Es decir, hoy cualquier plantilla con archivo en el encabezado se rechaza por cualquier conexión que no sea la oficial directa — no se intentó nada contra Zernio porque el tipo de dato ni lo permitía.
- `apps/api/src/modules/channels/meta-cloud.provider.ts:287-296` — el adaptador directo de Meta SUBE el archivo primero (`POST /{número}/media`, multipart) y referencia el `media.id` resultante en el encabezado. Zernio v2 no necesitaría ese paso: acepta un `link` (URL), igual que ya hacemos para los archivos sueltos por Zernio v1 (`attachmentUrl`).

## Qué haría falta para construirlo

Es una extensión acotada, no una migración de toda la integración:

1. **`SocialMessagingProvider` (puerto):** añadir un campo opcional de archivo de encabezado a `SocialSendInput.template` y `SocialStartInput.template` (formato, y una URL firmada corta — reusando `ConversationAttachmentsService`/la Biblioteca, igual que ya se hace para `attachmentUrl`).
2. **`ZernioProvider`:** para ESE caso (plantilla con archivo en el encabezado), llamar a `POST https://api.zernio.com/v2/messages` en vez de a la ruta v1 de `/inbox/conversations[...]`, armando `template.components` con el componente `header` tal como lo documenta Zernio. Todo lo demás (texto, archivos sueltos, reacciones, etc.) se queda en v1 sin tocar.
3. **`outbound.service.ts`:** cambiar la condición de `channel.provider !== 'meta_cloud'` para permitir también `provider === 'zernio_whatsapp'` (o como se llame la conexión) cuando el archivo de encabezado se puede resolver a una URL firmada.
4. **Contract test** del puerto, ampliado con el caso de encabezado con archivo contra un servidor simulado de v2.
5. **No haría falta** ninguna credencial nueva (misma clave de la plataforma) ni migración.

## Alternativa si no se construye ahora

Mientras tanto, la única vía para esas plantillas sigue siendo la conexión **directa** de WhatsApp oficial (ADR-80), sin Zernio. Es la recomendación correcta solo si no conviene invertir en esto todavía; no es necesaria por una limitación real de Zernio, porque sí se puede construir.

## Decisión pendiente del responsable

¿Construyo la extensión descrita (puntos 1-4) para que las plantillas con encabezado de archivo salgan también por WhatsApp vía Zernio, llamando a la v2 solo para ese caso? Sin tu OK no se escribe código.
