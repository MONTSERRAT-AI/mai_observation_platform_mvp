/**
 * saas-2.6 — the switch's words and DTOs. Pure (no DB, no env), so the staff UI can import it.
 * Plain Spanish: what happens to the client's messages, never internal names.
 */
import type { AssistantMode } from './mode.js';

export const ASSISTANT_MODE_LABEL: Record<AssistantMode, string> = {
  n8n: 'n8n responde',
  shadow: 'Sombra',
  mai: 'MAI responde',
};

/** One line: who answers in each mode. */
export const ASSISTANT_MODE_SUMMARY: Record<AssistantMode, string> = {
  n8n: 'El bot de n8n contesta los mensajes, como hoy.',
  shadow: 'n8n sigue contestando. MAI redacta sus respuestas sin enviarlas, para compararlas.',
  mai: 'MAI contesta. n8n sigue recibiendo y registrando los mensajes, pero se queda callado.',
};

/**
 * saas-C1 — a business WITHOUT n8n (no workflow) is on the same default mode, but there is no n8n
 * bot behind it: nobody answers automatically and its team answers from the Inbox. The staff card
 * says that instead of «n8n responde». The stored value and every rule stay the same.
 */
export const NO_N8N_MODE_LABEL = 'Sin bot: responde el equipo';
/**
 * saas-ES — who actually answers the business's customers, for the Dueño's words (src/assistant/
 * switch.ts whoAnswers): 'bot' when an assistant replies automatically, 'team' when nobody does and
 * the team answers from the Inbox.
 */
export type AnsweredBy = 'bot' | 'team';
export const NO_N8N_MODE_SUMMARY = 'Este negocio no usa n8n: nadie contesta automáticamente. Su equipo responde desde el Inbox.';
export function noN8nModeConsequence(clientName: string): string[] {
  return [
    `Desde que confirmes, nadie contesta automáticamente los mensajes de ${clientName}: los responde su equipo desde el Inbox.`,
    'MAI deja de contestar. Las conversaciones que atiende una persona siguen igual.',
    'El cambio es inmediato y no toca Meta.',
  ];
}

/** The confirmation step: exactly what will happen to the client's messages from the moment of the change. */
export function assistantModeConsequence(to: AssistantMode, clientName: string): string[] {
  switch (to) {
    case 'n8n':
      return [
        `Desde que confirmes, el bot de n8n vuelve a contestar los mensajes de ${clientName} que lleguen por n8n.`,
        'MAI deja de contestar. Las conversaciones que atiende una persona siguen igual.',
        'No hace falta nada más: el cambio es inmediato y no toca n8n ni Meta.',
      ];
    case 'shadow':
      return [
        `n8n sigue contestando los mensajes de ${clientName}, igual que hoy.`,
        'MAI lee cada mensaje y redacta la respuesta que habría dado, sin enviarla, para compararla.',
        'MAI no agenda, no cancela, no escala y no envía nada: solo anota lo que habría hecho.',
        'Para volver atrás, cambia a «n8n responde». Es inmediato.',
      ];
    case 'mai':
      return [
        `Desde que confirmes, n8n deja de contestar los mensajes de ${clientName}: los sigue registrando en MAI, pero calla, también en las respuestas que esté preparando en ese momento.`,
        'Contesta el motor de MAI, por la conexión de WhatsApp de este cliente.',
        'Las conversaciones que atiende una persona siguen igual: el modo de cada conversación no cambia.',
        'Para volver atrás, cambia a «n8n responde». Es inmediato.',
        'Solo se puede activar para los negocios que el equipo de MAI habilitó en el servidor (en staging, solo el cliente de prueba de MAI).',
      ];
  }
}

export interface PrerequisiteCheck {
  /** 'drafts' only in audit rows written before saas-S (the shadow check it stood for is now 'engine_shadow'). */
  key: 'connection' | 'connection_ready' | 'drafts' | 'engine' | 'engine_shadow';
  ok: boolean;
  /** Plain words. Never a token or a Meta value. */
  detail: string;
}

export const PREREQUISITE_LABEL: Record<PrerequisiteCheck['key'], string> = {
  connection: 'Conexión de WhatsApp del cliente',
  connection_ready: 'Conexión «Lista para enviar» o «Conectada»',
  drafts: 'Dónde guardar los borradores',
  engine: 'Motor de MAI disponible para este cliente',
  engine_shadow: 'Sombra permitida para este cliente',
};

export interface AssistantModeOption {
  mode: AssistantMode;
  label: string;
  summary: string;
  checks: PrerequisiteCheck[];
  /** All prerequisites pass right now (the server checks again when the change is confirmed). */
  allowed: boolean;
  consequence: string[];
}

export interface AssistantAuditEntry {
  id: string;
  at: string;
  actorName: string | null;
  from: AssistantMode;
  to: AssistantMode;
  outcome: 'applied' | 'refused';
  reason: string | null;
  refusalCode: string | null;
  checks: PrerequisiteCheck[];
  environment: 'production' | 'staging';
}

export interface AssistantSwitchView {
  mode: AssistantMode;
  label: string;
  summary: string;
  /** The last APPLIED change; null = never changed (n8n by default). */
  changedAt: string | null;
  changedBy: string | null;
  environment: 'production' | 'staging';
  options: AssistantModeOption[];
  audit: AssistantAuditEntry[];
  /** saas-C1: the business has n8n workflows. False = the default mode means «no bot» (see NO_N8N_*). */
  usesN8n?: boolean;
}
