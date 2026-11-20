# Coincidencia de respuestas en Gallery · 22 de octubre al 20 de noviembre de 2026

**Estado: pendiente de lectura de datos reales.** La pantalla mostró 1.162 turnos reconstruidos, 100 % de coincidencia de conversación, 99 % de mensaje del cliente y 84 % de respuesta del bot en «Gallery - Visto y escribiendo». El umbral es 95 % y la interfaz indicó que faltaba revisión manual. Esas cifras están redondeadas. Faltan el numerador, el denominador y la muestra real. Se han examinado **cero casos reales**. Siguen sin cuantificar las causas verificadas y los casos indeterminados.

El 84 % mide **respuestas con coincidencia en el registro**. Q1 divide los pares de respuesta aceptados por los turnos con `ai_response IS NOT NULL`. Para saber el número de turnos sin pareja se restan esos dos conteos exactos. Multiplicar 1.162 por 16 % usaría otro denominador y un porcentaje redondeado. La tasa de atención o entrega al destinatario requiere evidencia independiente.

La unidad es el workflow asociado al negocio en ese periodo. Un mismo workflow puede recibir mensajes de varias líneas. Q1 carece de filtro por número receptor, por lo que el indicador y la muestra abarcan el workflow completo. Declarar una línea en Canales tampoco identifica los turnos históricos de esa línea.

## Cómo repetir la consulta

Hace falta acceso SELECT a la base que alimenta el dashboard o a una copia verificable del periodo, Python 3 y `psql` en el `PATH`. En el entorno de revisión, la conexión configurada en el checkout local rechazó la conexión y no se identificó acceso a la base de Gallery. Las pruebas sintéticas sirvieron para comprobar el SQL.

Desde la raíz del repositorio, usar el perfil libpq de lectura autorizado por la agencia. También sirven las variables habituales de libpq. `TENANT_ID` y `CLIENT_ID` son los identificadores del tenant y del negocio que se van a consultar. El comando comprueba su correspondencia y exige que el nombre de workflow resuelva a un solo identificador con asignación inequívoca. Los secretos de conexión se leen del entorno o del perfil.

```bash
PGSERVICE=lectura_mai python3 docs/value-dashboard/diagnosticar-coincidencia.py \
  --tenant "$TENANT_ID" --client "$CLIENT_ID" \
  --workflow 'Gallery - Visto y escribiendo' \
  --desde 2026-10-22 --hasta 2026-11-20
```

El ejecutor abre una única instantánea `REPEATABLE READ READ ONLY`, aplica un límite de 60 segundos por consulta y termina con `ROLLBACK`. Obtiene la zona de la primera sede por `created_at, id`, con respaldo `America/Bogota`. El intervalo empieza a medianoche local el 22/10 y termina a medianoche local el **21/11, exclusiva**. Para Bogotá, esto equivale a `2026-10-22 05:00Z` hasta `2026-11-21 05:00Z`. Guarda el instante de lectura. El último día pudo seguir recibiendo turnos después de la captura y una ingesta posterior también podría cambiar el recuento.

Las cuatro consultas se extraen de `consultas.sql` y se comparan con sus versiones ejecutadas en `src/db/repositories/valueDashboardSql.ts` antes de conectar. Q0 cuenta las conversaciones del cliente y las excluidas por asignación ambigua, en todo el historial. Q1 entrega el denominador y numerador exactos en el periodo. Q1b informa de ejecuciones sin turnos, por lo que puede devolver cero filas cuando ya hay turnos. Q9 calcula las proporciones y el estado de todos los workflows antes de mostrar el workflow seleccionado y la puerta automática del cliente. Conserva los 50 turnos mínimos y el umbral 0,95 de v3.1. La consulta de revisiones devuelve el número de revisiones y el estado y versión de la última.

**Validación local.** En PostgreSQL 18, un escenario ficticio incluyó 11 turnos dentro del periodo, 10 con respuesta en ejecución, 2 emparejados y 8 sin pareja. Un control emparejó el registro del acuse correcto y el otro eligió un mensaje distinto. Al omitir el nodo de envío, ambos devolvieron corroboración desconocida. Se comprobaron los 8 hallazgos previstos y la exclusión de un turno exactamente a medianoche local del 21/11.

## Qué comprueba la muestra

El ejecutor reutiliza las tablas intermedias de Q1. Para cada turno con respuesta busca mensajes `bot` de su conversación entre **2 minutos antes y 30 minutos después** del inicio de ejecución. Cada lado elige su candidato más próximo por diferencia absoluta de tiempo, con los desempates de Q1. Solo entra en el numerador una pareja que se elige mutuamente. Q1 no compara el texto ni exige acuse del proveedor. Para los controles, `acuse_corrobora_pareja` coteja el único registro del acuse con el mensaje que eligió Q1. `true` confirma que son el mismo registro. `false` identifica una pareja temporal cruzada. `NULL` significa que faltan un acuse y un registro inequívocos, o que el turno carece de pareja.

El orden de muestreo es `md5('contraste-respuestas-v1|' || turn_id), turn_id` dentro de cada grupo. Se seleccionan hasta **30 turnos sin pareja y 5 controles positivos**, después de calcular los emparejamientos del periodo entero. Con la misma instantánea y los mismos IDs se obtienen los mismos casos. La salida usa ordinales por grupo. Los IDs, cuerpos, receptores, payloads y credenciales quedan fuera de la salida.

| Etapa o indicio | Evidencia que se puede verificar |
| --- | --- |
| Generación | `ai_response` tiene un valor mapeado en el turno de ejecución. Para comparar con los 1.162 turnos, consultar `denominador_bot`. |
| Derivación humana | El historial indica el modo al inicio, transiciones a `pending`/`human` durante la ventana y mensajes del equipo. Para atribuir la supresión a esa decisión hace falta la traza de la salida terminal exclusiva de derivación. |
| Otro mensaje | Se comprueba si hubo un turno posterior de la misma conversación con entrada emparejada. Para atribuir una supresión hace falta la salida terminal que ejecutó precisamente esa decisión. |
| Envío | El acuse del proveedor en la salida de éxito del nodo de envío confirma que Meta aceptó una solicitud. La entrega y lectura tienen estados propios. Un `success` de la ejecución completa es insuficiente. |
| Registro | Un acuse y un intento fallido documentado de registrar esa respuesta permiten localizar un fallo del registro. Si falta el ID externo en el mensaje guardado, sigue siendo posible que el texto se haya registrado sin ese ID. Un timeout también puede ocurrir tras la escritura. |
| Identidad | Si un acuse aparece en un único registro de bot bajo otra clave de conversación del mismo workflow, se puede verificar la discrepancia de claves. La ausencia de conversación con la clave del turno solo verifica que Q1 no pudo enlazarla. |
| Hora | Un acuse registrado en la conversación esperada y fuera de ventana verifica la discrepancia temporal para ese mensaje. Distinguir desfase de relojes, espera del workflow y demora de registro requiere cotejar los tiempos de esos pasos. Un bot cercano sin acuse común es solo un indicio. |
| Competencia en ráfaga | Si un turno sin pareja tenía candidato en Q1, el candidato preferido eligió otro turno como más próximo. Esto verifica el motivo matemático de la exclusión. Queda por identificar de quién era realmente la respuesta. |

Cuando se conozca la semántica de los nodos para **la versión ejecutada durante el periodo**, se puede repetir el comando añadiendo uno o más argumentos. `--send-node` identifica el nodo que devuelve el acuse real de envío de texto a Meta. Se leen las salidas de éxito con `data.main[*][*].json.messages[*].id` y se cotejan internamente los identificadores `wamid.*` con `handoff_messages.external_message_id` del bot en el mismo tenant y workflow. `--log-node` corresponde a la operación de registro de esa salida en la plataforma. `--human-stop` y `--superseded-stop` deben ser nodos terminales exclusivos de esas dos decisiones, nunca un `Switch`, un nodo común a varias ramas ni un nodo de envío. Si el nombre, formato, versión o exclusividad no están confirmados, omitir el argumento. Un acuse ausente en esta proyección significa **envío desconocido**. Si cambiaron los nodos o su significado durante el periodo, confirmar la versión de cada caso antes de atribuir una causa.

Para comunicar el resultado, informar los conteos de Q1, el porcentaje exacto, el estado Q9 y cuántas revisiones figuran. Para cada grupo, contar una sola vez cada `hallazgo`: `total_hallazgo` se repite en los casos del mismo grupo. Indicar el tamaño de la muestra, los casos con traza, los hallazgos verificados en el registro o en una decisión terminal y los casos indeterminados. Los indicadores secundarios pueden coincidir entre sí, por lo que no se suman. Los casos seleccionados y los controles tampoco permiten extrapolar una tasa de envío a todo el negocio.

## Corrección según el hallazgo

Si el mismo acuse verifica una clave distinta, corregir el origen de esa clave en un cambio posterior. Si se verifican fallos de registro después de un acuse, la corrección es registrar el resultado con una clave idempotente del proveedor y hacer observable el fallo de registro. Si predominan las parejas disputadas, evaluar correlación por un identificador estable de turno y respuesta con controles reales. Las decisiones verificadas de derivación o supresión deberían conservar su motivo junto al turno. Mientras falte la muestra real, queda pendiente elegir entre estas correcciones. Una intervención futura sobre un workflow requiere su propia autorización.

El diagnóstico conserva la metodología, el umbral y el procedimiento independiente de revisión manual. [Procedimiento de revisión manual](REVISION-MANUAL.md)
