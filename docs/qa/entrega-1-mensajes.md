# Entrega 1 — Mensajes confiables y claros

Base: `ab1cf8c`. Rama: `codex/mensajes-confiables-cop`. La restauración visual final está en `a0d397e`.

## Diseño final vigente

**Se conserva la apariencia original solicitada por el usuario:** Escalado con reloj, persona y asistente como iconos con conteos, y Todas, en una fila. También se restauraron tamaños y espaciados de los botones de acción del hilo. Los controles mantienen nombres accesibles, conteos completos, foco y selección.

La compactación, las cuatro etiquetas visibles y la alternativa Prioridad fueron descartadas por decisión explícita del usuario. No forman parte del resultado actual. El nombre accesible y los vacíos de búsqueda siguen usando Pendientes; la etiqueta visual restaurada es Escalado.

Capturas **del resultado final**, con datos sintéticos:

- [Móvil, 360×800](entrega-1/mensajes-360-original-restaurado.jpg).
- [Escritorio, 1440×900](entrega-1/mensajes-1440-original-restaurado.jpg).

## Comportamiento conservado

- Cada intento conserva una copia del texto en `sessionStorage`, separada del borrador por negocio y conversación. Un rechazo permite recuperar el texto; si ya se escribió algo, se añade al final sin sobrescribirlo. La recuperación también aparece si cambió el modo y el editor quedó bloqueado.
- Mientras se conoce el resultado se puede redactar, pero no iniciar un segundo envío desde ese editor. Los mensajes persistidos conservan su identificador y el reintento existente.
- Una excepción o una espera superior a 20 segundos se presenta como resultado desconocido: el texto queda disponible para copiar y se pide revisar el hilo antes de volver a enviarlo. No hay reenvío automático ni conciliación heurística por texto. Tras recargar, un intento en curso se considera desconocido.
- Una fila del servidor estancada en `sending` pasa visualmente a Envío sin confirmar a los 20 segundos, incluso sin conexión. Esto no modifica su estado en la base ni ofrece un envío nuevo.
- La búsqueda con resultados fuera de la pestaña muestra Sin coincidencias en Pendientes, el número de resultados y Ver resultados en todas. Conserva búsqueda y flujo activo. Bandeja vacía, búsqueda sin resultados y pestaña vacía siguen diferenciadas. La ayuda especifica contacto y último mensaje; no promete historial completo.
- Un fallo periódico del hilo conserva mensajes y borradores, presenta un aviso estable con Reintentar y recupera el estado normal cuando vuelve la consulta. El reintento de mensajes también captura excepciones y limpia su estado transitorio.

## Validación de cierre

En la validación final autorizada se repitieron **41/41 pruebas relevantes**: 35 de Mensajes y 6 nuevas de COP. Hay 14 pruebas interactivas en `inboxReliability.test.ts`, incluidas recuperación, aislamiento, resultado desconocido, recarga, límite de espera, búsqueda/flujo, actualización y teclado. La revisión independiente comunicada desde BGTR no identificó regresiones bloqueantes en el diff `ab1cf8c..a0d397e`; también comprobó manualmente búsqueda, recuperación de rechazo junto a texto posterior y resultado desconocido con solo Copiar texto, sin reenvío.

En `a0d397e` quedaron aprobados tipos web, ESLint de los archivos modificados, compilación web y `git diff --check`. La suite unitaria completa **1.834/1.834** y autenticación **63/63** corresponden a la validación inicial anterior a los ajustes visuales; no sustituyen una nueva integración contra PostgreSQL.

**Integración aprobada: 19/19 pruebas seleccionadas**, incluidas las dos de persistencia/lectura COP, en PostgreSQL 18.1 local y descartable. El usuario autorizó preparar ese entorno y aplicar migraciones solo allí: se verificó su identidad vacía en loopback antes de aplicar las 90 migraciones de la rama. No hicieron falta correcciones de producto ni de esquema. El cluster quedó detenido, su puerto cerrado y todos sus datos y credenciales eliminados.

El [informe de cierre](cierre-integracion-mensajes-cop.md) registra identidad, comandos, resultados y limpieza, y enlaza la evidencia TAP/JSON sin secretos. El fallo previo de conexión a 5599 queda como antecedente resuelto, no como limitación actual de estas 19 pruebas. No se afirma haber repetido toda la suite de integración del repositorio.

## Revisión visual reproducible

Ejecutar `node test/ui/inbox/serve.mjs` y abrir `http://127.0.0.1:4601/`.

Este entorno compila los componentes y estilos reales, usa Geist local y sustituye navegación, consultas y acciones por datos sintéticos. No carga `.env`, no conecta a la base y no puede enviar mensajes. No replica el marco global de navegación ni una sesión autenticada completa.

- Lista: `/`.
- Hilo: `/?thread=1`.
- Consulta periódica fallida: `/?thread=1&stale=1`.
- Resultado de envío desconocido: `/?thread=1&outcome=unknown`.
- El envío normal de este entorno se rechaza deliberadamente para comprobar recuperación.

La restauración final se revisó a 360×800 y 1440×900, incluyendo el caso Miguel y Ver resultados en todas sin perder consulta ni flujo. Las versiones anteriores también se inspeccionaron a 768×900. Se comprobó foco con Tab, selección y envío con Enter, Shift+Enter y altura de borradores recuperados. Las pruebas automatizadas cubren Enter táctil; no se probó un teclado físico móvil ni un lector de pantalla real.

## Límites

La persistencia tiene alcance de pestaña: si `sessionStorage` está restringido o lleno, se conserva en memoria mientras viva la pestaña. Un resultado desconocido requiere revisión humana. Solo se migró el cluster temporal autorizado; no se desplegó ni modificó producción. `.claude/`, sus worktrees, `.design-preview/` y `AUDITORIA-DATOS-GALLERY.md` permanecen intactos.

## Historial visual — descartado, solo referencia

Las siguientes capturas documentan revisiones anteriores y **no describen la interfaz actual**:

| Revisión anterior | Capturas |
| --- | --- |
| Cuatro etiquetas visibles | [Móvil](entrega-1/mensajes-360.jpg), [búsqueda/teclado](entrega-1/busqueda-360-teclado.jpg), [tamaño intermedio](entrega-1/mensajes-768.jpg) |
| Recuperación y conexión, antes de restaurar botones | [Escritorio](entrega-1/hilo-1440-recuperacion.jpg), [móvil](entrega-1/hilo-360-recuperacion.jpg), [borrador recuperado](entrega-1/hilo-360-borrador.jpg), [resultado desconocido](entrega-1/hilo-360-resultado-desconocido.jpg) |
| Botones compactos, `8d56356` | [Móvil](entrega-1/mensajes-360-compacto.jpg), [escritorio](entrega-1/mensajes-1440-compacto.jpg) |
| Prioridad, `bf86396` | [Móvil](entrega-1/mensajes-360-prioridad.jpg), [teclado](entrega-1/mensajes-360-prioridad-teclado.jpg), [768 px](entrega-1/mensajes-768-prioridad.jpg), [escritorio](entrega-1/mensajes-1440-prioridad.jpg) |

La decisión posterior en `a0d397e` sustituye esos diseños por los controles originales indicados al principio.
