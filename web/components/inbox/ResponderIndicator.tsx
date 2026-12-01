import { MaiMascot } from "./MaiMascot";
import { StateChip } from "./InboxUi";
import { avatarText, firstName } from "@/lib/inboxPresent";

export type ResponderIndicatorState =
  | { kind: "bot"; label: string }
  | { kind: "person"; name: string | null; label: string }
  | { kind: "pending"; label: string }
  | { kind: "unavailable"; label: string };

/**
 * ux-1 C — who has the conversation, in the header's right-hand spot. The same element in both
 * themes (only tokens differ):
 *   bot        → the MAI mascot (32 px): idle blink + breath; while the pointer is over the
 *                conversation panel it morphs into the alert blob (static under reduced motion),
 *                «El bot está respondiendo»
 *   person     → that person's initials, «Atiende {nombre}»
 *   pending    → the existing warning chip («Necesita una persona»)
 *   unavailable→ a quiet chip (a native assistant that cannot answer)
 */
export function responderIndicatorState(input: {
  mode: "bot" | "pending" | "human";
  assignedName: string | null;
  assignedIsViewer: boolean;
  viewerName: string | null;
  /** A native (Meta) conversation: the pilot assistant, which may be unavailable. */
  nativeAssistant: "available" | "unavailable" | null;
}): ResponderIndicatorState {
  if (input.mode === "pending") return { kind: "pending", label: "Necesita una persona" };
  if (input.mode === "bot") {
    if (input.nativeAssistant === "unavailable") return { kind: "unavailable", label: "Asistente no disponible" };
    return { kind: "bot", label: input.nativeAssistant === "available" ? "El asistente está respondiendo" : "El bot está respondiendo" };
  }
  const name = input.assignedName ?? (input.assignedIsViewer ? input.viewerName : null);
  const first = firstName(name);
  return { kind: "person", name, label: first ? `Atiende ${first}` : input.assignedIsViewer ? "Atiendes tú" : "Atiende una persona" };
}

export function ResponderIndicator({ state }: { state: ResponderIndicatorState }) {
  if (state.kind === "bot") {
    return (
      <span data-ib-indicator="" data-kind="bot" className="inline-flex size-9 shrink-0 items-center justify-center md:size-8">
        <MaiMascot size={32} animated alertZone label={state.label} />
      </span>
    );
  }
  if (state.kind === "person") {
    return (
      <span data-ib-indicator="" data-kind="person" role="img" aria-label={state.label} title={state.label}
        className="inline-flex size-9 shrink-0 items-center justify-center md:size-8">
        <span aria-hidden className="inline-flex size-[26px] items-center justify-center rounded-full bg-ink text-[0.625rem] font-semibold text-ink-fg">
          {avatarText(state.name, "?") === "?" ? <PersonGlyph /> : avatarText(state.name, "?")}
        </span>
      </span>
    );
  }
  return (
    <span data-ib-indicator="" data-kind={state.kind} title={state.label} className="inline-flex shrink-0 items-center">
      <StateChip kind={state.kind === "pending" ? "pending" : "bot"}>{state.label}</StateChip>
    </span>
  );
}

function PersonGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden>
      <circle cx="8" cy="5.5" r="2.6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3 13.2c.8-2.3 2.7-3.5 5-3.5s4.2 1.2 5 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
