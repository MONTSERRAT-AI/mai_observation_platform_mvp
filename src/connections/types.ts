/**
 * saas-2.4 — the browser contracts of the WhatsApp connection page. Dependency-free (imported by
 * client components). Two views, built on the server (src/connections/whatsapp.ts):
 *  - OwnerConnectionDTO: what the client's Dueño sees (status, number, quality, health, attention).
 *  - StaffConnectionDTO: + ids, token hint, check history: MAI staff (the agency) only.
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

export interface OwnerConnectionDTO {
  id: string;
  status: ConnectionStatus;
  statusLabel: string;
  displayPhone: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  qualityLabel: string | null;
  healthCheckedAt: string | null;
  /** The current health notice (also set without «requiere atención», e.g. a token about to expire). */
  healthIssue: string | null;
  /** Only when status = attention: why, in plain words. */
  attentionReason: string | null;
}

export interface ConnectionLogDTO {
  id: string;
  source: 'check' | 'health_token' | 'health_number' | 'test_send';
  step: number | null;
  /** null = a test send waiting for «¿Te llegó?». */
  ok: boolean | null;
  code: string;
  reason: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface StaffConnectionDTO extends OwnerConnectionDTO {
  wabaId: string | null;
  phoneNumberId: string | null;
  appId: string | null;
  origin: 'manual' | 'embedded_signup' | null;
  connectionType: 'api_only' | 'coexistence';
  webhookRoute: 'app' | 'phone_override';
  /** «…» + the last 4 characters. Never more. */
  tokenHint: string | null;
  tokenExpiresAt: string | null;
  tokenKeyVersion: number | null;
  lastVerifiedAt: string | null;
  sendVerifiedAt: string | null;
  lastRun: ConnectionLogDTO[];
  recent: ConnectionLogDTO[];
  sendableTemplates: { name: string; language: string }[];
}

export type ConnectionPageView =
  | { viewer: 'owner'; configured: boolean; signupAvailable: false; connections: OwnerConnectionDTO[] }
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
