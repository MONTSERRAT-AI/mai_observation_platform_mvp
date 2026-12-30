import type { ClientWhatsappState } from "@worker/db/repositories/clientWhatsappState.js";

/** saas-C1: the line of a business without flows on the agency home — its WhatsApp, not «Sin flujos asignados». */
export const WHATSAPP_LINE: Record<ClientWhatsappState, string> = {
  connected: "WhatsApp conectado",
  attention: "WhatsApp requiere atención",
  in_progress: "Conectando WhatsApp",
  not_connected: "WhatsApp sin conectar",
};

/** saas-C1: n8n is optional (legacy bots only); the agency tools say so instead of «connect n8n». */
export const N8N_OPTIONAL_LINE = "Opcional: solo para bots que corren en n8n";
