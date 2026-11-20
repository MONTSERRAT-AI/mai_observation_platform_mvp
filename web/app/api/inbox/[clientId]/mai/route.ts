import { loadMaiTasksAction, snoozeMaiTaskAction } from '@/lib/maiActions';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
type Context = { params: Promise<{ clientId: string }> };

export async function GET(_req: Request, { params }: Context): Promise<Response> {
  const { clientId } = await params;
  try {
    const result = await loadMaiTasksAction(clientId);
    return result.ok
      ? Response.json(result.feed, { headers })
      : Response.json({ error: 'No disponible.' }, { status: result.status, headers });
  } catch {
    return Response.json({ error: 'No pudimos actualizar los pendientes.' }, { status: 503, headers });
  }
}

/** Only a one-hour personal snooze. There is deliberately no resolve/send action. */
export async function POST(req: Request, { params }: Context): Promise<Response> {
  const { clientId } = await params;
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: 'Solicitud inválida.' }, { status: 400, headers }); }
  if (!body || typeof body !== 'object' || !('kind' in body) || !('taskId' in body)
    || typeof body.kind !== 'string' || typeof body.taskId !== 'string') {
    return Response.json({ error: 'Solicitud inválida.' }, { status: 400, headers });
  }
  try {
    const result = await snoozeMaiTaskAction(clientId, body.kind, body.taskId);
    return result.ok
      ? Response.json(result.feed, { headers })
      : Response.json({ error: result.error }, { status: result.status, headers });
  } catch {
    return Response.json({ error: 'No pudimos posponer el aviso. Inténtalo de nuevo.' }, { status: 503, headers });
  }
}
