// «Contexto del botón» — solo corre cuando el cliente tocó un botón del recordatorio y quien
// responde es el agente: «Necesito cambiarla», o «Confirmo» cuando MAI no pudo confirmar.
// Deja dos textos que el resto del flujo lee (ver los 3 cambios de expresión):
//   texto_inbox  → lo que el cliente hizo, tal cual se ve en el Inbox («Necesito cambiarla»)
//   texto_agente → el mensaje actual para el agente, con el contexto de la cita
const event = $('WhatsApp Trigger').first().json;
const msg = (event.messages && event.messages[0]) || {};
const button = msg.button || {};
const payload = String(button.payload || '');
const tapped = String(button.text || '').trim();
const appointmentId = payload.slice(payload.indexOf(':') + 1).trim();

const REFUSAL = {
  appointment_cancelled: 'la cita ya estaba cancelada',
  appointment_completed: 'la cita ya figura como realizada',
  appointment_no_show: 'la cita ya no está activa',
  appointment_in_past: 'la hora de la cita ya pasó',
  appointment_not_found: 'no encontramos esa cita en la agenda',
};

let textoInbox;
let textoAgente;
if (payload.startsWith('change:')) {
  textoInbox = tapped || 'Necesito cambiarla';
  const list = $('Cita del recordatorio').first().json.appointments;
  const appt = Array.isArray(list) ? list.find((a) => a && a.id === appointmentId) : null;
  textoAgente = appt
    ? `El cliente tocó "${textoInbox}" en el recordatorio de su cita ${appointmentId} del ${appt.date_label} a las ${appt.start_label} (dia_actual ${appt.day}, hora_actual ${appt.time}). Ayúdalo a reprogramarla.`
    : `El cliente tocó "${textoInbox}" en el recordatorio de su cita ${appointmentId}, pero esa cita ya no aparece entre sus citas activas. Revisa ver_mis_citas antes de responder y ayúdalo.`;
} else {
  textoInbox = tapped || 'Confirmo';
  const res = $('Confirmar cita (recordatorio)').first().json || {};
  const code = res.body && res.body.error && res.body.error.code;
  const reason = REFUSAL[code] || 'hubo un problema técnico al confirmarla';
  textoAgente = `El cliente tocó "${textoInbox}" en el recordatorio de su cita ${appointmentId}, pero no se pudo confirmar: ${reason}. Díselo en una frase, con honestidad, y ofrécele ayuda (por ejemplo, agendar otra cita).`;
}

return [{ json: { ...event, texto_inbox: textoInbox, texto_agente: textoAgente } }];
