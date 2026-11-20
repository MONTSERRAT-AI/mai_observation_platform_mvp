import type { InboxConversationView, InboxHeaderView, InboxMessageView } from '../../../web/lib/inboxView';
export const asOf = new Date().toISOString();
export const conversations: InboxConversationView[] = [
  ['pending', 'Ana de prueba'], ['human', 'Laura de prueba'], ['bot', 'Miguel de prueba'],
].map(([mode, contactName], i) => ({
  id: `test-${mode}`, mode: mode as InboxConversationView['mode'], contactName,
  conversationRef: `57300000000${i}`, workflowId: 'test-flow', workflowName: 'Asistente de prueba',
  active: true, assignedAgentUserId: mode === 'human' ? 'reception' : null, assignedAgentName: mode === 'human' ? 'Recepción' : null,
  lastMessageText: mode === 'pending' ? 'Necesito hablar con una persona' : 'Quiero consultar un horario',
  lastMessageSender: 'user', lastMessageContentType: 'text', lastMessageAt: asOf, lastUserMessageAt: asOf,
  createdAt: asOf, pendingSince: mode === 'pending' ? asOf : null, escalationReasonCode: null,
  escalationDetail: null, contactVisitCount: 0, channel: 'WhatsApp',
  channelAccount: {accountId:'test-wa-account',kind:'whatsapp',label:'Cuenta de prueba',address:'+573000000000',state:'connected',transport:'meta'},
}));
export const header: InboxHeaderView = {
  ...conversations[1], whatsappUsername: null, lastUserMessageAt: asOf,
};
export const messages: InboxMessageView[] = [{
  id: 'message-test', sender: 'user', agentName: null, text: 'Hola, ¿puedo consultar un horario?',
  contentType: 'text', status: 'received', failureCode: null, failureDetail: null, occurredAt: asOf, payload: null,
}];
export const thread = { header, messages, events: [], history: [], activityWindowHours: 24, asOf };
export const grid = { conversations, activityWindowHours: 24, asOf };
