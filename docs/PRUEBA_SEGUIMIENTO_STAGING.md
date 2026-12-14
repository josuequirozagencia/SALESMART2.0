# Prueba del seguimiento con IA en staging

Unos 45 minutos. Marca cada casilla y, si algo no coincide, anota el número del paso y una captura.

## Antes de empezar (importante)

Staging tiene **clientes reales**. El seguimiento **envía mensajes de verdad** y la regla de «perdida» **cierra oportunidades de verdad**.

- Usa una **empresa de prueba** o, como mínimo, un **agente conectado a un número de prueba** que no atienda clientes.
- No actives el seguimiento en el agente de ningún cliente.
- Cada agente con el seguimiento activado arranca las cadenas solo, salvo que marques **«Solo a mano»** en su pestaña **Seguimiento**.

Necesitas:

- [ ] Un número de WhatsApp conectado solo para pruebas (por QR es lo más simple: no tiene ventana de 24 h).
- [ ] Un segundo teléfono que haga de cliente.
- [ ] Un agente de IA activo, vinculado a esa conexión.
- [ ] Créditos de IA disponibles.
- [ ] Estar dentro del horario de atención del departamento (fuera de él, los envíos esperan).

## 1. Configurar el seguimiento

- [ ] 1.1 **Agentes IA** › tu agente de prueba › pestaña **Seguimiento**.
- [ ] 1.2 Marca **«Activar los seguimientos de este agente»**.
- [ ] 1.3 **Agregar paso** dos veces: cada uno de **5 minutos** (el mínimo). El primero, «La IA escribe el mensaje»; el segundo, «Enviar un texto fijo».
- [ ] 1.4 **Guardar** y comprueba que dice «Cambios guardados».

## 2. Cadena automática

- [ ] 2.1 Desde el segundo teléfono, escribe al número de prueba. El agente responde.
- [ ] 2.2 En el chat, sobre el cuadro de texto, aparece el seguimiento con **«Paso 1 de 2»** y la hora del próximo envío.
- [ ] 2.3 En la ficha del contacto (panel derecho) está la tarjeta **«Seguimiento con IA»**; «Ver pasos» muestra los dos.
- [ ] 2.4 En la lista del Inbox, la fila muestra **«Seguimiento 1/2»** (en el teléfono, «IA 1/2»).
- [ ] 2.5 **Pausar**: la marca dice «en pausa» y no sale nada. **Reanudar**: vuelve la hora de envío.

## 3. El cliente responde

- [ ] 3.1 **Respuesta antes del primer paso** (dentro de los 5 minutos): responde enseguida desde el segundo teléfono. La cadena se cierra en silencio: NO llega el aviso «respondió a tu seguimiento con IA», NO aparece la marca «Respondió al paso 0», y el aviso normal de mensaje nuevo sigue llegando.
- [ ] 3.2 **Respuesta después del paso 1:** activa otro seguimiento, espera a que llegue el paso 1 y después responde desde el segundo teléfono.
- [ ] 3.3 La campana muestra «… respondió a tu seguimiento con IA» y abre el chat.
- [ ] 3.4 La fila dice **«Respondió al paso 1»**. El paso 2 no se envía.

## 4. Activar a mano

- [ ] 4.1 En ese chat, responde **tú** desde el Inbox (acepta el chat si te lo pide). El agente se pausa.
- [ ] 4.2 Aparece **«Activar seguimiento con IA»** con «Sin respuesta desde hace…».
- [ ] 4.3 Púlsalo: la ventana muestra el agente, los pasos y sus horas. Confirma.
- [ ] 4.4 Pulsa **Cancelar** y confirma. La marca desaparece y puedes activarlo otra vez.

- [ ] 4.5 En **Agentes IA** › **Seguimiento**, marca **«Solo a mano»** y guarda. Escribe como cliente: el agente responde y **no** aparece ningún seguimiento solo; la barra ofrece activarlo. Desmárcalo al terminar.

## 5. Regla «mover a perdida»

Para que la regla solo toque tu contacto de prueba, ponle una etiqueta personalizada **«Prueba»** y úsala como condición.

- [ ] 5.1 Crea una oportunidad abierta para el contacto de prueba.
- [ ] 5.2 **Automatizaciones** › nueva regla. En «Cuando ocurre»: **«El seguimiento de la IA termina sin respuesta»**.
- [ ] 5.3 **Agregar condición**: etiqueta · **tiene** · Prueba. *No omitas este paso.*
- [ ] 5.4 **Agregar acción** › Esperar **1 minuto**, marcando **«detenerse si el cliente responde»**.
- [ ] 5.5 **Agregar acción** › Mover la oportunidad de etapa › la etapa marcada **«(cierra)»**. El motivo viene como «Sin respuesta».
- [ ] 5.6 **Guardar como borrador**, pulsa **Probar** con tu contacto (debe decir que cerraría la oportunidad) y después **Activar**.
- [ ] 5.7 Activa un seguimiento (paso 4) y **no respondas**. Tras los dos pasos (unos 10 minutos) y 1 minuto más, la oportunidad queda **perdida** con motivo «Sin respuesta».
- [ ] 5.8 Repite con otra oportunidad abierta, pero **responde** durante la espera: la oportunidad sigue abierta.
- [ ] 5.9 **Pausa la regla** al terminar.

## 6. Contactos, tablero y filtros

- [ ] 6.1 **Contactos** › **Columnas** › marca **«Seguimiento»**. Tu contacto muestra su estado.
- [ ] 6.2 Filtro **«Seguimiento con IA»**: al elegir un estado, aparecen solo los que corresponden.
- [ ] 6.3 Guarda una lista con las columnas «Seguimiento» y «Canal»: no debe dar error.
- [ ] 6.4 **Oportunidades**: con un seguimiento en curso, la tarjeta muestra la marca y el filtro funciona.
- [ ] 6.5 **Inbox** › filtros › «Con seguimiento», «Paso del seguimiento» y «Silencio del cliente».

## 7. Analítica y descarga

- [ ] 7.1 **Analítica**: la tarjeta «Seguimientos con IA del periodo» cuenta tus pruebas.
- [ ] 7.2 **Descargar CSV** en esa tarjeta. Ábrelo en Excel: una fila por seguimiento, con tildes correctas y sin teléfonos.
- [ ] 7.3 Pestaña **Descargas** (administrador): la descarga quedó registrada.
- [ ] 7.4 Con un usuario asesor: ve y descarga solo lo de sus conversaciones.

## 8. En el teléfono

- [ ] 8.1 Repite 2.2, 2.5 y 4.3 desde el celular: la confirmación sale como hoja inferior.
- [ ] 8.2 Nada se sale de la pantalla en el chat, la lista, Contactos ni Analítica.

## Al terminar

- [ ] Desactiva el seguimiento del agente de prueba.
- [ ] Deja la regla pausada o bórrala.
