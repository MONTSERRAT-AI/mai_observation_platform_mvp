import type { ReactNode } from "react";
import { personTitle } from "@/lib/ficha/rules";
import { maskRef } from "@worker/agentTurns/words.js";
import type { TurnContact } from "@worker/agentTurns/view.js";

/**
 * saas-5a — the small shared pieces of «Turnos del asistente» (server components).
 * Colour rule of the app (docs/ui-redesign-crm-inbox.md): green / amber / red only on status marks;
 * everything else neutral, actions ink.
 */

export type Tone = "ok" | "warn" | "fail" | "muted";

const DOT: Record<Tone, string> = { ok: "bg-success", warn: "bg-warn", fail: "bg-danger", muted: "bg-faint" };

export function Dot({ tone, className = "" }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${DOT[tone]} ${className}`} />;
}

/** The outcome: a dot and words (the words carry the meaning). */
export function OutcomeLine({ tone, label, reason, size = "sm" }: { tone: Tone; label: string; reason?: string | null; size?: "sm" | "md" }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5" data-tone={tone}>
      <span className={`flex items-center gap-2 font-medium text-foreground ${size === "md" ? "text-[0.9375rem]" : "text-[0.8125rem]"}`}>
        <Dot tone={tone} />
        {label}
      </span>
      {reason ? <span className={`text-muted ${size === "md" ? "pl-4 text-[0.8125rem]" : "pl-4 text-xs"}`}>{reason}</span> : null}
    </span>
  );
}

/** The customer's name the way the Inbox titles them, with the number masked underneath. */
export function contactWords(c: TurnContact): { title: string; sub: string | null } {
  const t = personTitle({ name: c.name, whatsappUsername: c.whatsappUsername });
  const masked = maskRef(c.ref);
  return t.placeholder ? { title: masked, sub: null } : { title: t.name, sub: masked };
}

export function timeFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("es-CO", { hour: "numeric", minute: "2-digit", timeZone });
}
export function secondsFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("es-CO", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone });
}
export function dayFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("es-CO", { weekday: "long", day: "numeric", month: "short", timeZone });
}

/** A label / value fact for the side panel. */
/** «núcleo@1 · barbería@1 · versión 3» — the configuration a turn ran with, in one wording. */
export function configWords(t: { coreVersion: string | null; packVersion: string | null; configVersionNo: number | null }): string {
  return [t.coreVersion?.replace("core@", "núcleo@"), t.packVersion?.replace("barberia@", "barbería@"), t.configVersionNo ? `versión ${t.configVersionNo}` : null].filter(Boolean).join(" · ");
}

/** «1 fallido» / «3 fallidos». */
export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function Fact({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2 [&+&]:border-t [&+&]:border-line">
      <dt className="text-[0.8125rem] text-muted">{label}</dt>
      <dd className="min-w-0 text-right text-[0.8125rem] font-medium text-foreground [font-variant-numeric:tabular-nums]" title={hint}>
        {children}
      </dd>
    </div>
  );
}

/** A collapsed block of raw data for MAI staff. */
export function RawBlock({ summary, value }: { summary: string; value: unknown }) {
  if (value === null || value === undefined || value === "") return null;
  let text: string;
  if (typeof value === "string") {
    try {
      text = JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      text = value;
    }
  } else {
    text = JSON.stringify(value, null, 2);
  }
  return (
    <details className="group mt-2">
      <summary className="u-focus inline-flex cursor-pointer select-none items-center gap-1 rounded text-xs font-medium text-muted hover:text-foreground">
        <svg viewBox="0 0 16 16" aria-hidden className="size-3 transition-transform group-open:rotate-90"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {summary}
      </summary>
      <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-subtle p-3 text-[0.75rem] leading-relaxed text-foreground">{text}</pre>
    </details>
  );
}

export const LINK_BTN =
  "u-focus inline-flex min-h-[44px] max-w-full items-center justify-center gap-2 rounded-sch-control border border-line-strong bg-surface px-3.5 py-2 text-center text-sm font-medium text-foreground transition-colors hover:bg-subtle lg:min-h-[36px] lg:py-1.5 lg:text-[13px]";
export const PRIMARY_BTN =
  "u-focus inline-flex h-[44px] shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-sch-control bg-ink px-3.5 text-sm font-semibold text-ink-fg transition-colors hover:bg-ink-hover lg:h-[36px] lg:text-[13px]";
