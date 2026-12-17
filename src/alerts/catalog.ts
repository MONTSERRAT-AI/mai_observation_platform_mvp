/**
 * saas-2.7 — THE list of business alerts (design saas-1 §12.1). Every alert MAI can raise is here,
 * with its Spanish name, default severity, email cooldown and the piece that wires its source.
 * The database validates only the format of `kind`; this catalog is the source of truth, and
 * `raiseAlert` refuses a kind that is not in it.
 *
 * COOLDOWN: after an email for an incident (same dedupe key), no other email for that key is sent
 * until the cooldown has passed — also when the incident closes and reopens (flapping). A reminder
 * is sent after the cooldown only while the alert is still open and nobody acknowledged it.
 */
export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertKindSpec {
  /** Spanish name shown in the panel and the email subject. */
  label: string;
  severity: AlertSeverity;
  cooldownMinutes: number;
  /** The piece whose code raises it. '2.7' = wired now. */
  wiredBy: string;
  /** One line for MAI staff: what happened and where to look. */
  hint: string;
}

export const ALERT_KINDS = {
  // ── Wired in 2.7 (their source exists) ──────────────────────────────────────────────────────
  connection_attention: {
    label: 'Conexión de WhatsApp requiere atención',
    severity: 'critical',
    cooldownMinutes: 6 * 60,
    wiredBy: '2.7',
    hint: 'La revisión diaria de la conexión encontró un problema. Abre la conexión del cliente y vuelve a comprobarla.',
  },
  token_expiring: {
    label: 'Token de WhatsApp por vencer',
    severity: 'warning',
    cooldownMinutes: 24 * 60,
    wiredBy: '2.7',
    hint: 'El token vence en menos de 7 días. Genera uno nuevo y pégalo en la conexión.',
  },
  entry_changed: {
    label: 'Cambió la entrada de WhatsApp',
    severity: 'critical',
    cooldownMinutes: 60,
    wiredBy: '2.7',
    hint: 'El vigía vio un cambio en el desvío de un número o en la suscripción de la app en Meta. Revisa n8n y Meta.',
  },
  unknown_account: {
    label: 'Mensajes para un número que MAI no conoce',
    severity: 'warning',
    cooldownMinutes: 24 * 60,
    wiredBy: '2.7',
    hint: 'Meta está enviando a MAI mensajes de un número sin conexión. Revisa qué número quedó desviado hacia MAI.',
  },
  health_failing: {
    label: 'La salud de MAI está fallando',
    severity: 'critical',
    cooldownMinutes: 60,
    wiredBy: '2.7',
    hint: 'La revisión de salud lleva varios minutos fallando. Abre /api/health para ver qué señal falla.',
  },
  // ── Wired in 3.4-0 ──────────────────────────────────────────────────────────────────────────
  bot_workflow_changed: {
    label: 'Cambió el bot de un cliente en n8n',
    severity: 'warning',
    cooldownMinutes: 60,
    wiredBy: '3.4-0',
    hint: 'n8n está corriendo otra versión de un workflow que atiende conversaciones. Exporta la versión nueva, revisa qué cambió (scripts/saas/n8n-mode-checks.mjs --compare) y cierra la alerta.',
  },
  // ── Wired in saas-ES ────────────────────────────────────────────────────────────────────────
  signup_attention: {
    label: 'Alta de WhatsApp requiere atención',
    severity: 'critical',
    cooldownMinutes: 60,
    wiredBy: 'ES',
    hint: 'Un dueño intentó conectar su WhatsApp con «Conectar WhatsApp» y el alta no terminó (número ya registrado, ruta no confirmada, registro o revisión final fallidos). Abre la conexión del cliente: el historial dice en qué paso quedó.',
  },
  coexistence_disconnected: {
    label: 'WhatsApp Business del celular desconectado de MAI',
    severity: 'critical',
    cooldownMinutes: 6 * 60,
    wiredBy: 'ES',
    hint: 'Un número en coexistencia (la app WhatsApp Business del celular) falló dos revisiones seguidas, o un envío falló por desconexión. El dueño ya ve «Abre WhatsApp Business en tu celular para volver a conectar». Si no vuelve solo en unas horas, llámalo: puede necesitar repetir la conexión.',
  },
  // ── Wired in saas-3.6 ───────────────────────────────────────────────────────────────────────
  handoff_promise_unfulfilled: {
    label: 'El bot prometió una persona y no se pudo escalar',
    severity: 'critical',
    cooldownMinutes: 60,
    wiredBy: '3.6',
    hint: 'El bot le dijo a un cliente que una persona del equipo seguía, pero la conversación no pasó a una persona (el motor lo intentó y falló). Abre la conversación en el Inbox y atiéndela.',
  },
  // ── Defined now, wired by the piece that creates their source ──────────────────────────────
  bot_send_failed: { label: 'Envío fallido del bot', severity: 'critical', cooldownMinutes: 60, wiredBy: '3.4 / 4.1', hint: 'Meta rechazó o no confirmó una respuesta del bot.' },
  human_send_failed: { label: 'Envío humano fallido', severity: 'warning', cooldownMinutes: 60, wiredBy: '4.2', hint: 'Un mensaje escrito por el equipo no salió.' },
  reminder_failed: { label: 'Recordatorio fallido', severity: 'warning', cooldownMinutes: 6 * 60, wiredBy: '4.3', hint: 'Un recordatorio no se pudo enviar.' },
  turn_failed: { label: 'Turno fallido o atascado', severity: 'critical', cooldownMinutes: 60, wiredBy: '3.4', hint: 'Un turno del asistente falló o lleva más de 3 minutos sin terminar.' },
  slow_response: { label: 'Respuesta lenta', severity: 'warning', cooldownMinutes: 60, wiredBy: '3.4', hint: 'El percentil 95 pasó de 40 s durante 15 minutos.' },
  unusual_silence: { label: 'Silencio raro', severity: 'warning', cooldownMinutes: 6 * 60, wiredBy: '3.4', hint: 'Sin mensajes durante 2 horas en horario de atención, para un cliente que normalmente recibe.' },
  openai_rate_limited: { label: 'Ráfaga de límites de OpenAI', severity: 'warning', cooldownMinutes: 60, wiredBy: '3.4', hint: 'OpenAI respondió varios 429 seguidos.' },
  turn_stale: { label: 'Mensaje atrasado: pasó a una persona', severity: 'warning', cooldownMinutes: 60, wiredBy: '3.4', hint: 'El motor encontró un mensaje de más de 60 minutos (por ejemplo, después de una caída) y pasó la conversación a una persona en lugar de responder tarde.' },
  usage_cap_reached: { label: 'Tope de uso alcanzado', severity: 'warning', cooldownMinutes: 24 * 60, wiredBy: '3.4', hint: 'Un cliente llegó a su tope de uso: el bot calla y pasa a una persona.' },
  shadow_divergence: { label: 'Diferencia grave en sombra', severity: 'warning', cooldownMinutes: 6 * 60, wiredBy: '6.1', hint: 'El motor habría respondido distinto a n8n en algo importante.' },
  media_failed: { label: 'Fallo de descarga o transcripción', severity: 'warning', cooldownMinutes: 6 * 60, wiredBy: '4.4', hint: 'Una imagen o un audio falló varias veces.' },
} as const satisfies Record<string, AlertKindSpec>;

export type AlertKind = keyof typeof ALERT_KINDS;

export function isAlertKind(v: string): v is AlertKind {
  return Object.prototype.hasOwnProperty.call(ALERT_KINDS, v);
}

export const ALERT_SEVERITY_LABEL: Record<AlertSeverity, string> = { info: 'Aviso', warning: 'Atención', critical: 'Grave' };

/** The kinds this piece wires (the rest are listed for the pieces that own their source). */
export const WIRED_NOW = (Object.keys(ALERT_KINDS) as AlertKind[]).filter((k) => ALERT_KINDS[k].wiredBy === '2.7');
