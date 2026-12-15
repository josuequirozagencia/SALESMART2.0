# Biblioteca: miniatura real para videos y PDF — Fase A (informe, sin código)

Fecha: 2026-12-15. Completa ADR-75 (Biblioteca de archivos). **No se construye hasta el OK del responsable.** Todo lo de abajo se verificó contra `main` (3119a11 + #218).

## 1. Qué hay hoy (verificado)

| Pieza | Estado |
|---|---|
| `media_assets` (`db/schema/library.ts`) | Guarda `kind` (`image\|video\|audio\|document`), `mime_type`, `size_bytes`, `storage_key` (`org/<empresa>/library/<id>`), `checksum`, `scan_status`, `state`. **No tiene ninguna columna de miniatura.** RLS forzada, sin DELETE (se archiva). |
| Tarjeta de la Biblioteca (`LibraryPage.tsx`) | Solo las **imágenes** muestran vista previa (la URL firmada del original, `useAssetThumb`, habilitada solo para `kind === 'image'`). Video, audio y documento muestran un rótulo de texto («Video», «Documento»). |
| Límites de subida | Imagen 5 MB, audio/video 16 MB, documento 25 MB; tipo por contenido real; antivirus. Subida en `LibraryService.upload` → `scanAndStore`. |
| ffmpeg | Existe como **proceso hijo** en `attachments/transcoder.ts` (`FfmpegTranscoder`, parámetros fijos, tiempo máximo, tope de salida), activado con `AUDIO_TRANSCODER=ffmpeg` y `FFMPEG_PATH`. Hoy solo convierte audio. En staging (Railpack) está instalado con `RAILPACK_DEPLOY_APT_PACKAGES=ffmpeg`; la CI también lo instala (`REQUIRE_FFMPEG=1`). |
| sharp | `sharp` 0.35.5 ya es dependencia (iconos de marca): redimensionar y quitar metadatos de imágenes ya funciona. |
| PDF | `unpdf` 1.9.1 ya es dependencia, pero **solo se usa para extraer texto** (conocimiento de la IA). Su `renderPageAsImage` existe, pero necesita el paquete opcional `@napi-rs/canvas` (**no está instalado**). sharp **no** puede abrir PDF (el binario precompilado no trae poppler). |
| Tareas asíncronas | Patrón establecido: `ScheduledJob` con `SKIP LOCKED` (p. ej. `attachments.job.ts`, cada 10 s). |
| Almacenamiento | Puerto `StorageAdapter`: `put`, `putFile`, `get`, `signedUrl`, `delete`, `deleteByPrefix`. Todo lo que cuelga de `org/<empresa>/…` se borra con la empresa (F3c). |

## 2. Propuesta

### 2.1 Miniatura de video
- Al terminar la subida, el archivo queda con la miniatura **pendiente**; una tarea nueva (`library-thumbnails`, cada 15 s, `SKIP LOCKED`, tope de lote) lo procesa.
- ffmpeg como proceso hijo, mismas reglas que el transcodificador de audio: parámetros fijos, sin red, tiempo máximo (20 s), tope de salida. Un video **necesita archivo temporal** (los MP4 con el índice al final no se pueden leer por tubería): se escribe en un directorio temporal propio y se borra siempre.
- Un fotograma a 1 s (a 0 s si el video dura menos), escalado a 512 px de ancho; luego **sharp** lo normaliza a JPEG calidad 78 sin metadatos (≈ 20–60 KB).
- Se guarda como archivo derivado: `org/<empresa>/library/<id>-thumb.jpg`, junto al original.

### 2.2 Miniatura de PDF — dos opciones
| | A. `pdftoppm` (poppler-utils) **— recomendada** | B. `unpdf` + `@napi-rs/canvas` |
|---|---|---|
| Qué agrega | Un paquete de sistema (`RAILPACK_DEPLOY_APT_PACKAGES=ffmpeg poppler-utils`; en CI, `apt install poppler-utils`), ~ 5 MB. **Cero dependencias npm nuevas.** | Una dependencia npm nativa (~ 30 MB, binarios por plataforma) y el pdf.js corriendo **dentro** del proceso de la API. |
| Aislamiento | Proceso hijo con tiempo máximo y límite de salida; si un PDF malicioso lo cuelga o lo revienta, muere el proceso hijo, no la API. | Un PDF hostil corre en el mismo proceso que la API (memoria, bucles). |
| Mismo patrón que | ffmpeg (ya aprobado). | Nada existente. |
| Riesgo | Hay que instalarlo en Railway (como ffmpeg) y en CI. | Compatibilidad de binarios en Railpack; más superficie. |

Comando previsto: `pdftoppm -jpeg -singlefile -f 1 -l 1 -scale-to 512 -` (página 1, JPEG, 512 px), con el PDF por archivo temporal; después sharp normaliza igual que el video. Un PDF con contraseña o dañado falla limpio.

### 2.3 Si la generación falla
- **Nunca bloquea la subida** ni el envío: el archivo ya está guardado y usable cuando se encola la miniatura.
- Se reintenta con espera creciente hasta 3 veces; después queda `failed` y la tarjeta muestra el rótulo de hoy (no hay error visible para quien sube).
- Sin ffmpeg/poppler instalados (`THUMBNAILER=none`, por omisión): todo queda en `not_applicable` y la Biblioteca se ve como hoy.
- Reintentar a mano: no hace falta en esta versión (si se instala la herramienta, un comando de mantenimiento vuelve a encolar los `failed`).

### 2.4 Datos y API
Migración (la próxima libre es **0186**; su `when` del diario > `1800000000000`; **sin aplicar en staging sin OK**):
- `media_assets.thumbnail_state` `text NOT NULL DEFAULT 'not_applicable'` con CHECK (`not_applicable|pending|ready|failed`), `thumbnail_key text NULL`, `thumbnail_attempts int NOT NULL DEFAULT 0`, `thumbnail_next_at timestamptz NULL`.
- Relleno: los videos y documentos PDF ya existentes pasan a `pending` (la tarea los recorre de a poco, sin picos). Imágenes, audio y otros documentos: `not_applicable`.
- Tabla ya con RLS forzada; no cambian políticas ni permisos de la tabla (`app_rw` ya tiene SELECT/INSERT/UPDATE).
- API: el listado agrega `has_thumbnail` (boolean) y `GET /v1/library/assets/:id/url?variant=thumb` entrega la URL firmada (5 min) de la miniatura, con **las mismas reglas de visibilidad** del archivo (el asesor solo lo marcado para asesores; 404 uniforme entre empresas). La auditoría de «abrir archivo» no se llena por miniaturas.
- Web: `useAssetThumb` también para `video` y `document` con `has_thumbnail`; la tarjeta muestra la miniatura y un pequeño ícono de play/«PDF» encima para distinguir el tipo; si falla o no existe, el rótulo actual. La política de contenido ya permite el origen del almacenamiento para imágenes.

### 2.5 Seguridad y multi-tenancy
- La tarea corre por empresa bajo `TenantContext` y RLS; la clave de la miniatura vive bajo `org/<empresa>/library/`, así que **«Descargar todo» y el borrado definitivo de empresa la cubren** (se verificará que «Descargar todo» liste por filas de la base y no incluya las derivadas como si fueran archivos del cliente).
- Archivos ajenos no confiables: sin red, sin variables de entorno, directorio temporal propio con permisos mínimos, entrada de tamaño ya acotado (16/25 MB), salida acotada, tiempo máximo; nada construido con el nombre del archivo.
- La miniatura se **vuelve a codificar con sharp** (no se sirve nunca un byte generado por ffmpeg/poppler tal cual) y sin metadatos.
- Archivar el original **no** borra la miniatura (se ve igual en «Ver archivados»).

### 2.6 Pruebas (obligatorias)
- Puerto `Thumbnailer` con fake y contract test (ffmpeg y poppler reales corren solo si el binario existe; `REQUIRE_FFMPEG`/`REQUIRE_POPPLER` los vuelven obligatorios en CI).
- PostgreSQL real: encolado al subir, tarea con `SKIP LOCKED` y dos ejecuciones simultáneas, reintentos y paso a `failed`, `not_applicable` sin herramienta, relleno de la migración con varias empresas, **A↔B** del endpoint de miniatura y visibilidad del asesor, miniatura que no se sirve de un archivo archivado a quien no corresponde.
- Web: tarjeta con miniatura, con ícono de respaldo y sin desborde (E2E en Edge, claro y oscuro, 1440/412/360 px).

## 3. Decisiones que necesito (con recomendación)
1. **PDF: poppler (A) o canvas (B).** Recomiendo **A**.
2. **Tamaño y formato de la miniatura:** 512 px de ancho, JPEG calidad 78. Recomiendo así.
3. **¿Cuenta la miniatura en el espacio de la empresa?** Recomiendo **no** (pesa < 60 KB y es derivada; sería confuso que el uso suba sin que el cliente haya subido nada).
4. **Videos y PDFs ya existentes:** rellenar poco a poco (recomendado) o solo los nuevos.
5. **Instalar en staging:** `poppler-utils` por `RAILPACK_DEPLOY_APT_PACKAGES` (junto a ffmpeg) y una variable nueva `THUMBNAILER=ffmpeg` (por omisión `none`). Es un cambio de Railway: lo hago **solo con tu OK**.

## 4. Qué no cubre
Miniaturas de audio (se queda el rótulo), de Word/Excel/otros documentos (solo PDF), vista previa interactiva y sacar la miniatura de una página distinta de la primera.

## 5. Plan de construcción (después del OK)
Un PR: migración 0186 + puerto y tarea + endpoint + tarjeta, con pruebas. Se aplica la migración en staging solo con tu OK; después se instala `poppler-utils`, se activa `THUMBNAILER=ffmpeg` y se valida con un video y un PDF reales.

*No se escribió código ni se tocó Railway en esta fase.*
