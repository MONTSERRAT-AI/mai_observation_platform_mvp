# 5. Retirar la conexión de n8n Cloud en MAI

El operador canceló la renovación del plan y guardó una copia privada de los flujos. La cancelación de la factura y el retiro de la conexión en MAI son operaciones distintas. Publicar el código no pulsa el botón. El historial se conserva.

## Antes del retiro

1. Ensayar primero en staging con datos ficticios, sin activar la copia de la conexión real ni permitir salidas externas. Usar una instancia simulada con dominio dedicado de n8n Cloud. Comprobar los permisos del operador y el aislamiento entre cuentas.
2. Con el operador disponible, verificar en producción la entrada de mensajes en MAI, la conexión directa de WhatsApp, el estado del vigía, los hilos enlazados y el modo de atención. Comparar los conteos de conversaciones, citas, mensajes y ejecuciones por negocio antes y después. Registrar la hora de corte para distinguir altas nuevas.
3. Inventariar las salidas de la instancia y los trabajos pendientes. Verificar con el operador que ningún negocio de la cuenta necesite aún la instancia para tareas externas. MAI solo conoce sus propias conexiones. Si una regla habilitada aún necesita el destino externo, migrarla por separado. Si hay entregas pendientes o en curso, revisarlas y esperar a que terminen. No forzar reenvíos.
4. Pedir autorización para el retiro efectivo. Mantener intactos la URL general, los campos de Meta, el desvío del número y los flujos de WhatsApp. No editar secretos ni revocar permisos.

## Retiro desde MAI

Entrar como propietario o administrador de la cuenta. En **Ajustes → Conexiones de n8n** (`/settings/connections`), localizar la instancia, pulsar **Retirar de MAI** y leer la confirmación. Afecta a todos los negocios de esa cuenta que usan esa misma instancia, identificada por el dominio completo. Un dominio compartido o una instalación propia requiere revisión aparte.

MAI detiene la sincronización, pausa los destinos y deshabilita las salidas antiguas del Inbox en una sola transacción. Se rechazan las solicitudes de máquina de la conexión inactiva, sin borrar ni revocar sus credenciales. No se eliminan flujos registrados, mensajes, clientes, citas, estadísticas ni identificadores históricos. La regla de WhatsApp directa sigue habilitada. Las solicitudes que ya salieron antes del corte pueden terminar.

## Comprobaciones

- Confirmar los conteos de destinos y salidas pausadas. Revisar que no haya nuevas llamadas a esa instancia tras finalizar el ciclo en curso.
- Tras más de diez minutos, verificar que la salud de MAI sigue en verde, que el vigía sigue activo y que una conexión activa realmente atrasada sigue provocando alerta en el ensayo aislado.
- Verificar con un chat de prueba la recepción, una respuesta del asistente, la toma humana, el envío desde un hilo anterior y la devolución al asistente. Si el hilo no se puede enlazar, detener el envío y mostrar el motivo.
- Verificar reserva, cambio, cancelación y el primer recordatorio natural con sus botones. Una sola entrega por cita y ningún reenvío de un resultado incierto.
- Comparar los datos anteriores al corte y las comprobaciones de dueño del hilo y del tablero. Usar solo totales, tiempos y estados en producción. Revisar el vigía también cuando termine el periodo pagado.

## Si ocurre un incidente

Mantener la entrada en MAI. Si la conexión de WhatsApp está sana, pasar la conversación a una persona en MAI. Si falló la entrada, revisar el vigía y escalar al operador. No confiar en una instancia cancelada como alternativa. Una reversión de código no cambia los interruptores guardados. Reactivar una conexión devolvería el acceso a las credenciales que sigan vigentes y reanudaría las consultas, dejando pausadas las salidas. Requiere decisión expresa del operador y verificar que el proveedor siga disponible.
