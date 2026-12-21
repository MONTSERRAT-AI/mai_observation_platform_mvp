/**
 * saas-2.4 — the browser contracts of the WhatsApp connection page. Dependency-free (imported by
 * client components). Two views, built on the server (src/connections/whatsapp.ts):
 *  - OwnerConnectionDTO: what the client's Dueño sees. Plain Spanish only: an owner phase (never an
 *    internal state), the number as a business profile, quality as Buena/Media/En riesgo and, when
 *    it needs it, what happened and what it means for their customers. No Meta value, no code, no
 *    «token», «WABA» or «API».
 *  - StaffConnectionDTO: + the internal status, ids, token hint, check history: MAI staff only.
 * Neither ever carries a token; only the staff view carries its last four characters.
 */

export type ConnectionStatus = 'configuring' | 'checked_send_pending' | 'ready_to_send' | 'connected' | 'attention' | 'disconnected';

export const CONNECTION_STATUS_LABEL: Record<ConnectionStatus, string> = {
  configuring: 'Sin terminar',
  checked_send_pending: 'Comprobada, falta envío',
  ready_to_send: 'Lista para enviar',
  connected: 'Conectada',
  attention: 'Requiere atención',
  disconnected: 'Desconectada',
};

/** What the Dueño sees. Every state before «conectada» is one phase: «setting_up». */
export type OwnerPhase = 'setting_up' | 'connected' | 'attention';

export function ownerPhase(status: ConnectionStatus): OwnerPhase {
  if (status === 'connected') return 'connected';
  if (status === 'attention' || status === 'disconnected') return 'attention';
  return 'setting_up';
}

export type QualityLevel = 'good' | 'medium' | 'risk' | 'unrated';
export interface QualityView { level: QualityLevel; label: string; explanation: string }

export const QUALITY_VIEW: Record<QualityLevel, QualityView> = {
  good: { level: 'good', label: 'Buena', explanation: 'Tus clientes reciben bien los mensajes: casi nadie los bloquea ni los reporta.' },
  medium: { level: 'medium', label: 'Media', explanation: 'Algunos clientes bloquearon o reportaron mensajes. Conviene escribir solo a quien espera saber de ti.' },
  risk: { level: 'risk', label: 'En riesgo', explanation: 'Muchos clientes bloquearon o reportaron mensajes. WhatsApp puede limitar cuántos mensajes envía este número.' },
  unrated: { level: 'unrated', label: 'Sin calificar', explanation: 'WhatsApp califica el número cuando empieza a enviar mensajes.' },
};

/** Meta's quality_rating → the owner's three words. */
export function qualityView(rating: string | null | undefined): QualityView {
  switch (rating) {
    case 'GREEN': return QUALITY_VIEW.good;
    case 'YELLOW': return QUALITY_VIEW.medium;
    case 'RED': return QUALITY_VIEW.risk;
    default: return QUALITY_VIEW.unrated;
  }
}

/** «requiere atención», for the Dueño: what happened and what it means for their customers. */
export interface OwnerAttention { title: string; what: string; impact: string }

const IMPACT = 'Mientras tanto, MAI no puede responder a tus clientes ni enviarles recordatorios por WhatsApp.';
const ACCESS = new Set(['token_invalid', 'token_expired', 'token_other_app', 'token_not_system_user', 'missing_permission', 'waba_not_covered', 'waba_unreadable', 'no_permission']);
const NUMBER = new Set(['number_other_waba', 'coexistence', 'number_not_cloud_api', 'number_not_connected', 'number_unreadable', 'not_found']);
const BLOCKED = new Set(['number_blocked', 'account_locked']);
/** saas-ES: a «Conectar WhatsApp» that did not finish. Nothing changed for the business's customers. */
const SIGNUP_REGISTERED = new Set(['signup_number_registered']);
const SIGNUP_PAUSED = new Set(['signup_route_undone', 'signup_route_undo_unconfirmed', 'signup_register_failed']);
const SIGNUP_IMPACT = 'Tus clientes no notan nada: tu WhatsApp sigue como estaba. El equipo de MAI ya recibió un aviso.';
/** saas-ES 3b: a coexistence number left the WhatsApp Business app (or its link with MAI dropped). */
const COEXISTENCE_DISCONNECTED = new Set(['coexistence_disconnected']);
/** The owner's words for it (also the connection's health notice). */
export const COEXISTENCE_DISCONNECTED_TITLE = 'Abre WhatsApp Business en tu celular para volver a conectar';
/** saas-C2-2: MAI staff deactivated the connection on purpose (it is kept, and can be reactivated). */
const DEACTIVATED = new Set(['deactivated']);

/** The latest failure's code → plain words. Unknown codes get the general message, never the code. */
export function ownerAttention(code: string | null | undefined): OwnerAttention {
  if (code && DEACTIVATED.has(code)) {
    return { title: 'El equipo de MAI pausó la conexión de tu WhatsApp', what: 'MAI dejó de usar tu número por ahora. El equipo de MAI te avisa antes de volver a activarla.', impact: 'Mientras tanto, MAI no envía mensajes desde tu número.' };
  }
  if (code && COEXISTENCE_DISCONNECTED.has(code)) {
    return { title: COEXISTENCE_DISCONNECTED_TITLE, what: 'Meta desconectó tu WhatsApp Business de MAI. Suele pasar cuando la app no se abre en el celular por unos días. Al abrirla, MAI vuelve a conectarse solo; si no, el equipo de MAI te ayuda.', impact: IMPACT };
  }
  if (code && ACCESS.has(code)) {
    return { title: 'MAI perdió el acceso a tu WhatsApp', what: 'Meta dejó de darle permiso a MAI para usar tu número. Suele pasar cuando alguien quita a MAI como socio de tu cuenta o cambia sus permisos.', impact: IMPACT };
  }
  if (code && BLOCKED.has(code)) {
    return { title: 'Meta frenó los envíos de tu número', what: 'Meta limitó tu número por sus reglas de mensajes. Suele pasar cuando muchos clientes bloquean o reportan mensajes.', impact: IMPACT };
  }
  if (code && SIGNUP_REGISTERED.has(code)) {
    return { title: 'Tu número ya está activo en otra plataforma', what: 'Ese número ya envía mensajes desde otro servicio, así que MAI no lo conectó solo para no interrumpirlo. El equipo de MAI te ayuda a terminar.', impact: SIGNUP_IMPACT };
  }
  if (code && SIGNUP_PAUSED.has(code)) {
    return { title: 'La conexión de tu WhatsApp quedó en pausa', what: 'Meta no confirmó un paso de la conexión, así que MAI la detuvo por seguridad. Puedes volver a intentarlo con la misma cuenta y el mismo número.', impact: SIGNUP_IMPACT };
  }
  if (code && NUMBER.has(code)) {
    return { title: 'Tu número se desconectó de MAI', what: 'Meta desconectó tu número de WhatsApp. A veces pasa por una verificación pendiente o un aviso en tu cuenta de Meta.', impact: IMPACT };
  }
  return { title: 'Tu WhatsApp dejó de funcionar con MAI', what: 'Encontramos un problema en la conexión con Meta.', impact: IMPACT };
}

/**
 * saas-ES follow-up — what blocks the messages the business STARTS (Meta's health_status), for the
 * Dueño: what happened, what it means, and the steps to fix it themselves. Only the two blocking
 * capacities get a notice; «limitada» (e.g. business not verified) still sends, so the Dueño sees nothing.
 */
export interface OwnerSendNotice {
  kind: 'payment_method' | 'blocked';
  title: string;
  what: string;
  steps: string[];
  impact: string;
  /** true: the Dueño can fix it and press «Ya lo agregué» to re-check now. */
  selfService: boolean;
}

/** Staff words for a stored sending capacity (the Dueño's words: ownerSendNotice). */
export const SEND_CAPACITY_STAFF: Record<'payment_method' | 'blocked' | 'limited', string> = {
  payment_method: 'Meta bloquea los mensajes que inicia el negocio (plantillas: recordatorios, la prueba): la cuenta no tiene un método de pago válido. Las respuestas a quien escribe sí salen.',
  blocked: 'Meta bloquea los mensajes que inicia el negocio desde esta cuenta. Revisa los avisos de la cuenta en el Administrador de WhatsApp.',
  limited: 'Meta limita los envíos de esta cuenta (por ejemplo, el negocio no está verificado). Sí puede enviar.',
};

const SEND_IMPACT = 'Mientras tanto, MAI sí puede responder a los clientes que te escriban. Lo que no sale son los mensajes que inicia tu negocio, como los recordatorios de citas.';

export function ownerSendNotice(code: string | null | undefined): OwnerSendNotice | null {
  if (code === 'payment_method') {
    return {
      kind: 'payment_method',
      title: 'Falta un método de pago en tu cuenta de WhatsApp',
      what: 'Meta no deja que tu número inicie conversaciones hasta que tu cuenta de WhatsApp tenga un método de pago.',
      steps: [
        'Entra a business.facebook.com con la cuenta de Facebook con la que conectaste tu WhatsApp y abre el Administrador de WhatsApp.',
        'Abre Configuración de pagos y pulsa Agregar método de pago. Agrega una tarjeta a nombre de tu negocio.',
        'Vuelve aquí y pulsa «Ya lo agregué».',
      ],
      impact: SEND_IMPACT,
      selfService: true,
    };
  }
  if (code === 'blocked') {
    return {
      kind: 'blocked',
      title: 'WhatsApp no deja que tu número inicie conversaciones',
      what: 'Meta puso un aviso en tu cuenta de WhatsApp que frena los mensajes que inicia tu negocio.',
      steps: ['Escríbele al equipo de MAI: revisamos el aviso contigo y te decimos qué hacer.'],
      impact: SEND_IMPACT,
      selfService: false,
    };
  }
  return null;
}

export interface OwnerConnectionDTO {
  id: string;
  phase: OwnerPhase;
  displayPhone: string | null;
  verifiedName: string | null;
  quality: QualityView;
  healthCheckedAt: string | null;
  /** Only in phase «attention». */
  attention: OwnerAttention | null;
  /** saas-ES, phase «setting_up» only: what is left. 'test_send' = checks passed, the Dueño (or MAI)
   *  sends a test and answers «¿Te llegó?»; 'mai_activation' = it can send, MAI switches the bot on. */
  nextStep: 'test_send' | 'mai_activation' | null;
  /** saas-ES follow-up: Meta blocks the messages the business starts (payment method, or another notice). */
  sendNotice: OwnerSendNotice | null;
  /** saas-ES 3c: the WhatsApp Business app on the phone (coexistence) and its earlier chats; null = a number only on MAI. */
  coexistence: { history: OwnerHistory } | null;
}

/** The earlier chats of a coexistence number: being imported, in MAI, not shared by the owner, or none. */
export type OwnerHistory = 'importing' | 'done' | 'declined' | 'none';
export function ownerHistory(state: string | null | undefined): OwnerHistory {
  switch (state) {
    case 'not_requested': case 'requesting': case 'requested': case 'receiving': return 'importing';
    case 'complete': return 'done';
    case 'not_authorized': return 'declined';
    default: return 'none'; // expired, error, unknown, unconfirmed: nothing promised to the owner
  }
}

export interface ConnectionLogDTO {
  id: string;
  /** saas-C2 adds the staff operations: 'namespace' (n8n threads), 'activation' (deactivate /
   *  reactivate), 'entry' (message entry moved / returned / restored). */
  source: 'check' | 'health_token' | 'health_number' | 'test_send' | 'signup' | 'namespace' | 'activation' | 'entry' | 'meta_notice' | 'whatsapp_app';
  step: number | null;
  /** null = a test send waiting for «¿Te llegó?», or a check that did not run. */
  ok: boolean | null;
  code: string;
  reason: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface StaffConnectionDTO extends OwnerConnectionDTO {
  status: ConnectionStatus;
  statusLabel: string;
  /** The current health notice in staff words (also without «requiere atención», e.g. a token about to expire). */
  healthIssue: string | null;
  wabaId: string | null;
  phoneNumberId: string | null;
  appId: string | null;
  origin: 'manual' | 'embedded_signup' | null;
  connectionType: 'api_only' | 'coexistence';
  webhookRoute: 'app' | 'phone_override' | 'waba_override';
  /** saas-C2-1: the n8n workflow whose threads this connection continues; null = its own threads. */
  threadNamespace: ThreadNamespaceDTO | null;
  /** saas-C2-4: when the number override was recorded (route 'phone_override'), and what the entry
   *  watcher last saw on the number (null = never watched). */
  overrideSetAt: string | null;
  entryWatch: { status: 'ok' | 'changed' | 'unreadable'; reason: string | null; checkedAt: string } | null;
  /** «…» + the last 4 characters. Never more. */
  tokenHint: string | null;
  tokenExpiresAt: string | null;
  tokenKeyVersion: number | null;
  lastVerifiedAt: string | null;
  sendVerifiedAt: string | null;
  lastRun: ConnectionLogDTO[];
  recent: ConnectionLogDTO[];
  sendableTemplates: { name: string; language: string }[];
  /** saas-ES follow-up: Meta's sending capacity as last read (null code = can send), with Meta's errors. */
  sendCapacity: { code: 'payment_method' | 'blocked' | 'limited' | null; errors: { entity: string; code: number | null; description: string | null }[]; checkedAt: string | null } | null;
}

/** saas-C2-4 — the entry watcher's reasons for a number, in staff words. */
export const ENTRY_WATCH_WORDS: Record<string, string> = {
  override_removed: 'Alguien quitó el desvío del número en Meta: sus mensajes volvieron a la app de MAI (hacia n8n).',
  override_elsewhere: 'El desvío del número apunta a otra dirección, no a MAI.',
  override_unexpected: 'El número tiene un desvío que MAI no registró.',
  waba_override_present: 'La cuenta del número tiene un desvío que MAI no esperaba.',
  app_unsubscribed: 'La app de MAI dejó de estar suscrita a la cuenta del número.',
};

/** saas-C2-1 — the connection's n8n thread namespace as the staff page shows it. */
export interface ThreadNamespaceDTO {
  /** The n8n workflow id (Gallery: its bot's id). */
  workflowId: string;
  /** The workflow's name in MAI, when it is still one of this client's workflows. */
  workflowName: string | null;
  /** How many conversations already live in that namespace. */
  conversations: number;
}

/** saas-ES — what the owner's «Conectar WhatsApp» needs to open Meta's window. Public values only. */
export interface SignupLaunchDTO {
  appId: string;
  configId: string;
  graphVersion: string;
  extras: { readonly version: string; readonly setup: Record<string, never>; readonly sessionInfoVersion: string; readonly featureType?: string };
}

export type ConnectionPageView =
  /** `signup`: non-null only for the Dueño, with Embedded Signup switched on and no WhatsApp connection
   *  yet — or an unfinished signup (`signupResume`), completed on the same connection when retried. */
  | { viewer: 'owner'; configured: boolean; signupAvailable: boolean; signup: SignupLaunchDTO | null; signupResume: boolean; connections: OwnerConnectionDTO[] }
  | { viewer: 'staff'; configured: boolean; signupAvailable: false; connections: StaffConnectionDTO[]; missingVariables: string[] };

export interface CheckResultDTO {
  step: 1 | 2 | 3 | 4 | 5 | 6;
  title: string;
  status: 'ok' | 'fail' | 'skipped';
  code: string;
  reason: string;
  detail: Record<string, unknown>;
  action?: 'subscribe';
}

/** How to fix a failed check or test send (staff). The reason says what happened; this says what to do. */
export const CHECK_FIX: Record<string, string> = {
  app_credentials_rejected: 'Revisa META_APP_ID y META_APP_SECRET en las variables de Railway de este entorno.',
  token_invalid: 'Genera un token nuevo para el usuario de sistema de MAI y pégalo otra vez.',
  token_expired: 'Genera un token nuevo para el usuario de sistema de MAI y pégalo otra vez.',
  token_other_app: 'Genera el token desde la app de MAI: Configuración del negocio → Usuarios del sistema → Generar token.',
  token_not_system_user: 'Genéralo en Configuración del negocio → Usuarios del sistema → Generar token, con la app de MAI.',
  missing_permission: 'Genera el token otra vez marcando whatsapp_business_management y whatsapp_business_messaging.',
  waba_not_covered: 'Asigna esa cuenta al usuario de sistema de MAI y genera el token otra vez.',
  waba_unreadable: 'Revisa que el id esté bien copiado y que el negocio haya compartido la cuenta con MAI como socio; luego asígnala al usuario de sistema.',
  number_other_waba: 'Copia los dos ids de la misma fila en el Administrador de WhatsApp de Meta.',
  coexistence: 'Este número está en la app WhatsApp Business del celular: el dueño lo conecta con «Conectar el WhatsApp Business que ya uso», no con un token pegado.',
  coexistence_off: 'Pide al dueño que abra WhatsApp Business en su celular. Si sigue igual, debe volver a conectar con «Conectar el WhatsApp Business que ya uso».',
  number_not_cloud_api: 'Termina el registro del número en el Administrador de WhatsApp y vuelve a comprobar.',
  number_not_connected: 'Abre el número en el Administrador de WhatsApp, termina su verificación y vuelve a comprobar.',
  number_unreadable: 'Revisa que pegaste el id del número (no el teléfono).',
  not_subscribed: 'Pulsa «Suscribir la app». Solo suscribe la app de MAI; no cambia a dónde llegan los mensajes.',
  subscribe_unconfirmed: 'Vuelve a comprobar en un minuto.',
  staging_blocked: 'En pruebas solo se habla con Meta para los números de STAGING_META_PHONE_ALLOW (Railway, entorno staging).',
  meta_unreachable: 'Vuelve a intentar en unos minutos.',
  rate_limited: 'Vuelve a intentar en unos minutos.',
  no_permission: 'Asigna la cuenta al usuario de sistema con control total y genera el token otra vez.',
  not_found: 'Revisa que el id esté bien copiado y que la cuenta esté compartida con MAI.',
  meta_error: 'Vuelve a comprobar. Si se repite, revisa los avisos de la cuenta en el panel de Meta.',
  window_closed: 'Envía una plantilla, o escríbele primero al número desde ese teléfono y prueba con texto.',
  recipient_not_allowed: 'Agrégalo como destinatario de prueba en el panel de la app de Meta, o usa otro teléfono.',
  undeliverable: 'Prueba con otro teléfono.',
  template_missing: 'Elige otra plantilla de la lista.',
  pair_rate_limited: 'Espera unos minutos antes de volver a probar con ese teléfono.',
  number_blocked: 'Revisa la calidad del número en el Administrador de WhatsApp.',
  account_locked: 'Revisa los avisos de la cuenta en el panel de Meta.',
  not_received: 'Si era texto, prueba con una plantilla.',
  payment_method: 'El negocio agrega un método de pago en el Administrador de WhatsApp (Configuración de pagos). Mientras tanto, prueba con texto a un teléfono que le haya escrito al número.',
  delivery_failed: 'Prueba con otro teléfono. Si se repite, revisa los avisos de la cuenta en el Administrador de WhatsApp.',
  meta_held_back: 'Espera antes de volver a probar con ese teléfono, o prueba con otro.',
  recipient_opted_out: 'Prueba con otro teléfono.',
  unknown_outcome: 'Mira el teléfono antes de volver a probar, para no enviar dos veces.',
  deactivated: 'Pulsa «Reactivar»: se vuelven a correr las cinco comprobaciones con el token guardado antes de usarla otra vez.',
};

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
