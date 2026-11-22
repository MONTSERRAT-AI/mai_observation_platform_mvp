import type { OutboundEntity } from './registry.js';

/**
 * WA-1 — WHAT A WHATSAPP QUICK-REPLY BUTTON DOES WHEN THE CUSTOMER TAPS IT. PURE registry (same
 * pattern as the ANCHORS registry, src/outbound/schedule.ts): the owner picks an action in plain
 * Spanish; MAI writes the payload. Nobody types `confirm:{appointment.id}` again.
 *
 *   confirm  «Confirmar la cita»       → confirm:<appointment id>  (the Gallery bot calls MAI's
 *                                        confirm endpoint — rem-2, n8n/bot-reminder-buttons.md)
 *   change   «Reprogramar o cancelar»  → change:<appointment id>   (the bot's agent helps reschedule)
 *   none     «Sin acción»              → NO payload parameter is sent for that button. Meta then
 *                                        delivers the tap with the button's label as its payload
 *                                        (webhooks reference, messages → button: payload/text =
 *                                        the quick-reply label); the Gallery bot ignores it.
 *
 * `entities` = the trigger payload entities that may use the action (an appointment trigger gets all
 * three; any other only «Sin acción»). The payload pattern is the hooks-3 token syntax, expanded by
 * the builder (src/outbound/whatsapp.ts). The UI shows `label` only; the payload appears read-only
 * under «Ver detalles técnicos».
 */

export interface ButtonActionDef {
  key: string;
  label: string;
  /** null = no payload parameter at send time. */
  payload: string | null;
  entities: readonly OutboundEntity[];
}

const ALL: readonly OutboundEntity[] = ['appointment', 'payment', 'conversation'];

export const BUTTON_ACTIONS: readonly ButtonActionDef[] = [
  { key: 'confirm', label: 'Confirmar la cita', payload: 'confirm:{appointment.id}', entities: ['appointment'] },
  { key: 'change', label: 'Reprogramar o cancelar', payload: 'change:{appointment.id}', entities: ['appointment'] },
  { key: 'none', label: 'Sin acción', payload: null, entities: ALL },
];

export const NO_ACTION = 'none';

export const buttonActionDef = (key: unknown): ButtonActionDef | null =>
  typeof key === 'string' ? (BUTTON_ACTIONS.find((a) => a.key === key) ?? null) : null;

/** The actions a trigger of this payload entity may offer, in display order. */
export const actionsForEntity = (entity: OutboundEntity | null | undefined): ButtonActionDef[] =>
  BUTTON_ACTIONS.filter((a) => !!entity && a.entities.includes(entity));

/** The action whose payload is exactly this hooks-3 payload (the manual → linked conversion), or null. */
export function actionForPayload(payload: unknown): ButtonActionDef | null {
  if (typeof payload !== 'string') return null;
  const p = payload.trim();
  return BUTTON_ACTIONS.find((a) => a.payload !== null && a.payload === p) ?? null;
}
