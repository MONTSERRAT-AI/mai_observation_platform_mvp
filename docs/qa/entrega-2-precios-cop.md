# Entrega 2 — Entrada de precios COP en Productos

Cambio independiente de Mensajes. No incluye escrituras de datos existentes ni cambios de esquema.

## Formulario humano y contrato de APIs

Se revisaron `chargeDraft.parseAmount`, `chargeDraft.amountInput`, el validador de inversión de campañas, `priceLabelCOP` y `normalizeProductPrice`. Se reutilizan el parser de cobros/inversión y el formato de entrada existente. Antes de parsear la entrada humana se valida estrictamente la agrupación colombiana; los otros formularios mantienen sus reglas actuales.

| Entrada del formulario | Interpretación |
| --- | --- |
| `12000`, `12.000`, `$12.000`, `$ 12.000` | 12.000 COP |
| `12.000,50` | 12.000,50 COP |
| `12,5` | 12,50 COP |
| `12.50`, `12,000`, `12.34,50`, `1,000.50` | Rechazo con ejemplos válidos |
| Vacío, cero, negativos o más de 99.999.999,99 | Rechazo con explicación |

El formulario muestra «Precio que se guardará: … COP». Sus resúmenes usan la misma interpretación. Los valores existentes se convierten a entrada humana con `amountInput`, preservando el importe, incluidos los centavos.

El formulario identifica explícitamente su formato mediante `priceFormat: "cop"`. Cliente y servidor llaman al mismo validador localizado. Los consumidores que no envían ese identificador conservan `normalizeProductPrice`: números y cadenas decimales siguen significando lo mismo (`"12000.50"` = 12000,5; `"12.000"` = 12 en ese contrato de máquina). Las rutas de API y los registros existentes no se reinterpretan.

## Validación

- `catalogCopInput.test.ts`: tres pruebas por tablas de casos para formatos humanos, errores, rangos, API decimal, edición de valores guardados y formato mostrado.
- `catalogCopActions.test.ts`: tres pruebas de las acciones reales de creación/edición con autorización y repositorio simulados. Verifican el importe enviado a persistencia, ausencia de escritura ante errores y compatibilidad de llamadas anteriores/ediciones sin precio.
- Suite unitaria conjunta: **1.834/1.834**; autenticación **63/63**; tipos, ESLint y compilación web aprobados.
- La integración real de Productos se intentó contra la base local configurada, pero no respondió (`ECONNREFUSED 127.0.0.1:5599`). Queda pendiente verificar persistencia/lectura real cuando esa base esté disponible. No se ejecutaron migraciones ni escrituras en producción.
