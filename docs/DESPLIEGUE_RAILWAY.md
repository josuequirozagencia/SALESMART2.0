# Despliegue en Railway (staging / piloto)

> Estado: **prueba de base de datos de ADR-30 ejecutada (2026-10-12)** y **despliegue de prueba en la URL pública de Railway** (correo y captcha en `none`, sin dominio propio; aún no abierto a usuarios). Resultado en la sección «Resultado de la prueba de ADR-30». Los valores marcados **«VALIDAR»** que siguen abiertos deben comprobarse en el primer despliegue.

## Resultado de la prueba de ADR-30 (2026-10-12, proyecto `virtuous-wonder`)
- **Imagen**: `ghcr.io/railwayapp-templates/postgres-ssl:18` → **PostgreSQL 18.6** (la CI usa PostgreSQL 16; la guía de producción debe decidir si se fija una versión o se sube la CI).
- **Superusuario real**: el rol `postgres` del servicio es `SUPERUSER`, con `CREATEROLE` y `CREATEDB` → el bootstrap funciona sin cambios.
- **pgvector**: disponible (`vector` 0.8.7); `CREATE EXTENSION vector` funciona (probado dentro de una transacción revertida; todavía no se instala porque ninguna migración lo usa).
- **Bootstrap**: `scripts/db-bootstrap.sh` con `DB_NAME=sales_smart` terminó bien. Los cuatro roles (`app_owner`, `app_rw`, `app_platform`, `app_identity`) quedan sin superusuario ni `BYPASSRLS`.
- **Migraciones**: `pnpm db:migrate` aplicó 17 migraciones; **`pnpm db:audit` sin violaciones de ADR-24**.
- **Acceso público TCP**: se activó solo para esta prueba y se **eliminó** al terminar (el Postgres se redesplegó sin `DATABASE_PUBLIC_URL`). Para tareas desde tu equipo (p. ej. `bootstrap:super-admin`) hay que reactivarlo temporalmente o usar `railway connect Postgres --tunnel-only`.
- **Variables de la app**: las tres URLs de rol usan el host privado con la referencia de Railway `${{Postgres.RAILWAY_PRIVATE_DOMAIN}}` (puerto 5432, base `sales_smart`); se cargan a mano en el servicio app. No existen `DATABASE_URL_OWNER`, `DATABASE_URL_ADMIN` ni `TOOLS_*` en ese servicio.
- **`TRUST_PROXY_HOPS` = 2 (no 1)**. Primer despliegue de prueba (`MAIL_PROVIDER=none`, `CAPTCHA_PROVIDER=none`, URL pública de Railway): con `1`, 59 inicios de sesión fallidos desde una misma IP nunca activaron el bloqueo por IP (umbral 25), mientras que el bloqueo por cuenta sí funcionaba → la IP que veía la API no era estable. Con `2`, los mismos intentos, cada uno con un `X-Forwarded-For` falso distinto, bloquearon desde el intento 26 (HTTP 429 con `Retry-After`): la IP real es estable y lo que escriba el cliente no cuenta. **Falta**: comprobar desde una segunda red (p. ej. el móvil con datos) que otro cliente no queda bloqueado por los intentos del primero.
- **Salud y cabeceras** (despliegue de prueba): `/health` y `/health/ready` OK; CSP, HSTS (`max-age=15552000; includeSubDomains`) y `X-Frame-Options: DENY` presentes; `/login` carga.
- **Pendiente de VALIDAR**: región/latencia (EU West, Ámsterdam, para usuarios en Ecuador), política de copias del plan y el envío real de correo. Antes de abrir a usuarios reales hay que pasar de `none` a `resend` y `turnstile`, registrar el dominio propio y rehacer el despliegue.

## Arquitectura (ADR-36)
Un servicio **app** (la API, que también sirve la web compilada) + un servicio **PostgreSQL**. Un dominio público (p. ej. `app.growthconsulting.digital`) apuntando al servicio **app**. No hay CORS.

## 1. Antes del primer despliegue: prueba de una hora de la base de datos (ADR-30)
Con el PostgreSQL de Railway creado, desde tu equipo (usa la URL pública/TCP proxy con el superusuario):
1. `DB_ADMIN_URL=<superusuario> DB_NAME=sales_smart APP_OWNER_PASSWORD=… APP_RW_PASSWORD=… APP_PLATFORM_PASSWORD=… APP_IDENTITY_PASSWORD=… bash scripts/db-bootstrap.sh` (cuatro contraseñas distintas y aleatorias).
2. `DATABASE_URL_OWNER=<app_owner> pnpm db:migrate` y luego `DATABASE_URL_OWNER=<app_owner> pnpm db:audit` → debe terminar **sin violaciones**.
3. **VALIDAR**: que el rol de administración pueda crear roles y bases (`CREATE ROLE`, `CREATE DATABASE`); si Railway no entrega superusuario real, hay que ajustar el bootstrap.
4. **VALIDAR**: región/latencia y política de copias de seguridad del plan elegido.

> Las migraciones y el bootstrap **no** se ejecutan desde el servicio de la app: la API se niega a arrancar si ve `DATABASE_URL_OWNER` en su entorno. Se corren desde tu equipo (o un job aparte) contra la base de Railway.

## 2. Servicio «app» (desde el repo de GitHub)
- **Build**: `pnpm install --frozen-lockfile && pnpm build` (compila `packages/shared`, la API y la web).
- **Start**: `node apps/api/dist/main.js`
- **Healthcheck**: `/health` (liveness) — `/health/ready` comprueba la base de datos.
- **Node 22**: `NIXPACKS_NODE_VERSION=22` (el repo trae `.nvmrc`). pnpm 10 (`packageManager` en `package.json`).
- **Variables** (todas obligatorias salvo las marcadas):

| Variable | Valor |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL_APP` / `DATABASE_URL_PLATFORM` / `DATABASE_URL_IDENTITY` | URLs **internas** de Railway con cada rol (`app_rw`, `app_platform`, `app_identity`) |
| `AUTH_THROTTLE_KEY` | cadena aleatoria de 48+ caracteres (distinta de cualquier otra clave) |
| `WEB_DIST_DIR` | `apps/web/dist` |
| `FRONTEND_BASE_URL` | `https://app.growthconsulting.digital` (https, sin barra final; así se arman los enlaces de los correos) |
| `TRUST_PROXY_HOPS` | `2` — **validado en Railway el 2026-10-12** (con `1` el límite por IP nunca bloqueaba: hay dos proxies delante de la app; ver «Resultado de la prueba de ADR-30») |
| `MAIL_PROVIDER` | `resend` |
| `RESEND_API_KEY` | clave de **solo envío** creada en Resend (ADR-37) |
| `MAIL_FROM` | `Sales Smart <no-reply@mail.growthconsulting.digital>` (la dirección debe pertenecer al dominio verificado en Resend) |
| `CAPTCHA_PROVIDER` | `turnstile` |
| `TURNSTILE_SECRET_KEY` | clave **secreta** del sitio de Turnstile |
| `TURNSTILE_SITE_KEY` | la clave de **sitio** (pública), la misma de `VITE_TURNSTILE_SITE_KEY`. La usa la API para los formularios públicos; sin ella la API **no arranca** con `turnstile` |
| `VITE_CAPTCHA_PROVIDER` y `VITE_TURNSTILE_SITE_KEY` | `turnstile` y la clave de **sitio** (pública). Son variables de **compilación** (Vite las incrusta al construir la web): deben existir cuando corre `pnpm build`, y cambiarlas exige volver a construir |
| `PROVIDER_CREDENTIALS_KEY` | *(opcional por ahora, obligatoria antes de abrir a usuarios reales)* clave maestra que cifra las credenciales de los proveedores (ADR-42): **32 bytes en base64**, generada con `openssl rand -base64 32`, distinta de cualquier otra clave. Sin ella la API arranca (en producción avisa en el registro), pero «Proveedores» no puede guardar credenciales (responde 503) y tampoco Configuración › Conexiones (los tokens de los números de WhatsApp de cada empresa, M5.1/ADR-50; los cifra con esta misma clave). Para rotarla: la nueva pasa a esta variable con `PROVIDER_CREDENTIALS_KEY_VERSION` mayor y la anterior a `PROVIDER_CREDENTIALS_KEY_PREVIOUS` + `PROVIDER_CREDENTIALS_KEY_PREVIOUS_VERSION`. **Guárdala en un gestor de secretos aparte**: si se pierde, los secretos guardados no se pueden recuperar |
| `WHATSAPP_PROVIDER` | omitir (por defecto `meta`, el adaptador real). `fake` es solo para desarrollo y pruebas y la API **no arranca** en producción con él |
| `LOG_LEVEL` | `info` (opcional) |
| `JOBS_ENABLED` | omitir (encendido) — cuando exista un worker aparte, `false` en la API |

`HTTP_PORT` no hace falta: se usa el `PORT` que inyecta Railway. **No** definir `DATABASE_URL_OWNER`, `DATABASE_URL_ADMIN` ni `TOOLS_*` en este servicio.

## 3. Correo y anti-bots (ADR-37)
Los pasos de alta de **Resend** (dominio `growthconsulting.digital`: registros SPF/DKIM/DMARC en tu DNS) y de **Cloudflare Turnstile** (clave de sitio y clave secreta) están en `docs/ADR.md` (ADR-37). Las claves se escriben directamente en las variables de Railway; no se guardan en el repositorio.

## 4. Primer Súper Admin
Desde tu equipo, con las tres URLs de la app y `AUTH_THROTTLE_KEY` en el entorno:
`BOOTSTRAP_SUPER_ADMIN_EMAIL=tu@correo pnpm bootstrap:super-admin` → imprime la contraseña **una sola vez**; cámbiala al primer ingreso.

## 4b. WhatsApp oficial: webhook de Meta (M5.2, ADR-50 · ADR-80)
Hay dos caminos y conviven: la **app de la plataforma** (una para todas las empresas, la configura el Súper Admin) y la **app propia de una empresa** (ADR-80, la configura quien administra sus conexiones). Cada número usa la app a la que esté suscrita su cuenta de WhatsApp Business.

### App de la plataforma (solo el Súper Admin)
1. En Plataforma › **Proveedores › WhatsApp oficial › Meta WhatsApp Cloud API › Configurar**: guarda el ID y el **secreto de la app** de Meta y un **token de verificación** (una cadena larga que inventas tú). Pulsa **Usar**. Requiere `PROVIDER_CREDENTIALS_KEY`.
2. En el panel de tu app de Meta (producto WhatsApp › Configuración del webhook): pega como **URL de devolución de llamada** la «Dirección del webhook» que muestra esa tarjeta (`<FRONTEND_BASE_URL>/v1/channels/meta/webhook`; por eso `FRONTEND_BASE_URL` debe ser la URL pública real) y el mismo **token de verificación**; al verificar, Meta llama a esa dirección y debe responder el desafío. Suscribe el campo **`messages`**.
3. Cada empresa conecta su número en Configuración › Conexiones (WABA ID, Phone number ID y token permanente). «Último aviso de Meta» en la conexión dice si los avisos están llegando.
4. **VALIDAR con credenciales reales** (hasta hoy solo se probó con firmas simuladas): que Meta verifique la dirección; que un mensaje real a un número conectado cree el contacto, la conversación y el mensaje (en unos segundos); que reenviar el mismo aviso no duplique; los `wa_id` de México y Argentina (prefijos 521 y 549); y si hace falta suscribir la app a cada cuenta de WhatsApp Business al conectar un número. Con la API en producción `WHATSAPP_PROVIDER` queda en `meta`.
5. **VALIDAR el envío con el número de prueba de Meta** (M5.4; hasta hoy solo se probó contra un servidor simulado): que responder a un cliente dentro de las 24 h salga y el mensaje pase a «Enviado», «Entregado» y «Leído» (los avisos de estado llegan por el mismo webhook, a veces antes de que anotemos el identificador: se reintentan 2 minutos); que un mensaje fuera de la ventana de 24 h falle con el código 131047 (la pantalla dice que solo valen plantillas); que un número destinatario inválido o sin WhatsApp quede «fallido» con su explicación (códigos 131026/131030/131021/133010); que un token vencido deje el error en Configuración › Conexiones; y el límite de envíos (130429/131056); que una reacción del cliente (un emoji) aparezca sobre el mensaje y que quitarla la borre (y si, en Meta, una reacción abre o no la ventana de 24 h: hoy NO la abrimos). Con la API apagada a mitad de un envío, el mensaje se reenvía al volver (puede repetirse: ver ADR-50, riesgo residual de M5.4).

6. **VALIDAR las plantillas con Meta real** (M5.6a; hasta hoy solo se probaron con un Meta simulado): que Configuración › Conexiones › «Plantillas» liste lo mismo que WhatsApp Manager (nombre, idioma, categoría, estado y motivo de rechazo); que una plantilla sin variables, una con variables en el cuerpo y una con botón de URL salgan al celular y pasen a Enviado, Entregado y Leído; que una pendiente o rechazada aparezca como «no se puede enviar» con su motivo; que una plantilla pausada o borrada en Meta falle con el texto de «ya no está disponible» (códigos 132001/132015/132016) y una con datos que no coinciden con el de «Meta no aceptó los datos» (132000/132005/132007/132012); que un mensaje que Meta no entrega por calidad (131049) quede «fallido»; que fuera de las 24 h solo se pueda enviar una plantilla; y el cobro por mensaje en la cuenta de Meta (la cuenta necesita medio de pago).

> **Estado de la validación (2026-10-21):** el responsable de producto probó a mano en staging, con el número de Growth Consulting y Meta real, los puntos 4 a 6 y reportó que «aparentemente todo está OK». No hay informe detallado por punto: si algo falla después, se reabre el punto correspondiente. Una duda abierta: Meta muestra dos identificadores para la cuenta (uno para los números y otro para las plantillas); conviene anotar aquí cuál se usó como «WABA ID» en Conexiones.

### App de Meta propia de una empresa (ADR-80)
Requiere la migración `0171` y `PROVIDER_CREDENTIALS_KEY`. No usa variables nuevas; `FRONTEND_BASE_URL` debe ser la URL pública real (con ella se arma la dirección que se pega en Meta).

1. La empresa conecta su número en Configuración › Conexiones (WABA ID, Phone number ID y token permanente), como siempre.
2. En la tarjeta **WhatsApp oficial › App de Meta**: pega el **App ID** y el **App Secret** de su app (Meta for Developers › tu app › Configuración de la app › Básica) y guarda. El servidor los comprueba contra Meta; el secreto no vuelve a mostrarse.
3. En esa app de Meta (WhatsApp › Configuración › Webhook): pega la **URL de devolución de llamada** y el **token de verificación** que muestra la pantalla, pulsa «Verificar y guardar» y suscribe el campo **`messages`**. Las plantillas no necesitan aviso: se sincronizan solas.
4. **Suscribe cada cuenta de WhatsApp Business a la app** (una vez por cuenta): en el [Explorador de la API Graph](https://developers.facebook.com/tools/explorer/) elige esa app y un token con `whatsapp_business_management`, y envía `POST /{WABA-ID}/subscribed_apps` (respuesta `{"success": true}`). Se comprueba con `GET` en la misma ruta. **Sin este paso Meta no entrega los mensajes**, aunque la dirección quede verificada.
5. Escribe al número desde otro teléfono: «Último aviso de Meta» de la conexión debe actualizarse y el mensaje aparecer en el Inbox.

Notas: una app de Meta tiene una sola dirección de aviso, así que **no puede servir a dos empresas**; «Generar otro token» obliga a actualizarlo en Meta; «Quitar la app» borra las credenciales y la dirección deja de aceptar avisos. Si Meta responde 503 en la verificación, hay que volver a pegar el App Secret.

**Número de teléfono del cliente (ADR-81):** en Meta Business Suite › Configuración del negocio › Información del negocio conviene mantener activada la agenda de contactos de WhatsApp; ayuda a que sigan llegando los teléfonos cuando un cliente use nombre de usuario. Si aun así un mensaje llega sin teléfono, entra igual como contacto «sin teléfono»; responderle y pedirle el número llega en la rebanada 81.2. Después de desplegar la 81.1, la tarea `bsuid-recovery` recupera sola lo descartado en los últimos 30 días (en el registro: «avisos con mensajes sin teléfono puestos de nuevo en la cola»).

**Plantilla con «Compartir contacto» (81.3):** en Configuración › Plantillas › «Nueva plantilla», el botón de tipo «Compartir contacto (pedir el teléfono)» crea la plantilla en Meta con `REQUEST_CONTACT_INFO`. Una vez aprobada se envía desde el Inbox como cualquier otra (sin variables en el botón).

**VALIDAR (81.3):** que Meta acepte crear la plantilla con ese botón (probar con una cuenta propia, en utilidad y en marketing), que al enviarla el cliente vea el botón y que, al tocarlo, llegue el aviso `contacts` con `origin: contact_request` y el teléfono se agregue a la ficha.

**VALIDAR (81.1):** con «webhook testing» del panel de Meta, un aviso sin `from`, un estado con `recipient_user_id` y un aviso de cambio de número.

**VALIDAR con Meta real** (probado solo con Meta simulado): que Meta acepte el App ID y el secreto al guardar; que verifique la dirección; que tras `subscribed_apps` un mensaje real llegue; y que las empresas que usan la app de la plataforma sigan recibiendo sin cambios.

## 4c. Archivos y audio de las conversaciones (M5.6d, ADR-50)

Variables del servicio «app» (todas con valor seguro por omisión; `fake` se rechaza en producción):

| Variable | Valores | Piloto |
|---|---|---|
| `STORAGE_PROVIDER` | `s3` o `none` | `s3` (recomendado: Cloudflare R2) |
| `VIRUS_SCANNER` | `none` o `clamav` | `none` (los archivos quedan «sin revisar», con aviso visible) |
| `REQUIRE_VIRUS_SCAN` | `true` o `false` | `false` en el piloto. Con `true`, la biblioteca de archivos (V21) no deja marcar un archivo como disponible para asesores ni para la IA mientras `VIRUS_SCANNER` sea `none`. **Ponerlo en `true` antes de usar la biblioteca con varios clientes.** |
| `CLAMAV_HOST` / `CLAMAV_PORT` | host y puerto del servicio ClamAV | solo con `clamav` (obligatorio si se activa) |
| `AUDIO_TRANSCODER` | `none` o `ffmpeg` | `none` (las grabaciones WebM se rechazan con explicación) |
| `PUSH_PROVIDER` | `webpush`, `none` o `fake` | `webpush` (sin claves VAPID el push queda apagado) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | par de claves (`pnpm --filter @sales-smart/api push:vapid`) y `mailto:` o `https://` de contacto; las tres juntas | ninguna (ADR-64; la privada es un secreto) |
| `FFMPEG_PATH` | ruta del binario | solo con `ffmpeg` |

Pasos: (1) crear el bucket (privado) y una llave de acceso solo a ese bucket; (2) en la web, **Proveedores › Almacenamiento**, cargar endpoint, región, bucket y llaves (se guardan cifradas); (3) la política de contenido de la web ya permite el origen del endpoint para imágenes y audio/video, no hace falta tocar nada más; (4) para antivirus, desplegar ClamAV como servicio aparte y activar `VIRUS_SCANNER=clamav`; para audio, instalar ffmpeg en la imagen y activar `AUDIO_TRANSCODER=ffmpeg`. Para las **miniaturas de videos y PDF de la Biblioteca**: instalar también `poppler-utils` (en Railpack, `RAILPACK_DEPLOY_APT_PACKAGES="ffmpeg poppler-utils"`) y activar `THUMBNAILER=ffmpeg` (`FFMPEG_PATH` y `PDFTOPPM_PATH` si no están en el PATH). Sin eso se ve el rótulo de siempre.

**A validar la primera vez (no probado fuera de fakes):** subir y ver una imagen desde el Inbox (URL firmada con CSP), recibir una imagen, un audio y un documento reales por WhatsApp y verlos, enviar un documento y una nota de voz a un número real, EICAR con ClamAV activo (debe quedar «infectado» y no abrirse) y que un archivo subido y no enviado se retire a las 24 h.

### 4c-1. Paso a paso con Cloudflare R2 (2026-11-03)

R2 es el almacenamiento S3-compatible recomendado para el piloto: sin costo por descargar (egress), 10 GB gratis al mes y, a diferencia de S3 con versionado, **no conserva copias de lo que se borra** (útil para el borrado definitivo de ADR-59). Se usa para los adjuntos y el audio del Inbox, la biblioteca de conocimiento de la IA y los paquetes de «Descargar todo».

1. **Activar R2 en la cuenta de Cloudflare** (una sola vez). Panel de Cloudflare › **R2 Object Storage** › «Purchase R2 Plan» (pide una tarjeta, pero el uso del piloto cabe en el plan gratis). *Hoy la cuenta responde «Please enable R2 through the Cloudflare Dashboard» (error 10042): este paso está pendiente.*
2. **Crear el bucket.** R2 › «Create bucket». Nombre sugerido: `salesmart-staging` (y `salesmart-prod` para producción: un bucket por entorno). Ubicación: «Automatic». Déjalo **privado** (no actives el acceso público ni el dominio `r2.dev`): los archivos solo salen con URL firmada de vida corta.
3. **Crear la llave de acceso, solo para ese bucket.** R2 › «Manage API Tokens» › «Create API token» (token de **cuenta o de usuario de R2**, no el de la API general de Cloudflare). Permiso: **Object Read & Write**. Alcance: «Apply to specific buckets only» y elige el bucket. Sin vencimiento (o con uno largo y anotado). Al crearlo, Cloudflare muestra **una sola vez**: «Access Key ID», «Secret Access Key» y la **URL del endpoint** (`https://<ID-de-cuenta>.r2.cloudflarestorage.com`). Cópialos ahora: el secreto no se puede volver a ver.
4. **Cargarlos en la plataforma.** Inicia sesión como Súper Admin › **Proveedores › Almacenamiento** › «S3 compatible» y escribe: **Endpoint** = la URL del paso anterior (sin el nombre del bucket al final) · **Región** = `auto` · **Bucket** = el nombre del bucket · **ID de la clave de acceso** y **Clave de acceso secreta** = las del paso 3. Márcalo «En uso». Se guardan cifrados y nunca se vuelven a mostrar (solo los últimos 4). Después pulsa **«Probar conexión»** en la tarjeta de Almacenamiento: sube un archivo de prueba, lo lee, genera una URL firmada y lo borra, y si algo falla dice en qué paso, qué respondió el almacenamiento y qué revisar (un endpoint con un ID de cuenta que no existe da «no se pudo abrir una conexión segura»; una llave que no vale, «rechazó las credenciales»; un bucket mal escrito, «el bucket no existe o la llave no tiene acceso»).
5. **Variable del servicio «app».** `STORAGE_PROVIDER=s3` (es el valor por omisión; no hace falta tocar nada). No se necesita CORS: los archivos se bajan por navegación directa y las imágenes y el audio se muestran con etiquetas normales.
6. **Probar** (en este orden): (a) en el Inbox, subir una imagen y verla; (b) grabar una nota de voz; (c) subir un documento a Configuración › Conocimiento; (d) con una empresa **de prueba** (nunca una real): eliminarla, «Descargar todo» desde Consola › Empresas y bajar el ZIP; (e) esperar el plazo (o adelantarlo en la base de datos de staging) y comprobar en el panel de R2 que `org/<id>/` quedó vacío.

**Seguridad:** el token solo toca ese bucket; si se filtra, créalo de nuevo en Cloudflare, cámbialo en Proveedores y revoca el anterior. Guarda el secreto en tu gestor de contraseñas, no en chats ni en el repositorio.

**Qué falta validar contra R2 real** (hasta hoy solo se probó con un servidor simulado): la subida por transmisión de los paquetes grandes (`putFile`), `DeleteObjects` por lotes (borrado definitivo) y que la URL firmada de descarga funcione con el endpoint de R2.

## 4d. Eventos a Meta: API de Conversiones (M6.4, ADR-45/51)

Variable del servicio «app»: `GHL_PROVIDER` (`ghl` por omisión; `none` para apagar GoHighLevel; `fake` solo desarrollo y se rechaza en producción). El token y la Location de GoHighLevel de CADA empresa se guardan cifrados con `PROVIDER_CREDENTIALS_KEY`.

Variable del servicio «app»: `HTTP_OUT_PROVIDER` (`real` por omisión: la acción «llamar a otro sistema» de las automatizaciones sale con lista de permitidos por empresa y solo a direcciones públicas por https; `fake` solo desarrollo y se rechaza en producción). **A validar en el primer despliegue:** crear una automatización con un webhook real (n8n o webhook.site), autorizar su dominio en «Destinos permitidos» y comprobar con la prueba en seco y un contacto de prueba que la llamada llega (la conexión TLS real no se ha probado).

Variable del servicio «app»: `QR_PROVIDER` (`evolution` por omisión: WhatsApp por QR sobre Evolution API; `none` para apagarlo; `fake` solo desarrollo y se rechaza en producción). La URL y la clave GLOBAL de Evolution NO son variables: el Súper Admin las guarda en la consola › Proveedores › WhatsApp por QR (cifradas con `PROVIDER_CREDENTIALS_KEY`). Requiere `FRONTEND_BASE_URL` (Evolution avisa a `<FRONTEND_BASE_URL>/v1/integrations/qr/webhook/<id>?token=…`) y un almacenamiento configurado para los archivos que llegan. **Evolution** (servicio aparte): imagen `evoapicloud/evolution-api` con la versión fijada (la de `atendai/…` ya no existe), Postgres + Redis, **volumen persistente en `/evolution/instances`**, clave `AUTHENTICATION_API_KEY` larga y aleatoria y el gestor público (`/manager`) cerrado (red privada). **A validar en el primer despliegue, con el chip desechable:** crear la conexión por QR, escanear, recibir un texto y un archivo, responder (texto y archivo), y cerrar la sesión desde el teléfono; ver `spikes/whatsapp-qr/INFORME.md`.

Variables del servicio «app» para el cobro en línea (ADR-103): `PAYMENT_PROVIDER` (`none` por omisión; `kunfupay` para cobrar con Kunfu Pay; `fake` solo desarrollo y se rechaza en producción) y `PAYMENT_TEST_ORG_IDS` (ids de empresa separados por comas: mientras tenga alguno, solo esas empresas ven precios y pueden pagar; quitarla abre el cobro a todas). La clave de API y el secreto de los avisos NO son variables: el Súper Admin los guarda en la consola › Proveedores › Pasarela de pago. Dirección de los avisos en Kunfu Pay: `<FRONTEND_BASE_URL>/v1/integrations/payments/webhook`.

Variable del servicio «app»: `ZERNIO_PROVIDER` (`zernio` por omisión: Facebook, Instagram y WhatsApp a través de Zernio, ADR-82; `none` para apagarlo; `fake` solo desarrollo y se rechaza en producción). La clave de Zernio NO es una variable: el Súper Admin la guarda en la consola › Proveedores › «Facebook, Instagram y WhatsApp (puente)» (cifrada con `PROVIDER_CREDENTIALS_KEY`). Requiere `FRONTEND_BASE_URL` (el regreso de la autorización es `<FRONTEND_BASE_URL>/v1/integrations/zernio/connect/callback`). **A validar la primera vez, con una cuenta de prueba:** conectar una página, una cuenta de Instagram y un número, volver a Conexiones con «Cuenta conectada», «Actualizar cuentas» y desconectar; comprobar en el panel de Zernio que el perfil se llama `ss-<id>`.

Variable del servicio «app»: `CAPI_PROVIDER` (`meta` por omisión; `none` para no enviar nada; `fake` solo desarrollo y se rechaza en producción). Requiere `PROVIDER_CREDENTIALS_KEY` (el dataset y el token de CADA empresa se guardan cifrados con ella; sin la clave no se pueden guardar).

Cada empresa pega su dataset y su token en **Configuración › API de Conversiones** (el token se comprueba contra Meta antes de guardarse y no se vuelve a mostrar). **Validar la primera vez con tu dataset:** (1) «Probar conexión»; (2) poner un código de «Eventos de prueba» de Events Manager; (3) generar un Lead, una cita y una venta de un contacto que llegó por un anuncio y ver en Events Manager › Eventos de prueba que llegan con la cuenta de WhatsApp Business y el `ctwa_clid`; (4) quitar el código de prueba para producción. Si Meta rechaza el formato, ajustar `user_data` en `AttributionService`/`CapiSenderService`.

## 4e. IA: créditos y conocimiento (M8, ADR-53)

Variable del servicio «app»: `AI_PROVIDER` (`openai` por omisión; `none` para apagar la IA; `fake` solo desarrollo y se rechaza en producción). La clave de OpenAI es **de la plataforma**: la guarda el Súper Admin en **Proveedores › IA de texto › OpenAI** (cifrada con `PROVIDER_CREDENTIALS_KEY`, que debe estar cargada) y se deja OpenAI como proveedor en uso. Los documentos de la biblioteca usan el almacenamiento de archivos (**Proveedores › Almacenamiento**, el mismo de los adjuntos): sin él la subida responde 503.

Mientras no haya clave de IA, los documentos subidos quedan «Esperando a la IA» y se procesan solos cuando se guarda la clave. Los precios de los modelos (`text-embedding-3-small`, `gpt-4o-mini`) y el valor del crédito y el margen (0,01 USD y 100 %) son **de ejemplo**: cárgalos reales en la consola de plataforma › **Créditos IA**.

**A validar la primera vez con tu clave real:** (1) subir un PDF, un Word y una tabla y ver que llegan a «Listo»; (2) «Probar la búsqueda» con preguntas que sí y que no están en los documentos (el umbral de parecido, `MIN_SCORE = 0,30`, es **provisional** y se calibra aquí); (3) que el costo cobrado en Créditos IA > Movimientos coincide con lo que muestra el panel de OpenAI; (4) un PDF escaneado (debe fallar con un mensaje claro) y uno protegido con contraseña. La base vectorial funciona **sin extensión** (hasta 5 000 fragmentos por empresa); pasar a pgvector requiere verificar la extensión en Railway y en CI.

## 4f. Google Calendar (v11 Pista G, 67a, ADR-67)
La aplicación de Google es **de la plataforma** (una sola para todas las empresas); cada empresa autoriza su propia cuenta desde Configuración › Google Calendar.
1. **Requisitos del servidor:** `PROVIDER_CREDENTIALS_KEY` y `FRONTEND_BASE_URL` definidos (con el dominio público, sin barra final). `CALENDAR_PROVIDER` queda en `google` por omisión.
2. **Google Cloud** (proyecto «sales smart Google Calendar», cuenta de la agencia): habilita **Google Calendar API**; crea un **ID de cliente de OAuth de tipo «Aplicación web»**; en «URI de redireccionamiento autorizados» registra EXACTAMENTE `<FRONTEND_BASE_URL>/v1/integrations/google-calendar/callback` (la pantalla Plataforma › Proveedores › Calendario la muestra y se copia con un clic; sin «orígenes de JavaScript»).
3. **Pantalla de consentimiento** (Audiencia «Externo»; en modo de prueba agrega a los usuarios de prueba, y recuerda que **la autorización vence a los 7 días** mientras esté en prueba): nombre, correo de soporte y dominio autorizado. En «Acceso a los datos» declara `…/auth/userinfo.email` y `…/auth/calendar.app.created` (no sensibles; modo «calendario propio») y, **solo si se ofrece el modo «elegir uno existente»**, `…/auth/calendar.events` y `…/auth/calendar.calendarlist.readonly` (sensibles: piden verificación de Google; ver ADR-67).
4. **En la aplicación:** el Súper Admin abre Plataforma › Proveedores › Calendario › Google, pega el **ID de cliente** y el **secreto de cliente** (nunca por chat ni archivos) y lo pone «en uso».
5. **Validar la primera vez (nada de esto está probado contra Google real):** con un administrador de una empresa de prueba, Configuración › Google Calendar › «Conectar con Google» (modo propio): llega a Google, aceptas y vuelves con «Google Calendar quedó conectado»; en Google aparece el calendario «Sales Smart · <empresa>». Prueba también cancelar en Google, desmarcar un permiso y desconectar (debe quedar revocado en myaccount.google.com › Seguridad).

## 5. Lista de comprobación posterior al despliegue
1. `GET https://<dominio>/health/ready` → `{"status":"ok"}`.
2. Cabeceras de `GET /` (CSP, HSTS, `X-Frame-Options`) y que `/login` abra la pantalla.
3. Registro completo con un correo real: llega el código, se verifica y se entra.
4. Recuperar contraseña: llega el enlace y funciona una sola vez.
5. Cinco intentos fallidos con una cuenta bloquean **solo a esa cuenta**; otro usuario desde otra red puede entrar (valida `TRUST_PROXY_HOPS=2`). Si se cambia de hosting o Railway altera su cadena de proxies, repetir la prueba: 26+ fallos desde una IP deben dar 429 aunque el cliente envíe `X-Forwarded-For` falsos distintos.
6. `pnpm db:audit` contra la base de Railway sin violaciones.
7. **Antes de abrir a usuarios reales:** `PROVIDER_CREDENTIALS_KEY` definida (32 bytes en base64; una copia guardada en un gestor de secretos aparte) y en la pestaña «Proveedores» del Súper Admin ya no aparece el aviso de falta de clave.
