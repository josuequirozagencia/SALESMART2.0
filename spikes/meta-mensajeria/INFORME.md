# Spike V31 · 1.5 — Evento Lead hacia Meta desde Messenger e Instagram (2026-12-07)

Previo a ADR-82 · 82.4b. **Solo lectura:** documentación de Meta, la base de staging y la cuenta de Meta. No se envió ningún evento ni se creó ningún dataset.

Fuente: [Conversions API for Business Messaging](https://developers.facebook.com/documentation/ads-commerce/conversions-api/business-messaging).

## Qué pide Meta

| | Messenger | Instagram |
|---|---|---|
| Dataset | `POST /{PAGE_ID}/dataset` (devuelve el que ya exista; **uno por página**) | `POST /{IG_USER_ID}/dataset` |
| `messaging_channel` | `messenger` | `instagram` |
| `user_data` | `page_id` + `page_scoped_user_id` (PSID) | `instagram_business_account_id` + `ig_sid` (IGSID) |
| Permiso del token | `page_events` | `instagram_manage_events` |
| Optimizar campañas por conversión | Sí (compras) | No (solo por conversaciones) |

- `action_source` = `business_messaging`. Envío a `/{DATASET_ID}/events`.
- Eventos admitidos: `LeadSubmitted`, `Purchase`, `QualifiedLead` y otros. **No existe `Schedule`** (confirma que las citas se sigan omitiendo).
- **No hace falta un identificador de clic** (`ctwa_clid`): el PSID o IGSID identifica a la persona y Meta decide si hubo anuncio.
- Meta **no deduplica** estos eventos: lo cubre nuestra llave única por evento.

## Qué tenemos ya

| Dato | Estado |
|---|---|
| PSID | Guardado como identidad `fb_sender` (17 dígitos) en las 3 conversaciones de Messenger de staging |
| Id de la página | Dentro de `social_accounts.platform_user_id`, con forma `<id>:page:<PAGE_ID>`. **Confirmado** contra Meta para «Jakilu Academy» |
| IGSID e id de la cuenta de Instagram | **Sin confirmar:** no hay ninguna cuenta de Instagram conectada |
| Anuncio de origen en Messenger | 0 de 3 conversaciones lo traen |

## Qué falta construir (82.4b)

1. Guardar el dataset **de cada página** (hoy `meta_settings` solo tiene el de WhatsApp): una migración.
2. Que al poner la etiqueta Lead el evento salga con el canal de la conversación (hoy está fijo en `whatsapp` y exige `ctwa_clid`).
3. Que el envío no añada la cuenta de WhatsApp Business a estos eventos.
4. Un botón en Configuración › API de Conversiones para crear o recuperar el dataset de la página.

## Sin validar (lo primero antes de construir)

- Que Meta acepte **con el token de la empresa** un PSID que recibió la app de Zernio. El PSID es propio de la página, así que debería; solo una prueba real lo confirma.
- Que un token de usuario del sistema de la propia empresa baste con acceso estándar (con WhatsApp bastó).
- La guía usa Graph v27.0; nuestro adaptador usa v21.0.

### Prueba manual propuesta (Explorador de la API Graph)

1. Escribir a la página desde un Facebook propio, para tener un PSID de prueba.
2. Con un token que tenga `page_events`: `POST 772610556473767/dataset`.
3. En Events Manager, copiar el `test_event_code` de ese dataset.
4. `POST {DATASET_ID}/events` con:

```json
{
  "data": [{
    "event_name": "LeadSubmitted",
    "event_time": 0,
    "action_source": "business_messaging",
    "messaging_channel": "messenger",
    "user_data": { "page_id": "772610556473767", "page_scoped_user_id": "PSID" }
  }],
  "test_event_code": "TESTxxxxx"
}
```

(`event_time` es la hora actual en segundos Unix.) Correcto = `events_received: 1` y el evento visible en «Probar eventos».

## Decisiones para 82.4b

1. **A quién se le manda el Lead.** Recomendado: a todo contacto de Messenger con la etiqueta Lead (Meta atribuye por PSID y el anuncio no siempre llega por Zernio). Alternativa: solo si consta un anuncio.
2. **Instagram.** Recomendado: construir Messenger ahora y dejar Instagram para cuando haya una cuenta conectada con la que probar.

## Hallazgo aparte (WhatsApp)

La misma guía permite hoy mandar eventos de WhatsApp **sin** `ctwa_clid`, con `page_id` y el teléfono con huella (atribuye hasta 7 días y solo en algunos países). Podría servir para contactos sin clic guardado. No entra en 1.5.
