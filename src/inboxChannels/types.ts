/** Safe contracts shared with the Inbox UI. Never add provider credentials here. */
export const CHANNEL_KINDS = ['whatsapp', 'instagram', 'messenger'] as const;
export type ChannelKind = typeof CHANNEL_KINDS[number];
export const CHANNEL_STATES = ['never_connected', 'configuring', 'verification_pending', 'connected', 'attention', 'disconnected'] as const;
export type ChannelState = typeof CHANNEL_STATES[number];
export type ChannelTransport = 'meta' | 'automation';
export const ONBOARDING_SITUATIONS = ['business_app', 'new_number', 'other_platform'] as const;
export type OnboardingSituation = typeof ONBOARDING_SITUATIONS[number];
export type OnboardingStep = 1 | 2 | 3 | 4 | 5;
export type OnboardingStatus = 'in_progress' | 'awaiting_meta' | 'verification_pending' | 'completed' | 'cancelled';

export interface ChannelOnboardingDTO {
  id: string;
  situation: OnboardingSituation | null;
  step: OnboardingStep;
  status: OnboardingStatus;
  readinessConfirmed: boolean;
  error: string | null;
  updatedAt: string;
}
export interface ChannelAccountDTO {
  id: string;
  kind: ChannelKind;
  label: string;
  address: string | null;
  state: ChannelState;
  transport: ChannelTransport;
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastVerifiedAt: string | null;
  issue: string | null;
  onboarding: ChannelOnboardingDTO | null;
  /** Authorization, live reception and import progress are independent evidence. */
  catalogAuthorizedAt?: string | null;
  coexistence?: {contactsState:string;historyState:string;historyProgress:number;issue:string|null;updatedAt:string}|null;
}
export interface ConversationChannel {
  accountId: string;
  kind: ChannelKind;
  label: string;
  address: string | null;
  state: ChannelState;
  transport: ChannelTransport;
  /** Safe capability read by MAI; Meta transport alone never implies a bot. */
  assistantAvailable?: boolean;
  /** saas-4A-2 (thread header only): which way a human reply leaves (src/inboxChannels/replyRoute.ts).
   * 'workflow' = the n8n webhook: the 24 h window does not block the composer. */
  replyRoute?: 'direct' | 'workflow';
}
export interface ChannelAvailability {
  kind: ChannelKind;
  enabled: boolean;
  reason: string | null;
}
export function isChannelKind(value: unknown): value is ChannelKind {
  return CHANNEL_KINDS.includes(value as ChannelKind);
}
export function isOnboardingSituation(value: unknown): value is OnboardingSituation {
  return ONBOARDING_SITUATIONS.includes(value as OnboardingSituation);
}
