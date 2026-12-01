import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClientInboxWorkspace } from '../../../web/components/ClientInboxWorkspace';
import { grid, thread } from './fixtures';
const qa = globalThis as any;
const params = new URLSearchParams(location.search);
// ?mode=bot|pending|human: the open thread's state, on an automation (n8n) channel.
const modeParam = params.get('mode');
if (modeParam) Object.assign(thread.header, { mode: modeParam, channelAccount: { ...thread.header.channelAccount, transport: 'automation' }, assignedAgentUserId: modeParam === 'human' ? 'reception' : null, assignedAgentName: modeParam === 'human' ? 'Recepción' : null });
const initialId = params.get('thread') ? thread.header.id : null;
// Review knobs: ?theme=light|dark (default dark), ?scope=all|test-flow, ?flows=0|1|2.
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light');
const scope = params.get('scope') ?? 'test-flow';
const flowCount = Number(params.get('flows') ?? 0);
// ?many=1: 120 of each state, to check the «99+» counts fit at 390 px.
const data = params.get('many') ? { ...grid, conversations: grid.conversations.flatMap((v) => Array.from({ length: 120 }, (_, i) => ({ ...v, id: `${v.id}-${i}` }))) } : grid;
const workflows = flowCount ? [{ id: 'test-flow', name: 'Gallery - Visto y escribiendo', active: true }, { id: 'other-flow', name: 'Recordatorios', active: true }].slice(0, flowCount) : null;
let navigate: (href: string) => void;
qa.__inboxQA = {
  query: `${scope === 'all' ? '' : 'workflow=' + scope}${initialId ? `&c=${initialId}` : ''}`,
  navigate: (href: string) => navigate(href),
  send: async () => {
    await new Promise(r => setTimeout(r, 700));
    if (params.get('outcome') === 'unknown') throw new Error('synthetic network error');
    return { ok: false, code: 'disabled', error: 'El envío está desactivado en esta prueba. Tu texto se conserva.' };
  },
  retry: async () => ({ ok: false, code: 'disabled', error: 'Reintento desactivado en esta prueba.' }),
  // Take / return flip the synthetic thread, so the handoff bar, toast and «Deshacer» can be reviewed.
  take: async () => { Object.assign(thread.header, { mode: 'human', assignedAgentUserId: 'reception', assignedAgentName: 'Recepción' }); return { ok: true, header: { ...thread.header } }; },
  return: async () => { Object.assign(thread.header, { mode: 'bot', assignedAgentUserId: null, assignedAgentName: null }); return { ok: true, header: { ...thread.header } }; },
};
// ?who=other: a colleague (Diego) has the human thread.
if (modeParam === 'human' && params.get('who') === 'other') Object.assign(thread.header, { assignedAgentUserId: 'diego', assignedAgentName: 'Diego Pérez' });
qa.fetch = async (input: string) => {
  const failed = params.get('stale') && input.includes('/messages') && !input.includes('history=1');
  return new Response(JSON.stringify(input.includes('/messages') ? thread : data), { status: failed ? 503 : 200 });
};
function Review() {
  const [, update] = useState(0);
  navigate = href => { qa.__inboxQA.query = href.split('?')[1] ?? ''; update(n => n + 1); };
  return <ClientInboxWorkspace clientId="test" initial={data} scope={scope} workflowHandoffActive viewerUserId="reception" viewerName="Recepción" viewerIsFullAccess={false} workflows={workflows} />;
}
createRoot(document.getElementById('root')!).render(<Review />);
