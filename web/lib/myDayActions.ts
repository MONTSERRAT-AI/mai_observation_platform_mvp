"use server";

import { loadMyDayView, type MyDayResult } from "./myDayData";

/**
 * fase-4b — «Mi día» refreshes itself while open (every minute, and when the tab comes back into
 * view) without reloading the page. The same loader as the page: the same gate, the same own-only
 * reads, nothing cached across logins.
 */
export async function refreshMyDayAction(clientId: string): Promise<MyDayResult> {
  return loadMyDayView(clientId);
}
