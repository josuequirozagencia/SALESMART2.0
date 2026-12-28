# Pasarela de pago KunfuPay — Fase A (solo informe)

> **Superado en parte por el ADR-103.** Este informe se escribió solo con documentación pública. La documentación del panel del comercio (leída el 2026-12-26) muestra que la API sí cobra en USD y sí ofrece suscripciones, así que los puntos 1 y 2 del veredicto y el «No existe un campo de moneda» del §3 ya no valen. Siguen vigentes las condiciones comerciales y legales (§4), los riesgos de reembolso y comisión (§6) y las preguntas 3 a 11 del §7.

**Fecha:** 2026-12-28. **Alcance:** si KunfuPay sirve como pasarela de Sales Smart (Build Spec §15, punto 4, ABIERTO), qué permite su API hoy y cómo se construiría. Sin código, sin migraciones y sin ADR: el ADR se escribe cuando el responsable decida.

## 1. Veredicto

**Se puede integrar para pagos únicos. Hoy no se puede confirmar para cobrar planes mensuales en dólares, que es lo que Sales Smart necesita.**

1. **Moneda.** Las dos integraciones oficiales que publica KunfuPay cobran solo en **EUR**. Sales Smart opera en USD.
2. **Suscripciones.** Esas integraciones solo hacen **pagos únicos**. KunfuPay anuncia suscripciones por API, pero son una función que se solicita y se aprueba caso por caso; su documentación no es pública.
3. **Comisión.** No hay tarifa pública para nuestro caso. Una de sus páginas dice «10 % por venta», negociable por volumen. Un plan de 100 USD dejaría unos 90 USD.

**Recomendación:** abrir la cuenta, pedir el acceso a la API y enviar las preguntas del §7 **antes** de construir. Si confirman USD y suscripciones, seguir con el plan del §5. Si solo confirman pagos únicos en USD, también sirve, con planes prepagados. Si solo cobran en EUR, no la recomiendo para los planes.

## 2. Qué se leyó

| Fuente | Qué aportó |
|---|---|
| Plugin oficial de WooCommerce 1.0.4 (código) | Rutas, cabeceras, campos, estados, firma, conciliación |
| Paquete oficial de n8n `n8n-nodes-kunfupay` 0.1.2 (código) | Confirma lo anterior; vencimiento de 24 h; reintentos de los avisos |
| kunfupay.com: API, suscripciones, tarifas, FAQ, términos y reembolsos v3.1 (2026-12-10) | Condiciones comerciales y legales |

El código se leyó; no se ejecutó. **No se llamó a la API de KunfuPay**: no tenemos cuenta ni clave.

## 3. Qué hace su API (visto en su código)

- **Dirección:** `https://api.kunfupay.com/api/v1`, la que el plugin llama «canónica». El paquete de n8n usa `https://shop.kunfupay.com/api/v1`. Hay que confirmar cuál vale.
- **Autenticación:** cabecera `X-API-Key`. `GET /integrations/me` sirve para «Probar conexión» sin mover dinero.
- **Crear un cobro:** `POST /external/checkout/sessions` con `amount` (decimal, no centavos), `description`, `externalReference`, `successUrl`, `cancelUrl` y `metadata`, y cabecera `Idempotency-Key`. No existe un campo de moneda.
- **Respuesta:** `id` (24 hexadecimales), `status` (`pending`, `completed`, `failed`, `expired`), `amount`, `currency` (`EUR`), `checkoutUrl` (en `store.kunfupay.com`) y `expiresAt`. El enlace es de un solo uso y vence a las 24 h.
- **Consultar un cobro:** `GET /external/checkout/sessions/{id}`.
- **Avisos:** `payment.completed` y `payment.failed`, con `eventType`, `timestamp` y `payload` (`checkoutSessionId`, `amount`, `currency`, `status`, `externalReference`).
- **Firma:** `X-Webhook-Signature: sha256=<HMAC-SHA256 del cuerpo crudo>`; es el mismo patrón que ya verificamos con Meta. El secreto es de 32 caracteres o más.
- **Entrega:** los avisos pueden repetirse o llegar desordenados. `payment.failed` no es definitivo: el cliente puede volver a intentar.
- **Tarjeta:** la página de pago es de KunfuPay. Los datos de tarjeta nunca pasan por nuestro servidor, como exige el Build Spec §11.

**Lo que NO aparece en ese código:**
- Un aviso de **reembolso o contracargo**. Sin él, una empresa podría recuperar su dinero y conservar los créditos o el plan sin que nos enteremos.
- Rutas de suscripciones, clientes o reembolsos.
- Un entorno de pruebas. La página de la API lo anuncia, pero ninguna integración muestra cómo usarlo.

## 4. Condiciones comerciales y legales

- **KunfuPay es el vendedor legal** (Merchant of Record): según sus términos, vende «en nombre y por cuenta propios» y emite la factura. Para LatAm la entidad es Kunfu Global, Inc. (Delaware, EE. UU.).
  - Tus clientes recibirían la factura de una empresa de EE. UU., no una factura electrónica tuya del SRI. **Consúltalo con tu contador** antes de ofrecerlo a empresas ecuatorianas.
  - Tú facturarías a KunfuPay por el neto.
- **SaaS:** lo publica como caso de uso, incluido B2B.
- **Ecuador:** menciona transferencias bancarias locales, y una guía suya nombra Deuna, Produbanco y Pichincha. La lista de métodos para suscripciones **no** incluye ninguno de Ecuador; quedarían tarjeta, Apple Pay, Google Pay y cripto.
- **Tu dinero:** se liquida cada semana a su billetera; de ahí se retira al banco local o se deja en USD o EUR.
- **Verificación:** puede pedir documentos de identidad, empresa, titular real y origen de fondos, y puede rechazar o limitar la cuenta.
- **Contrato de vendedor:** se entrega aparte y no es público. Los términos publicados no dicen nada de contracargos, reservas de fondos ni plazos de retención.

## 5. Cómo se construiría

Un puerto `PaymentProvider` (ya previsto en el Build Spec), con adaptador de KunfuPay, un fake y un contract test. Cambiar de pasarela no tocaría el resto. KunfuPay entraría en Plataforma › Proveedores › «Pasarela de pago», que hoy está vacío a propósito.

**Entrega 1 — Cimientos y compra de créditos de IA.** Es la de menor riesgo: no toca el acceso a la plataforma.
- `billing_orders` (negocio, RLS forzada, sin DELETE): qué se compra, importe y moneda **copiados al crear la orden**, estado y sesión del proveedor.
- Una ruta de identidad que lleva de la referencia opaca a la empresa, como `social_routes`. La empresa **nunca** sale del cuerpo del aviso.
- `POST /v1/integrations/kunfupay/webhook`: cuerpo crudo, firma en tiempo constante, límite de peticiones, idempotencia por huella del cuerpo y por orden.
- Antes de entregar nada se comprueba que referencia, sesión, importe y moneda coincidan. La página de «pago exitoso» **no** acredita: solo un aviso firmado o la consulta autenticada.
- Una tarea concilia las órdenes pendientes, por si se pierde un aviso.
- Los créditos se acreditan en la misma transacción que marca la orden como pagada, con un tipo nuevo `purchase` en `ai_ledger`.

**Entrega 2 — Planes.** Precio y periodo en `plans`, y `subscriptions` con fecha de vencimiento.
- Cambia el ADR-38: hoy, tener un plan asignado basta para no quedar en pausa. Pasaría a depender de una suscripción vigente, con días de gracia. El plan asignado a mano debe seguir funcionando para los clientes actuales.
- Se activa el botón «Elegir plan», que hoy está deshabilitado.
- Sin suscripciones por API, el plan sería **prepagado**: se avisa antes de vencer con un enlace de pago nuevo.

**Entrega 3 — Espacio extra de la biblioteca.** `storage_grants` ya reserva `origin = 'payment'`.

**Pruebas obligatorias:** A↔B por ruta, firma inválida, avisos repetidos y desordenados, importe o moneda distintos, dos avisos a la vez, aviso perdido y conciliación.

## 6. Riesgos

| Riesgo | Efecto | Qué haríamos |
|---|---|---|
| Solo EUR | El cliente ve USD y paga EUR; tu ingreso varía con el cambio | No construir planes hasta confirmar USD |
| Sin aviso de reembolso | Créditos o plan entregados y dinero devuelto | Exigirlo; mientras tanto, reversión manual del Súper Admin, auditada |
| API por aprobación | Podrían no activarla | Pedirla ya, antes de invertir en código |
| Comisión de hasta 10 % | Reduce el margen de créditos y planes | Negociar por escrito y ajustar precios |
| Empresa joven (Kunfu Global se constituyó el 2025-07-14) | Continuidad del servicio y fondos en su billetera | Retirar cada semana y mantener el puerto intercambiable |

## 7. Preguntas para KunfuPay (listas para enviar)

> Hola. Tenemos un SaaS B2B (CRM) con sede en Guayaquil, Ecuador. Queremos cobrar planes mensuales y recargas de saldo a empresas de Ecuador y LatAm mediante su API.
>
> 1. ¿La API permite crear cobros en **USD**? ¿Con qué campo?
> 2. ¿Nos pueden activar la API de **suscripciones** y enviarnos su documentación?
> 3. ¿Qué métodos funcionan para compradores de **Ecuador**, y cuáles admiten **cobro recurrente automático**?
> 4. ¿Envían un webhook de **reembolso** y de **contracargo**? ¿Cómo se llama cada evento?
> 5. ¿Hay entorno de **pruebas**? ¿Con qué dirección y claves?
> 6. ¿Cuál es la dirección correcta de la API: `api.kunfupay.com` o `shop.kunfupay.com`?
> 7. ¿Qué **comisión** total aplicaría a nuestro caso, incluidos retiro y cambio de moneda?
> 8. ¿Retienen una **reserva**? ¿Quién asume un contracargo y qué cuesta?
> 9. ¿Aceptan como vendedor a una empresa **ecuatoriana**? ¿Qué documentos piden y cuánto tarda la aprobación?
> 10. ¿Qué factura recibe un comprador empresarial de Ecuador, y puede llevar su RUC?
> 11. ¿Nos envían el contrato de vendedor (MoR) para revisarlo?

## 8. Decisiones del responsable

1. **¿Quién cobra a quién?** **DECIDIDO el 2026-12-28: Sales Smart cobra a sus empresas clientes** (planes, créditos de IA y espacio; el «Billing» del Build Spec). Que las empresas cobren a **sus** compradores desde el chat queda fuera: sería otro proyecto, con una cuenta de KunfuPay por empresa.
2. **¿Esperamos las respuestas del §7 antes de construir?** Recomendado: sí. USD y el aviso de reembolso cambian el diseño.
3. **¿Se empieza por los créditos de IA?** Recomendado: sí, por riesgo.

**No dependen de KunfuPay; se pueden definir ya:**

4. **Precio de cada plan** en USD y si habrá pago anual. Hoy los planes no tienen precio (ADR-38).
5. **Días de gracia** cuando un plan vence sin pagar. Propuesta: 3 días con aviso y después la cuenta en pausa, sin borrar nada.
6. **Paquetes de créditos de IA** (cantidad y precio), con la comisión de la pasarela ya incluida en el precio.
7. **Clientes actuales con plan asignado a mano.** Propuesta: siguen igual, sin vencimiento, hasta que el Súper Admin los pase a cobro por pasarela.

## 9. Lo que no se verificó

La API real, el tiempo y número de reintentos de los avisos, la unidad de `timestamp`, los límites de peticiones, los importes mínimos, el efecto tributario en Ecuador y la tasa de aprobación del 98,2 % que publica KunfuPay. **No se comparó con otras pasarelas.**

**Fuentes:** [API](https://kunfupay.com/en/producto/api) · [Suscripciones](https://kunfupay.com/en/producto/suscripciones) · [Tarifas](https://kunfupay.com/en/tarifas) · [FAQ](https://kunfupay.com/en/faq) · [Términos](https://kunfupay.com/en/legal/terms) · [Reembolsos](https://kunfupay.com/en/legal/refunds) · [Guía LatAm](https://kunfupay.com/blog/cobrar-en-latam-guia-completa-creadores-2026) · [Plugin de WooCommerce](https://wordpress.org/plugins/kunfupay-for-woocommerce/) · [Paquete de n8n](https://www.npmjs.com/package/n8n-nodes-kunfupay)
