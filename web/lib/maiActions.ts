"use server";

import { can, getSessionScope } from './access';
import { checkInboxAccess, isUuid } from './inboxData';
import { isClientModuleEnabled } from '@worker/db/repositories/clientModules.js';
import { loadMaiTasks, snoozeMaiTask, type MaiFeed, type MaiTaskScope } from '@worker/db/repositories/maiTasks.js';

/** Resolve fresh permissions for every poll and snooze; client props carry no authority. */
async function resolveMaiScope(clientId: string): Promise<
  { ok: true; scope: MaiTaskScope } | { ok: false; status: 401 | 404 }
> {
  if (!isUuid(clientId)) return { ok: false, status: 404 };
  const scope = await getSessionScope();
  if (!scope) return { ok: false, status: 401 };
  if (await checkInboxAccess(scope, clientId, 'inbox.view') !== 'ok') return { ok: false, status: 404 };
  const agenda = can(scope, 'agenda.view', clientId) && await isClientModuleEnabled(scope.tenantId, clientId, 'scheduling');
  return { ok: true, scope: {
    tenantId: scope.tenantId, clientId, userId: scope.userId,
    agenda: agenda ? { siteId: scope.schedulingSiteId, staffId: scope.schedulingStaffId } : false,
  } };
}

export async function loadMaiTasksAction(clientId: string): Promise<
  { ok: true; feed: MaiFeed } | { ok: false; status: 401 | 404 }
> {
  const resolved = await resolveMaiScope(clientId);
  if (!resolved.ok) return resolved;
  return { ok: true, feed: await loadMaiTasks(resolved.scope) };
}

export async function snoozeMaiTaskAction(clientId: string, kind: string, taskId: string): Promise<
  { ok: true; feed: MaiFeed } | { ok: false; status: 400 | 401 | 404 | 409; error: string }
> {
  if ((kind !== 'conversation' && kind !== 'appointment') || !isUuid(taskId)) {
    return { ok: false, status: 400, error: 'Este aviso no se puede posponer.' };
  }
  const resolved = await resolveMaiScope(clientId);
  if (!resolved.ok) return { ...resolved, error: 'No disponible.' };
  if (!await snoozeMaiTask(resolved.scope, kind, taskId)) {
    return { ok: false, status: 409, error: 'El pendiente cambió. Actualiza la bandeja.' };
  }
  return { ok: true, feed: await loadMaiTasks(resolved.scope) };
}
