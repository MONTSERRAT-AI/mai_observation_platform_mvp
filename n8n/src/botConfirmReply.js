// «Texto de confirmación» — la respuesta al tocar «Confirmo» (la cita quedó confirmada, o ya lo
// estaba). El toque abrió la ventana de 24 h, así que va como texto normal, sin plantilla.
const appt = ($('Confirmar cita (recordatorio)').first().json.body || {}).appointment || {};
const name = String((appt.contact && appt.contact.name) || '').trim().split(/\s+/)[0];
const time = String(appt.start_label || '').trim();
// «3:00 p. m.» ya termina en punto: no se agrega otro.
const respuesta = `${name ? `¡Gracias, ${name}!` : '¡Gracias!'} ${time ? `Te esperamos a las ${time}${time.endsWith('.') ? '' : '.'}` : 'Te esperamos.'}`;
return [{ json: { respuesta } }];
