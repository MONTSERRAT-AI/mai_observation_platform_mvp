# Consumo del asistente compartido

Estado: implementado y probado con datos sintéticos en PostgreSQL local aislado. No acredita consumo ni facturación real de OpenAI, Meta o n8n. El proyecto de OpenAI del piloto, los números controlados y los accesos externos siguen pendientes de identificar y autorizar.

## Qué se conserva

La migración nueva `1850600000000` añade un ledger separado de la derivación legacy. Cada solicitud real conserva tenant, negocio, cuenta, conversación, mensaje recibido, asistente/versión, trabajo, intento, motor, ejecución/padre, proveedor, request/response IDs, modelo, cantidades, fuente, fecha y snapshot de tarifa. No conserva prompts, respuestas del modelo, credenciales ni payloads privados. Los registros no admiten UPDATE; eliminar un tenant conserva el procedimiento de privacidad existente.

La migración posterior `1850700000000` conserva también el borrado existente de cuentas de usuario. Las referencias administrativas `recorded_by` de tarifas, comprobantes y repartos pasan a admitir null con `ON DELETE SET NULL`. Solo la cascada de eliminación del usuario puede desvincular ese actor: el trigger exige profundidad anidada de FK, que el actor anterior ya no exista y que todo el resto de la fila permanezca idéntico. No permite modificar importes, atribución ni actor mediante UPDATE directo, tampoco después de borrarlo. La evidencia contable permanece sin recrear usuarios ficticios. El rollback de esta migración se rechaza si ya hay actores desvinculados, porque no sería posible recuperar su referencia sin inventar datos.

`recordNativeAssistantAiUsage` acepta únicamente la identidad autorizada del trabajo y comprueba la reserva del intento/llamada/ejecución. Request y response ID reales deduplican globalmente por proveedor. Un reporte repetido desde una subejecución añade evidencia sin añadir otra llamada. Otra solicitud real de un reintento tiene otro ID y cuenta aunque comparta trabajo o índice de llamada. Un reporte contradictorio se rechaza; no reatribuye ni sustituye silenciosamente la medición original.

El periodo contable y la fecha usada para elegir tarifa se fijan al `claimed_at` de la reserva MAI de esa petición. La fecha declarada por n8n se guarda como evidencia en el snapshot, pero no puede mover un consumo a otro mes ni cambiar la tarifa aplicable. Así un callback tardío o un reloj del motor incorrecto no reescriben la atribución temporal.

Sin ID real no se fabrica uno: se registra un diagnóstico operativo y la reserva sigue sin confirmar. Sin cantidades reportadas, los tokens y el costo son desconocidos. Las reservas de límites no se presentan como consumo facturado. Los límites se reservan antes de llamar al modelo; registrar consumo tardío no autoriza nuevos envíos y sigue permitido tras apagar el asistente.

## Integración con Costos

Se reutilizan `/costos-ia`, la vista por negocio, gráficos, comparación e informes. Las filas del piloto se atribuyen por su ledger; no se crea un workflow propietario para el motor compartido. Los importes del piloto usan su snapshot guardado, mientras el cálculo legacy conserva su contrato anterior.

Sin una cuenta piloto configurada ni evidencia nativa, no se añade la sección del piloto ni su administración a una vista legacy. Una reserva no confirmada vuelve parciales también los totales del negocio/workflow y deja las llamadas totales desconocidas en los informes; los request IDs ya medidos siguen contándose por separado como `llamadas_con_id`.

Una ejecución legacy se excluye de la suma únicamente cuando existe evidencia exacta de tenant + conexión n8n + execution ID en el ledger nativo. Configura `NATIVE_ASSISTANT_N8N_CONNECTION_ID` si la misma instancia del motor se ingesta mediante una conexión existente. Sin esa asociación no se puede acreditar deduplicación con una derivación legacy: no adivinar por nombre del workflow ni por su dueño. Antes de activar un motor que ya se ingesta, comprobar este mapeo.

Los tokens del piloto no participan en el reparto implícito legacy de la factura compartida de OpenAI. El bloque «Asistente compartido · piloto» separa IA estimada, comprobantes conciliados, mensajes entregados/gratuitos/desconocidos, ejecución operativa y costo compartido asignado. Las monedas se muestran por separado. No se suman estimación y comprobante del mismo mensaje en el apartado pendiente. Una regla mensual que solo solape una vista semanal se muestra, pero no se prorratea ni entra como costo semanal.

La trazabilidad expandible muestra hasta 50 solicitudes del periodo: mensaje → trabajo/intento → ejecución → respuesta → consumo/tarifa. No contiene texto privado ni claves. `listNativeAssistantJobUsage(tenantId, clientId, jobId)` permite la misma lectura en otros consumidores con autorización previa de analytics. La agencia ve el conjunto; un rol con `analytics.view` solo ve su negocio. Las acciones administrativas exigen agencia incluso si se invocan directamente.

## IA: cantidades y tarifa

El workflow envía el modelo y tier realmente devueltos, input/output, caché leída, caché escrita y razonamiento cuando el proveedor los suministra. El razonamiento ya está incluido en salida; no se suma dos veces. Caché escrita se conserva en el snapshot y, si tiene cantidad positiva sin tarifa admitida, el costo queda desconocido.

Se reutiliza el catálogo cerrado de `llmPricing.ts`, sin añadir tasas inventadas. Su fecha de comprobación queda guardada; no se pretende que sea una fecha efectiva publicada. No se aplica antes de esa fecha, a un modelo desconocido, a otro tier, a contexto largo o a conceptos sin tarifa. Sin desglose de caché leída se estima toda la entrada a precio sin caché y se marca que el desglose falta. Es una estimación a lista; no acredita factura, descuentos contractuales ni consumos fuera de este flujo.

El flujo usa el endpoint global de OpenAI. No cambiarlo a endpoints regionales, FedRAMP u otras modalidades de precio sin ampliar el contrato y la tarifa. La factura organizacional existente sigue siendo informativa y separada. Las líneas conciliadas por solicitud pueden registrarse cuando la fuente permita identificarlas; no se atribuye una factura agregada a solicitudes por adivinación.

## WhatsApp: uso, estimación y conciliación

El registro de entrega distingue accepted/sent/delivered/read/failed/unknown, categoría, mercado, condición de cobro y fuente. Un webhook o un envío aceptado no demuestra un cargo. Los servicios gratuitos solo se afirman con evidencia del proveedor o de la política aplicada por el guard de ventana; las futuras plantillas no heredan esa gratuidad.

Una estimación monetaria requiere entrega, condición billable confirmada, categoría, mercado y exactamente una tarifa administrativa verificada aplicable a la fecha. El repositorio no incluye tarifas Meta de ejemplo. El operador debe verificar también que no falten reglas de volumen, autenticación internacional, modalidad o tratamiento fiscal para esa tarifa simple. Si hacen falta dimensiones que este piloto no registra, no introducir una tarifa genérica: conservar desconocido y conciliar con la fuente real. La vigencia de tarifa se compara por fecha UTC del evento.

`registerNativeAssistantMetaTariff` conserva mercado/categoría, moneda, importe, versión, vigencia, fuente y actor; rechaza ventanas solapadas. No reinterpreta entregas históricas al registrar una tarifa después. Un evento repetido es idempotente; evidencia de cobro nueva puede agregarse sin editar la anterior. `reconcileNativeAssistantCharge` asocia una línea única del proveedor con un mensaje Meta o consumo IA del mismo tenant/negocio/cuenta. El comprobante no convierte una estimación en cargo directo inventado.

## n8n, infraestructura y quién paga

Los contadores de ejecución y subejecución son operación, no factura. `allocateNativeAssistantSharedCost` recibe un fondo real documentado, moneda, intervalo, recurso, versión/descripción y pesos explícitos por negocio. Su suma no puede superar 1. La fracción restante queda sin asignar. El mismo fondo no puede volver a repartirse con una versión o ventana solapada. La regla queda visible; no se reparte por número de clientes ni por tokens automáticamente.

Los intentos de despacho HTTP aparecen aparte como diagnóstico de transporte. No acreditan que n8n haya ejecutado nada. Una generación, reporte de uso y callback con el mismo execution ID acreditado cuentan una sola ejecución; un fallo de despacho no se transforma en un fallo monetario n8n.

Propuesta por validar con el alta real: el negocio paga Meta desde su propia cuenta de pago; MAI opera el proyecto/credencial del modelo y la instancia n8n. Todavía no se acreditó esa modalidad del piloto. No se presupone línea de crédito de MAI, condición de partner ni acceso a factura detallada. El precio comercial del plan MAI aparece separado y sin configurar; no se crea cobro automático.

## Registro administrativo

En Costos de la agencia, abre «Administración del consumo · solo agencia». Pega un registro con la fuente verificada, confirma moneda/fecha/reparto y guarda. Nunca pegues claves, tokens ni payloads de conversaciones. Estos son formatos de contrato con marcadores, no datos reales ni precios recomendados:

```json
{"kind":"meta_tariff","version":"VERSION_VERIFICADA","recipientMarket":"MERCADO_META","category":"utility","currency":"USD","amount":"IMPORTE_DECIMAL","effectiveFrom":"AAAA-MM-DD","effectiveTo":"AAAA-MM-DD","sourceRef":"FUENTE_OFICIAL_VERIFICADA"}
```

`category` admite utility/marketing/authentication; servicio gratuito se registra por la política probada, no mediante una tarifa inventada.

```json
{"kind":"charge","clientId":"UUID_NEGOCIO","channelAccountId":"UUID_CUENTA","provider":"meta","messageId":"UUID_MENSAJE","providerLineId":"LINEA_UNICA_PROVEEDOR","sourceRef":"COMPROBANTE","currency":"COP","amount":"IMPORTE_DECIMAL","occurredAt":"FECHA_ISO_UTC"}
```

Para OpenAI usa `provider: "openai"` y `usageId` en lugar de `messageId`. No hay sincronización automática de facturas Meta en este piloto; el acceso a esa fuente es una dependencia externa pendiente.

```json
{"kind":"shared_allocation","poolKey":"FONDO_UNICO","ruleVersion":"VERSION_APROBADA","description":"BASE_DOCUMENTADA_DEL_REPARTO","resource":"n8n","fromDay":"AAAA-MM-DD","toDay":"AAAA-MM-DD","currency":"USD","poolAmount":"IMPORTE_DECIMAL","shares":[{"clientId":"UUID_NEGOCIO","weight":"PESO_DECIMAL"}]}
```

`resource` admite n8n/infrastructure. Los importes y pesos usan decimal de API con punto, sin símbolos ni separadores locales. Tenant y actor se fijan desde la sesión, nunca desde el JSON. Los datos inválidos, cruces de cuenta/negocio, tarifas solapadas y fondos ya asignados se rechazan sin modificar registros anteriores.

## Evidencia local y límites externos

- `test/unit/nativeAssistantCosts.test.ts`: tarifas/caché/razonamiento, datos desconocidos, snapshot independiente del catálogo vigente, reservas, reparto legacy e informes.
- `test/integration/nativeAssistantUsage.test.ts`: PostgreSQL real descartable; deduplicación padre/hijo, dos solicitudes distintas, intento adicional, aislamiento, cambio de propietario sin reatribución, supresión de duplicación legacy, Meta gratis/desconocido/estimado/conciliado, monedas separadas y reparto explícito.
- `test/integration/nativeAssistantCostAccess.test.ts`: sesión/roles reales con fronteras Next simuladas; cliente no administra costos ni abre Costos ajenos por URL, y la agencia registra solo dentro de su tenant.
- La suite legacy `aiCosts.test.ts` sigue pasando en la misma base. No se leyó ni modificó Gallery para validar estas pruebas.
- Pendiente: llamada real al modelo del proyecto autorizado; comprobación de tokens/tier/IDs reales; número Meta y destinatarios controlados; facturación/rate card aplicable; ejecución n8n real e identificación de la instancia/conexión; fuente de conciliación y modalidad de pago. No presentar la prueba sintética como factura real.

## Fuentes oficiales revisadas

- [Meta: precios de WhatsApp Business Platform](https://whatsappbusiness.com/products/platform-pricing/): cobro por entrega según mercado y categoría, servicio gratuito y supuestos de gratuidad. El recurso detallado de pricing de developers.facebook.com requirió sesión durante esta revisión; la tarifa concreta del piloto debe verificarse en la cuenta autorizada.
- [OpenAI: referencia de Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) y [precios](https://developers.openai.com/api/docs/pricing): cantidades de caché/razonamiento, tier realmente servido y modalidades de precio. Se aplicó la skill OpenAI Docs para esta verificación; no se pidió ni utilizó una clave real.
- [n8n: usage insights](https://docs.n8n.io/administer/observe-and-log/track-usage-with-insights/): distinguir ejecución de producción, manual y subworkflow; sus contadores no prueban importes monetarios de una factura.

Revisión de fuentes: 20 de noviembre de 2026. Los snapshots existentes guardan su propia fecha y no se actualizan por volver a abrir el dashboard.
