import { authenticateScheduling } from "@/lib/schedulingApi";
import { toolResponse } from "@/lib/toolHttp";
import { availabilityTool } from "@worker/tools/scheduling/availability.js";

/**
 * GET /api/scheduling/v1/availability?site_id=&(service_id|service)=&(staff_id|staff)?=&from=&to=[&compact=true]
 *
 * Real availability from the shared engine (identical rules to the public page).
 * The service may be given by `service_id` (UUID) OR `service` (NAME); staff optionally by
 * `staff_id` OR `staff` (NAME) — an LLM transcribes a name far more reliably than a UUID.
 * A `staff` filter returns ONLY that staff's slots (the engine does the set membership, not
 * the agent). Each slot additionally carries `staff_name` and `available_staff` [{id,name}].
 *
 * E-3 readability (reduce hallucination surface): the response also carries `free_blocks`
 * (contiguous free runs collapsed into ranges with read-aloud labels, per day + staff) and
 * `has_availability` ({day: bool} for each requested day). `?compact=true` trims each slot
 * to the fields a caller needs to choose + book (day, start_label, end_label, time,
 * staff_name); the full slot shape is the DEFAULT so existing callers are unaffected. A
 * conversational caller should use compact=true + free_blocks. When staff is omitted, slots
 * across all qualified staff are returned. The window [from,to] is capped by the engine.
 *
 * AV-1 (ADDITIVE): the response also carries `start_windows` — contiguous runs of VALID START
 * times (per day; that staff when filtered, the union of all bookable staff otherwise), where
 * `until` is the LAST valid start, not the end of the free time, plus `step_minutes` and
 * read-aloud labels. Complete for the range (slots are never capped); `start_windows_truncated`
 * flags the defensive cap. `?at=HH:MM` (resolved against from's local day) adds `exact_time`
 * {can_start, staff[]} — the same membership test booking uses, so the check and booking agree.
 * See docs/machine-api-v1.md §1.12a.
 *
 * FASE 3 (ADDITIVE): slots are on the site's «Intervalo de horarios» (scheduling_config
 * .slot_interval_min). `exact_time` also carries `on_grid`, `step_minutes` and
 * `alternatives: {before, after}` — the nearest valid starts that day around `at`, for the
 * requested professional or any (null when none). Existing fields are unchanged.
 *
 * `?explain=true` (ADDITIVE, opt-in) adds an `explanation` block — WHY each requested
 * professional has or lacks slots per local day (site closed, off shift, a block with its
 * PUBLIC reason only, booked, the service does not fit, booking rules, or `multiple` /
 * `unknown`), the next real slot after the window and other professionals with slots. The
 * slots themselves are computed exactly as without it. See web/lib/availabilityExplanation.ts
 * and docs/scheduling-availability-explain.md. Without the flag the response is unchanged.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is availabilityTool (src/tools), shared with the engine.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(
    await availabilityTool(auth.auth, {
      site_id: p.get("site_id"),
      service_id: p.get("service_id"),
      service: p.get("service"),
      staff_id: p.get("staff_id"),
      staff: p.get("staff"),
      from: p.get("from"),
      to: p.get("to"),
      compact: p.get("compact"),
      explain: p.get("explain"),
      at: p.get("at"),
      tz: p.get("tz"),
      locale: p.get("locale"),
    }),
  );
}
