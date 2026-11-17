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

## Validación de cierre

- En la validación de cierre se repitieron **41/41 pruebas relevantes**, incluidas las seis nuevas de COP. `catalogCopInput.test.ts` prueba formatos, errores, rangos, API decimal y edición de valores guardados; `catalogCopActions.test.ts` ejecuta las acciones reales con autorización y repositorio simulados, verificando los importes, el rechazo sin escritura y las ediciones sin precio.
- La revisión independiente comunicada desde BGTR no identificó regresiones bloqueantes en COP y comprobó la ida/vuelta de 10.000 importes preservando centavos.
- Se añadieron dos pruebas de PostgreSQL en `test/integration/catalogCopInput.test.ts` para persistencia/lectura de los tres formatos humanos, centavos y compatibilidad de precios anteriores. **Aprobadas contra PostgreSQL 18.1 real:** ambas pasaron dentro de las **19/19 integraciones seleccionadas**, en un cluster nuevo local y descartable autorizado por el usuario.
- La suite unitaria completa **1.834/1.834**, autenticación **63/63**, tipos, ESLint y compilación web corresponden a la validación anterior documentada; no equivalen a una integración real aprobada.
- El [informe de cierre](cierre-integracion-mensajes-cop.md) registra identidad local comprobada antes de migrar, comandos y evidencia de las 19 integraciones aprobadas. Se aplicaron 90 migraciones únicamente al cluster descartable; después se detuvo y se eliminaron sus datos y credenciales. No se cambió `.env`, no se tocó otra base ni se escribió en producción. El antiguo fallo de conexión a 5599 quedó resuelto mediante ese entorno autorizado.
