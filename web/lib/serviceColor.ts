/**
 * fase-2 A — the colour a SERVICE wears on every screen (Agenda blocks, the month markers, the
 * services list, the appointment ficha, «Nueva cita»). One resolver, so a service is the same
 * colour everywhere.
 *
 *   1. `services.color` — what the operator chose in Catálogo → Servicios (or what the server gave
 *      a new service: the next unused colour).
 *   2. Never chosen → the colour of its old family (services.category, else the name keywords of
 *      lib/agendaCategory) — exactly what the Agenda showed before colours existed.
 *
 * The colours themselves are tokens (`.u-svc-<key>` in globals.css); this module only names one.
 */
import { colorForFamily, nextServiceColor, parseServiceColor, SERVICE_COLOR_LABEL, SERVICE_COLORS, type ServiceColor } from "@worker/scheduling/serviceColors.js";
import { serviceCategory } from "./agendaCategory";

export { nextServiceColor, SERVICE_COLORS, SERVICE_COLOR_LABEL, type ServiceColor };

export function serviceColorOf(s: { color?: string | null; category?: string | null; name: string }): ServiceColor {
  return parseServiceColor(s.color) ?? colorForFamily(serviceCategory(s.name, s.category));
}

/** The class that puts a colour on the generic `--svc-*` slots. */
export function serviceColorClass(color: string | null | undefined): string {
  const c = parseServiceColor(color);
  return c ? `u-svc-${c}` : "";
}
