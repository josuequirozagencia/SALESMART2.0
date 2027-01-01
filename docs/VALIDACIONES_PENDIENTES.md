# Validaciones pendientes contra servicios reales

Fecha: 2027-01-01. Reúne las notas «Sin validar» de `CLAUDE.md` y `docs/ADR.md`. Casi todo se probó con simuladores (fakes o un servidor de mentira): **una prueba en verde no demuestra que el servicio real se comporte igual.**

Cómo leer este registro:

- Las columnas «Qué no se ha probado» y «Entrega» salen de las notas. «Cómo probarlo» y «Riesgo si falla» son una **[PROPUESTA]** derivada de cada nota; no son pruebas ya diseñadas.
- Los grupos van de mayor a menor riesgo (orden propuesto: primero dinero y mensajes a clientes).
- Cuando algo se pruebe, la fila pasa a «Validado» con fecha y fuente.
- Puede haber cosas probadas que nadie anotó; si es así, se corrige la fila.

## 1. Kunfu Pay (cobro; encendido en producción el 2026-12-29)

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| API, firma del aviso, eventos, países, entorno de pruebas y el modelo *Merchant of Record* | ADR-103 | Compra de un paquete de créditos y de un plan desde una empresa de `PAYMENT_TEST_ORG_IDS`, y comprobar que se aplican | Cuenta y claves de Kunfu Pay | Se cobra y no se entrega, o se entrega sin cobrar |
| Forma de la respuesta al crear un producto, si un producto oculto admite sesiones y qué monedas acepta | ADR-103 | Primera compra de cada plan y precio nuevos | Cuenta de Kunfu Pay | La página de pago no abre |
| Vuelta desde la página de pago | ADR-103 | Pagar y cancelar, y mirar «Plan y pagos» | Cuenta de Kunfu Pay | El cliente cree que no pagó |
| Cupón de descuento al subir de plan y detener la suscripción anterior | ADR-103 (ampliación) | Cambiar de plan con una suscripción viva | Cuenta de Kunfu Pay | Cobro completo o doble |
| Renovación, cobro fallido, gracia de 3 días y reactivación | ADR-103 | Dejar fallar un cobro de prueba | Cuenta de Kunfu Pay | Pausa a quien pagó, o acceso sin pagar |

## 2. Meta

### 2.1 WhatsApp oficial

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| App de Meta propia: comprobar App ID y secreto, verificación y firma, suscripción manual de la cuenta, y que Growth Consulting siga recibiendo | ADR-80 | Conectar la app de Jakilu y enviar un mensaje a cada empresa | App de Meta de la empresa | No entran mensajes |
| Mensajes sin teléfono (BSUID): lectura, `recipient`, pedido «Compartir contacto», la tarjeta que vuelve y el botón en plantillas | ADR-81 (81.1–81.3) | Escribir desde una cuenta con nombre de usuario y tocar el botón | Número oficial y un teléfono | Se pierde el cliente o no se le puede responder |
| Agente de IA contestando mensajes reales, también como integrante de un departamento | ADR-53 (M8.5a), ADR-101 | Escribir al número con el agente activo | Número oficial y clave de OpenAI | El agente no contesta |
| Plantillas con imagen, video o PDF en el encabezado: forma, tamaños y descarga del archivo al sincronizar (token, caducidad) | ADR-86 | Enviar una de cada tipo y sincronizar | Plantillas aprobadas | Envío rechazado |
| Campañas masivas: límites y niveles de mensajería, estados de entrega, plantillas de marketing | ADR-72 | Campaña corta a números propios y luego crecer | Plantilla aprobada y números de prueba | Número limitado o costo inesperado |
| Plantilla como primer mensaje: formulario, automatización, paso de seguimiento, «Iniciar conversación» y confirmación de cita por formulario | M9.2, M9.3, ADR-94, ADR-85, ADR-104 | Disparar cada camino con un número propio | Plantilla aprobada | El primer contacto no sale |
| Reacciones (ponerlas y quitarlas) | ADR-50 (M5.8), ADR-84 | Reaccionar y quitar desde el Inbox | Número oficial | La reacción no llega |
| Reenviar y la ventana para editar antes de enviar | ADR-83 | Usar ambos en una conversación real | Número oficial | Un mensaje no sale o sale dos veces |
| Que una conexión movida de departamento reparta en el nuevo | ADR-65 | Moverla y escribir desde un número nuevo | Número oficial o QR | El lead llega a otro equipo |
| Baja por palabra clave: que las frases cubran lo que la gente escribe | ADR-72 | Responder a una campaña con distintas formas de pedir la baja | Campaña de prueba | Se sigue escribiendo a quien pidió la baja |
| Tope de mensajes automáticos por contacto, con envíos reales | ADR-100 | Fijar un tope bajo y disparar dos envíos | Número propio | Se excede el tope o se frena lo que no debe |
| Fotos de producto y archivos de respuestas rápidas enviados de verdad | ADR-78, ADR-76 | Enviar uno por cada conexión | Meta o QR, y R2 | El archivo no llega |

### 2.2 API de Conversiones y anuncios

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Formato de `user_data` de mensajería y envío desde Sales Smart al dataset de mensajes (falta un token de usuario del sistema con permisos de WhatsApp, según la nota) | ADR-51, ADR-55 | «Eventos de prueba» en Events Manager | Token con permisos de WhatsApp | Las campañas no reciben conversiones |
| `Purchase` por mensajería, que las campañas optimicen con el dataset de mensajes y los duplicados con GoHighLevel | ADR-55 | Venta de prueba y revisar Events Manager | Campaña activa | Optimización errónea o conversiones dobles |
| Forma del `referral` del clic y atribución por WhatsApp oficial | ADR-55 (M6.6, V20) | Entrar desde un anuncio real | Anuncio activo | El lead queda sin anuncio |
| Nombres de anuncio, conjunto y campaña, y miniatura, con el token de la empresa (necesita `ads_read`) | ADR-55, ADR-107 | Abrir un contacto llegado por anuncio | Token con `ads_read` | Se ven ids en lugar de nombres |
| Varias cuentas de WhatsApp y pixels por sucursal | ADR-90 | Un evento por cada sucursal | Dos sucursales configuradas | El evento va a otro pixel |
| `events_received`, aviso de eventos sin salir | ADR-45, ADR-90 | Probar conexión y provocar un token inválido | Token de la empresa | No se avisa de eventos perdidos |
| Lead sin clic por teléfono y correo, eventos de sitio web y `CompleteRegistration` | ADR-105, ADR-107 | Etiquetar un contacto y enviar un formulario | Pixel y landing | Meta no atribuye, o cuenta doble |
| Evento Lead de formulario web | ADR-54 (M9.2) | Enviar un formulario con código de prueba | Dataset de la empresa | Lead sin registrar |

## 3. WhatsApp por QR (Evolution y WAHA)

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| WAHA: conexión, QR, texto y archivos, webhook, editar y eliminar, borrar instancia, cambiar de Evolution a WAHA | ADR-91 | Recorrer los casos con una línea propia | Línea de pruebas en el WAHA real | Clientes sin recibir ni enviar |
| WAHA: recuperar mensajes, fotos de perfil, número de la sesión, «Generar otro QR», pasar chats al borrar una conexión | ADR-91 | Desconectar, reconectar y borrar una línea de pruebas | Línea de pruebas | Mensajes repetidos (lo enviado antes del 2026-12-18) o chats huérfanos |
| Indicador de escribiendo (`presence.update`, `sendPresence`) | ADR-93 | Escribir en ambos lados | Línea conectada (las de WAHA creadas antes no lo reciben hasta recrearlas) | No aparece «Escribiendo…» |
| Notas de voz por WAHA en iPhone y Android; la causa del fallo es probable, no probada | ADR-91 | Enviar audios y abrirlos en ambos teléfonos | Dos teléfonos | El cliente no oye el audio |
| Evolution: archivos y notas de voz salientes, errores del servidor, citas, duplicados (A8) y teléfono apagado 24 h (B4) | ADR-54 (M9.6), ADR-31 | Casos del spike (`spikes/whatsapp-qr/INFORME.md`) | Línea de pruebas | Pérdida o duplicado de mensajes |
| Adjuntos y notas de voz escritos desde el teléfono; video o documento sin extensión; PNG transparente | ADR-54 | Enviar cada caso y mirar el teléfono | Línea de pruebas | Archivo que no llega o llega mal |
| «Ponerse al día» con volumen y archivos, salud de la conexión con una sesión atrasada, ráfagas en tiempo real | ADR-54, ADR-50 (v19) | Cortar la sesión y reconectar | Línea con tráfico | Mensajes tarde o sin aviso |
| Envío masivo, cupo y variantes frente a bloqueos de WhatsApp | ADR-72, ADR-92 | Campañas pequeñas crecientes (el riesgo de bloqueo es real) | Número que se pueda perder | Número bloqueado |
| Contactos identificados por `@lid`: mensajes reales en Jakilu, exportaciones y GoHighLevel (el envío al `@lid` no está construido) | ADR-73 | Buscar contactos «sin teléfono» y escribirles | Línea con esos contactos | No se puede responder |
| Editar y eliminar en chats `@lid` y sobre archivos; reintento tras una caída | ADR-84 | Editar con la sesión apagada y encenderla | Línea de pruebas | Queda «pendiente» o no se borra al cliente |

## 4. OpenAI

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Que el agente no dé datos sin respaldo y el umbral de parecido 0,30 (provisional); documentos reales | ADR-53 (M8.2, M8.4) | «Probar» con preguntas fuera de los documentos | Clave y documentos del cliente | El agente inventa |
| Formato de las llamadas a herramientas: fichas, tareas, nombre del contacto, etapa del pipeline, calificación | ADR-53, ADR-96, ADR-102 | Simulador y una conversación real | Clave de OpenAI | La acción no se hace o se hace mal |
| Agendar, reprogramar y cancelar, fechas («el jueves») y enlace de la videollamada | ADR-79 | Conversación completa de cita | Clave y Google conectado | Cita en día u hora equivocados |
| Imágenes y audios: formato, costos y archivos hostiles | ADR-70 | Enviar imágenes y audios reales, incluidos con «instrucciones» | Modelos con visión y transcripción cargados | Costo alto o el agente obedece un archivo |
| Sugerir respuesta; modelos de razonamiento pueden rechazar la temperatura | ADR-61 | Pedir sugerencias con cada modelo cargado | Clave de OpenAI | Error al sugerir |
| Seguimientos automáticos (y su estado como dato), seguimiento por etapa y resumen al pasar el chat | ADR-68, ADR-87, ADR-99, ADR-53 | Dejar sin responder una conversación de prueba | Clave y número propio | Mensajes que no salen o mal escritos |
| Variantes de campaña: formato JSON, «sin datos nuevos» y costo | ADR-72 | «Generar versiones» con textos reales | Clave y créditos | Versiones con datos inventados |

## 5. Zernio (Messenger, Instagram y WhatsApp)

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Conexión de cuentas desde la aplicación, Instagram de punta a punta y con qué nombre aparece la app en su enrutamiento | ADR-82 (82.1–82.3) | Conectar una cuenta y escribirle | Página e Instagram propios | No entran mensajes |
| `HUMAN_AGENT`, ecos, errores, `delivered`/`failed`, archivos; el webhook debe incluir `message.delivered` y `message.failed` | ADR-82 (82.3) | Responder dentro y fuera de 24 h | Cuenta conectada | Estados falsos o respuesta rechazada |
| Lo escrito desde la bandeja de Zernio, leído y no entregado, archivos, audios y anuncios | ADR-82 (V30) | Un caso de cada uno | WhatsApp por Zernio | Historial incompleto |
| Que Meta acepte los audios tras la corrección (59 mensajes mal marcados esperan decisión) | ADR-82 | Grabar y enviar una nota de voz | WhatsApp por Zernio | El cliente no recibe el audio |
| Plantillas: crear, enviar, con archivo (API v2) y desde automatizaciones | ADR-82 (82.4a), ADR-95 | Crear y enviar una de cada tipo | Cuenta de WhatsApp Business | Envío rechazado |
| Miniaturas de anuncios (que vivan en los dominios aceptados) | ADR-55 | Entrar desde un anuncio | Anuncio activo | Sin miniatura |

## 6. Resend (correo)

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Envío real y DNS del dominio (entrega y spam) | ADR-37 | Registro, invitación y olvido de contraseña con un correo propio | Dominio verificado en Resend | Nadie puede entrar |
| Restablecer acceso; copias y avisos de eliminación de empresa | ADR-71, ADR-59 | Disparar cada correo | Resend | La persona queda sin acceso |
| Confirmación y recordatorios de cita (spam, rebotes) | ADR-106 | Cita con un correo propio | Resend | El cliente no asiste |
| Cobro fallido y recordatorio; reconectar Google Calendar | ADR-103, ADR-67 | Provocar cada caso | Resend | No se avisa antes de la pausa |

## 7. Cloudflare R2, antivirus y archivos

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Borrado por prefijo (`DeleteObjects`), «Descargar todo» y borrado definitivo | ADR-59 | Con una empresa de prueba | R2 | Quedan datos de una empresa borrada |
| Restaurar una copia de la base sin resucitar empresas (`docs/RESTAURACION_Y_BORRADOS.md`) | ADR-59 | Restaurar en una base aparte | Copia de producción | Pérdida de datos |
| Biblioteca, adjuntos, fotos de productos y de perfil, favicon y marca | ADR-75, ADR-78, ADR-62, ADR-69 | Subir y enviar cada tipo | R2 | Archivos que no abren |
| Antivirus (ClamAV); hoy `VIRUS_SCANNER` es `none` por omisión | ADR-50, ADR-75 | Subir el archivo de prueba EICAR | Servicio ClamAV | Se reparte un archivo infectado |
| `ffmpeg` y `pdftoppm` para miniaturas; `sharp` para la marca, en Railway | ADR-75, ADR-69 | Subir un video y un PDF, y cambiar el icono | Despliegue con esas herramientas | Sin miniaturas |

## 8. Google (Calendar y Meet)

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Modo «calendario existente», revocar, desconectar y el vencimiento a los 7 días en modo «Pruebas» | ADR-67 | Conectar, revocar y reconectar | Cuenta de Google | Las citas dejan de llegar |
| Completar, evento borrado a mano, reintentos e interruptor por cita | ADR-67 | Un caso de cada uno | Cuenta conectada | Calendario desincronizado |
| Aviso de «requiere reconectar» con un acceso revocado | ADR-67 | Revocar el acceso en Google | Cuenta conectada | Nadie se entera |
| Meet: sala en ambos modos, espera del enlace, `PATCH` al reprogramar y acceso de invitados | ADR-67, ADR-79, ADR-104 | Agendar, reprogramar y entrar como invitado | Cuenta conectada | El cliente no puede entrar |
| Traspaso de citas y cambio de asesor con Calendar real | ADR-79 | Cambiar el responsable de un contacto con cita | Cuenta conectada | Evento con el asesor anterior |

## 9. GoHighLevel

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Conexión (cabecera `Version`, permisos del token) | ADR-52 (M7.1) | «Probar conexión» | Subcuenta y Private Token | No conecta |
| Aviso de un Workflow real (campos por omisión) y contactos sin teléfono | ADR-52 (M7.2, V31) | Disparar un Workflow | Workflow configurado | Contactos que no entran |
| Etiquetas en ambos sentidos (borrar aquí borra allá) | ADR-52 (M7.3) | Etiquetar en cada lado | Subcuenta de pruebas | Etiquetas perdidas en GHL |
| Mensajes e inscripción a flujos (cuerpos y permisos) | ADR-52 (M7.4, M7.5) | Enviar e inscribir un contacto | Subcuenta de pruebas | El mensaje no sale |

## 10. Notificaciones en teléfonos reales

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Aviso por un mensaje entrante real a un miembro de la empresa | ADR-64 | Escribir al número con la app cerrada | Usuario miembro | El asesor no se entera |
| Mozilla, Apple y un teléfono (iOS exige instalar la app); en Edge falló el permiso | ADR-64 | Activar en cada navegador | iPhone y Android | Sin avisos |
| Sonido en Safari y Firefox (MP3 y M4A) y volumen | ADR-69 | «Probar sonido» y un mensaje real | Esos navegadores | Silencio |
| Avisos por cambio de asesor de una cita y por calificación | ADR-79, ADR-102 | Provocar cada caso | Dos usuarios | Avisos que no salen |

## 11. Navegadores, aparatos y lector de pantalla

Casi todas las pantallas se probaron solo en Edge o en pruebas de componentes.

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Teclado virtual y áreas seguras (iOS y Android), gama baja, redactor en un Samsung | ADR-60 | Abrir el chat y escribir en cada teléfono | Teléfonos | Botones fuera de pantalla |
| Gestos: pulsación larga, deslizar, «atrás», arrastre táctil | ADR-60, ADR-66, ADR-84 | Usar cada gesto | Teléfonos | Acciones inaccesibles |
| Audios y micrófono en iPhone y Android; fotos HEIC | ADR-54 | Grabar, escuchar y subir una foto | Teléfonos | No se oye o no se puede grabar |
| Lector de pantalla y letra de 10 px en «Compacto» | ADR-60 | Recorrer Inbox, contacto y menú | NVDA o VoiceOver | Personas que no pueden usarlo |
| Pantallas solo vistas en pruebas: automatizaciones, citas, formularios, analítica (incluida «La IA y tu equipo»), seguimientos, menciones, tareas, perfil, fila del Inbox, consola de plataforma | ADR-57, ADR-58, ADR-63, ADR-76, ADR-87, ADR-88, ADR-97 y otros | Recorrido manual de cada sección | Una empresa con datos | Errores que ve primero el cliente |

## 12. Otros

| Qué no se ha probado | Entrega | Cómo probarlo | Qué hace falta | Riesgo si falla |
|---|---|---|---|---|
| Turnstile, CORS y políticas de contenido en páginas de clientes | ADR-54 (M9.2), ADR-98 | Poner un formulario en una página real | Sitio y claves de Turnstile | El formulario no envía |
| Salida HTTPS de automatizaciones contra un servidor público | ADR-54 (M9.5b) | Regla con un webhook real | Una dirección de prueba | La acción falla siempre |
| Volumen y concurrencia reales (campañas, filtros, reservas, analítica, varias instancias) | varios ADR | Prueba de carga sobre una copia | Entorno aparte | Lentitud o dobles reservas |
| Cambio de hora real y cambio de zona horaria con datos reales (tareas que se repiten, horarios) | ADR-58, ADR-76 | Cambiar la zona de una empresa de prueba | Empresa de prueba | Avisos y citas a otra hora |
| Reparto, reasignación por falta de respuesta e historial de asignación con datos reales | ADR-50, ADR-65 | Dejar sin responder una conversación de prueba | Departamento con dos personas | El lead no se mueve |

## Validado

Lo que sí consta como probado contra el servicio real.

| Qué | Fecha | Fuente |
|---|---|---|
| Plantillas de WhatsApp oficial, a mano («todo OK», sin informe por punto) | 2026-10-21 | `CLAUDE.md`, M5.6a |
| Notificación push en Chrome de escritorio | 2026-11-10 | `CLAUDE.md`, ADR-64 |
| Evolution: un envío por la API no vuelve como `fromMe` (sin duplicados) | 2026-11-10 | `docs/ADR.md`, ADR-54 |
| Google Calendar, modo calendario propio: consentimiento, crear, reprogramar y cancelar | 2026-11-12 | `CLAUDE.md`, ADR-67 |
| Transcripción con OpenAI de notas de voz OGG/Opus de WhatsApp | 2026-11-16 | `CLAUDE.md`, v13 S5 |
| Notas de voz del navegador convertidas con `ffmpeg` en Railway | 2026-11-09 | `CLAUDE.md`, corrección del procesamiento inmediato de QR |
| Eventos de mensajería de Meta por el dataset de mensajes | 2026-11-23 | `CLAUDE.md`, V20 entrega 5 |
| Zernio: firma del webhook, forma de los mensajes de Messenger y `message.read` | 2026-12-04 | `docs/ADR.md`, ADR-82 |
| Zernio, WhatsApp: entrada de texto, respuesta entregada y eco sin duplicar | 2026-12-05 | `docs/ADR.md`, ADR-82 (V30) |
| QR: editar y eliminar para todos | 2026-12-08 | `docs/ADR.md`, ADR-84 |
