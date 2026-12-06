"use server";

import { loadOccupancyDay, type OccupancyDayDetail } from "./occupancyScreen";

/**
 * fase-5 B — the Ocupación day detail (a calendar day clicked). The same gate and scope as the
 * screen (`occupancyScope`): `agenda.view`, a professional login only sees itself, nothing of
 * another business. Null when the login may not see the day.
 */
export async function loadOccupancyDayAction(clientId: string, day: string, site?: string, pro?: string): Promise<OccupancyDayDetail | null> {
  // No catch: a logged-out session must still redirect; the panel shows «No disponible» on a failure.
  return loadOccupancyDay(clientId, { day, site, pro });
}
