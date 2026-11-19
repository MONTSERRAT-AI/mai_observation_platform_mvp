import type { ConversationChannel } from './types.js';

export interface ChannelSendPolicy {
  allowed: boolean;
  code: 'allowed' | 'channel_unavailable' | 'window_closed';
  reason: string | null;
  windowClosesAt: string | null;
}
/** Only an authenticated customer message timestamp opens the supported WA window.
 * Template sends, delivery receipts and imported history must never supply this timestamp.
 * null channel preserves the existing automation contract (no fabricated attribution). */
export function channelSendPolicy(input: {
  channel: ConversationChannel | null;
  lastCustomerMessageAt?: Date | string | null;
  now?: Date;
  messageKind?: 'text' | 'template';
}): ChannelSendPolicy {
  const { channel } = input;
  const no = (code: ChannelSendPolicy['code'], reason: string): ChannelSendPolicy => ({ allowed: false, code, reason, windowClosesAt: null });
  if (channel && channel.state !== 'connected') {
    return no('channel_unavailable', channel.state === 'attention'
      ? 'La cuenta requiere atención. El envío está pausado; tu borrador se conserva.'
      : 'La cuenta no está conectada. Puedes leer el historial y guardar un borrador.');
  }
  // Only implemented/verified direct adapters may send. Never present IG/FB as operational.
  if (channel?.transport === 'meta' && channel.kind !== 'whatsapp') {
    return no('channel_unavailable', 'El envío por este canal aún no está habilitado.');
  }
  if (channel?.kind === 'whatsapp' && input.messageKind !== 'template') {
    const at = input.lastCustomerMessageAt ? new Date(input.lastCustomerMessageAt).getTime() : NaN;
    const now = (input.now ?? new Date()).getTime();
    if (!Number.isFinite(at) || at > now || at + 86_400_000 <= now) {
      return no('window_closed', 'La ventana de 24 horas está cerrada. Usa una plantilla aprobada; el texto libre se habilita cuando el cliente responda.');
    }
    return { allowed: true, code: 'allowed', reason: null, windowClosesAt: new Date(at + 86_400_000).toISOString() };
  }
  return { allowed: true, code: 'allowed', reason: null, windowClosesAt: null };
}
