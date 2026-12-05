"use client";

import { apptClientLabel } from "@/lib/apptClientLabel";
import { fmtTime } from "@/lib/siteCalendar";
import type { Appt, DayLane } from "../AgendaView";
import { STATE_WORD } from "./AgendaChrome";
import { agendaStateOf, AUTOMATION_TITLE, isAutomationOrigin } from "./status";
import { AutomationMark, StateTag } from "./StateTag";

/**
 * One appointment block on the Day grid (fase-2 A): painted in its SERVICE colour (`toneClass`
 * = `.u-svc-<key>`, ink chosen per colour for contrast), the status as a small tag, and the
 * static mascot in the top-right corner when an automation booked it. Its own module so the
 * real-layout test (test/unit/agendaBlocksLayout.test.ts) renders exactly what the Agenda draws.
 */
export function ApptCard({
  appt,
  toneClass,
  tz,
  top,
  height,
  lane,
  overlapping,
  conflict,
  selected,
  flash,
  dim = false,
  previewProps,
  onOpen,
  nowMs,
}: {
  appt: Appt;
  /** The Agenda's minute clock — «Sin cerrar» (D3) is read against it. */
  nowMs: number;
  toneClass: string;
  tz: string;
  top: number;
  height: number;
  /** Its slot in an overlap cluster — absent when nothing overlaps it. */
  lane?: DayLane;
  overlapping: boolean;
  /** Kept despite falling inside a block / break / outside hours — «Requiere revisión». */
  conflict?: boolean;
  selected: boolean;
  /** Just "located" from the detail panel — a brief ring so the eye finds it. */
  flash: boolean;
  /** Filtered out by state or search: still drawn (the time is taken), faded. */
  dim?: boolean;
  /** Hover / focus preview handlers + the data-appt-id the locate action looks for. */
  previewProps: Record<string, unknown>;
  onOpen: () => void;
}) {
  const cancelled = appt.status === "cancelled";
  const review = conflict || appt.review.length > 0;
  // Drawn as the approved «M_AI Agenda» capture. Its height IS its duration (HOUR_PX), so the
  // content adapts to the real space — nothing is grown to fit. At 88 px/h the breaks are the
  // capture's own:
  //   < 56px (< 40 min)   one line: name · range + the glyph (12.5px name under 30px)
  //   < 68px (40–48 min)  name / ● service
  //   ≥ 68px (≥ 49 min)   name / ● service / range   (no duration: the range says it)
  // The notices «!» (review) and «$» (pending charge) stay small, after the name. A narrow lane
  // drops the range first and keeps only the highest-priority mark, so nothing covers the name.
  // Everything else is in the preview (hover / keyboard focus) and the accessible label.
  const h = height - 3;
  const client = apptClientLabel(appt);
  // D3: a live appointment whose time already ended reads «Sin cerrar» (◷) — never closed by itself.
  const shown = agendaStateOf(appt, nowMs);
  const stateWord = STATE_WORD[shown] ?? appt.status;
  const range = `${fmtTime(appt.start_at, tz)}–${fmtTime(appt.service_end_at, tz)}`;
  const n = lane?.laneCount ?? 1;
  const rev = review && !cancelled;
  const pay = appt.payment_state === "pending" && !cancelled;
  const one = h < 56;
  const three = h >= 68;
  // The capture's 10px of breathing room, less only when the real height is tighter.
  const textH = three ? 53 : 35;
  const padY = one ? 0 : Math.max(4, Math.min(10, Math.floor((h - textH) / 2)));
  const bot = isAutomationOrigin(appt.origin);
  // Priority order: the first one is the one a narrow lane keeps; the status tag follows (a
  // narrow block keeps only a red / amber dot) and the mascot closes the corner.
  const marks = [
    ...(rev
      ? [
          <span key="rev" aria-hidden title="Requiere revisión" data-kind="rev" className="u-ag-mk">
            !
          </span>,
        ]
      : []),
    ...(pay
      ? [
          <span key="pay" aria-hidden title="Cobro pendiente" data-kind="pay" className="u-ag-mk">
            $
          </span>,
        ]
      : []),
    // A one-line block (< 40 min) keeps the name: the tag is its dot there (neutral states none),
    // the word stays in the tooltip and the accessible label.
    <StateTag key="st" state={shown} compact={one} />,
  ];
  return (
    <button
      type="button"
      onClick={onOpen}
      data-appt-card=""
      {...previewProps}
      aria-label={`${client}, ${fmtTime(appt.start_at, tz)} a ${fmtTime(appt.service_end_at, tz)}, ${appt.service_name}, ${stateWord}${appt.payment_state === "pending" ? ", cobro pendiente" : ""}${review ? ", requiere revisión" : ""}${overlapping ? ", solapamiento" : ""}${bot ? `, ${AUTOMATION_TITLE.toLocaleLowerCase("es")}` : ""}`}
      className={`u-appt2 ${toneClass} absolute flex flex-col items-stretch overflow-hidden text-left transition-[opacity,background,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--focus-edge)] ${
        one ? "justify-center pl-3 pr-2.5" : "justify-start gap-[3px] pl-3 pr-2.5"
      } ${selected || flash ? "shadow-[0_0_0_2px_var(--foreground)]" : ""} ${flash ? "u-ag-flash" : ""}`}
      data-status={appt.status}
      data-unclosed={shown === "unclosed" ? "" : undefined}
      data-marked={rev || pay ? "" : undefined}
      data-selected={selected || flash ? "" : undefined}
      style={{
        top: top + 1.5,
        height: h,
        left: `calc(${((lane?.lane ?? 0) / n) * 100}% + 3px)`,
        width: `calc(${100 / n}% - 6px)`,
        opacity: dim ? 0.28 : 1,
        paddingTop: padY,
        paddingBottom: padY,
      }}
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        <span className={`u-ag-c-name min-w-0 flex-1 truncate ${one && h < 30 ? "u-ag-c-name-sm" : ""} ${cancelled ? "line-through" : ""}`}>{client}</span>
        {one ? (
          <span data-drop-sm="" className="u-ag-c-sub shrink-0 tabular-nums">
            {range}
          </span>
        ) : null}
        <span className="u-ag-marks flex shrink-0 items-center gap-1">{marks}</span>
        {bot ? <AutomationMark /> : null}
      </span>
      {!one ? (
        <span className="u-ag-c-sub flex min-w-0 items-center gap-1.5">
          <span className="truncate">{appt.service_name}</span>
        </span>
      ) : null}
      {three ? (
        <span data-drop="" className="u-ag-c-sub truncate tabular-nums">
          {range}
        </span>
      ) : null}
    </button>
  );
}
