# Pipeline: implementación y nomenclatura

La interfaz conserva la composición del HTML de referencia: cuatro tarjetas, Embudo y Recorrido, distribución actual separada, conversión por origen, inversión publicitaria y listado. La paleta usa los cinco colores de `PALS.a`; los tamaños, espacios y comportamiento adaptable siguen la referencia.

## Cambio posterior solicitado por el usuario

Después de revisar la captura del embudo, el usuario indicó: «en todo esto cambia ventas por leads». Esta instrucción posterior autoriza una diferencia intencional frente a los textos del HTML original.

Pipeline usa **leads** en los títulos, métricas, leyendas, descripciones, filtros, listado, estados vacíos y de error, carga, publicidad y nombres accesibles. La concordancia pasa a masculino: «iniciados», «abiertos o ganados», «estancados», «Ver los…». El detalle del lead y sus errores siguen la misma terminología.

Cada lead representa la oportunidad que ya existe en el modelo. Las rutas, claves, contratos de API y reglas de negocio permanecen intactos. El módulo financiero **Ventas** conserva su nombre y su navegación.

La publicidad muestra «Por lead iniciado» y «Por lead que llegó a pago». El segundo cálculo divide la inversión entre las oportunidades de anuncios que llegaron a pago; sigue usando el denominador existente. Los datos de ejemplo mantienen 300.000 COP, 96 leads iniciados y 10 que llegaron a pago: 30.000 COP por lead que llegó a pago.

## Fuentes y estados

La cohorte contiene los leads iniciados en el periodo y su avance hasta el corte. La distribución actual cuenta por separado los leads abiertos o ganados en cada etapa.

Los estancados requieren más de 48 horas en la etapa actual, respaldadas por su última transición real. Una fecha de backfill basada en la llegada del contacto carece de esa evidencia; se muestra la falta de fecha fiable.

La inversión publicitaria requiere una fuente persistente por negocio y periodo. La interfaz real conserva el bloque y explica esta dependencia. La calculadora con cifras fijas está limitada al entorno local de QA autorizado.

Un fallo de consulta devuelve datos desconocidos (`summary`, `cohort` y `pagination` nulos), conserva los bloques con «—» y ofrece reintentar. La carga real usa Suspense después de comprobar el acceso. Los datos históricos anteriores al seguimiento de cobros se identifican como parciales.

Los importes requieren `analytics.view`; los importes de cada lead y del detalle requieren también `payments.view`. Una reducción de permisos de QA solo puede ocultar importes.

## Validación

Las pruebas cubren la nomenclatura visible y accesible, las bases del porcentaje, Embudo y Recorrido, filtros y enlaces, COP en la calculadora, errores de lectura y recuperación, permisos de lista y detalle, y el cálculo de estancamiento con reingresos y backfill. Las integraciones utilizan la base local descartable autorizada.

Las capturas y comparaciones generales se guardan en `capturas/` y `comparaciones/` de este directorio. Las capturas finales deben reflejar la nueva nomenclatura; el HTML original conserva sus textos históricos.
