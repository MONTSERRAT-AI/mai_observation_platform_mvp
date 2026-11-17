import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClientInboxWorkspace } from '../../../web/components/ClientInboxWorkspace';
import { grid, thread } from './fixtures';
const qa = globalThis as any;
const params = new URLSearchParams(location.search);
const initialId = params.get('thread') ? thread.header.id : null;
let navigate: (href: string) => void;
qa.__inboxQA = {
  query: `workflow=test-flow${initialId ? `&c=${initialId}` : ''}`,
  navigate: (href: string) => navigate(href),
  send: async () => {
    await new Promise(r => setTimeout(r, 700));
    if (params.get('outcome') === 'unknown') throw new Error('synthetic network error');
    return { ok: false, code: 'disabled', error: 'El envío está desactivado en esta prueba. Tu texto se conserva.' };
  },
  retry: async () => ({ ok: false, code: 'disabled', error: 'Reintento desactivado en esta prueba.' }),
};
qa.fetch = async (input: string) => {
  const failed = params.get('stale') && input.includes('/messages') && !input.includes('history=1');
  return new Response(JSON.stringify(input.includes('/messages') ? thread : grid), { status: failed ? 503 : 200 });
};
function Review() {
  const [, update] = useState(0);
  navigate = href => { qa.__inboxQA.query = href.split('?')[1] ?? ''; update(n => n + 1); };
  return <ClientInboxWorkspace clientId="test" initial={grid} scope="test-flow" workflowHandoffActive viewerUserId="reception" viewerName="Recepción" viewerIsFullAccess={false} workflows={null} />;
}
createRoot(document.getElementById('root')!).render(<Review />);
