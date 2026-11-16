"use client";

/**
 * hooks-2 — the small shared pieces every outbound screen uses, built on the existing design tokens
 * (no new colours): status chip, relative time with the exact time on hover/tap, a copyable code
 * block, an inline switch, a page toast, and the ONE-TIME SECRET panel.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "@/components/ui/controls";
import { SWITCH } from "@/components/ui/module/FormKit";
import { useFocusTrap } from "@/components/ui/Overlay";
import { COPY, type ChipToneKey } from "@/lib/outbound/labels";
import { exactTime, relativeTime } from "@/lib/outbound/format";

// ── status chip ─────────────────────────────────────────────────────────────

// The success/error TEXT uses the existing darker state inks (--status-confirmed-fg /
// --status-no_show-fg), not --success/--danger: at 11px on their 10% tint the raw tokens are
// 4.38:1 / 4.13:1 in light mode (below AA). The inks give 6.28:1 / 6.36:1 on white (5.56 / 5.63 on
// the canvas) and 9.68:1 / 8.35:1 in dark mode. Tint + border keep the semantic tokens.
const TONE: Record<ChipToneKey, string> = {
  success: "border-success/35 bg-success/10 text-[var(--status-confirmed-fg)]",
  warn: "border-warn/35 bg-warn-soft text-warn",
  // Red = needs action. The `danger` token (not the brand-red Chip tone, which means selection).
  error: "border-danger/35 bg-danger/10 text-[var(--status-no_show-fg)]",
  muted: "border-line-strong bg-transparent text-muted",
  neutral: "border-line-strong bg-chip text-foreground",
};

/** Text always carries the status; colour only reinforces it. */
export function StatusChip({ tone, children, title }: { tone: ChipToneKey; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      data-tone={tone}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-[0.1rem] text-[0.6875rem] font-medium leading-4 ${TONE[tone]}`}
    >
      {children}
    </span>
  );
}

// ── time ─────────────────────────────────────────────────────────────────────

/** "hace 3 min"; the exact time (site timezone) on hover, and on tap (phones have no hover). */
export function RelTime({ iso, timeZone, className = "" }: { iso: string | null; timeZone: string; className?: string }) {
  const [exact, setExact] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return <span className={`text-faint ${className}`}>—</span>;
  const full = exactTime(iso, timeZone, { withSeconds: true });
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setExact((v) => !v);
      }}
      title={full}
      aria-label={`${relativeTime(iso, undefined, timeZone)} (${full})`}
      className={`u-focus relative z-[1] whitespace-nowrap rounded-sm text-left tabular-nums ${className}`}
    >
      <time dateTime={iso} suppressHydrationWarning>
        {exact ? full : relativeTime(iso, undefined, timeZone)}
      </time>
    </button>
  );
}

/** "Próximo intento en 10 min". A retry whose time has passed (the worker picks it up within a few
 *  seconds) reads «en un momento», never «hace 3 min». */
export function NextAttempt({ iso, timeZone }: { iso: string; timeZone: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const due = new Date(iso).getTime() <= now;
  return (
    <span data-testid="next-attempt">
      Próximo intento {due ? <span title={exactTime(iso, timeZone, { withSeconds: true })}>en un momento</span> : <RelTime iso={iso} timeZone={timeZone} />}
    </span>
  );
}

// ── copy ─────────────────────────────────────────────────────────────────────

/** Writes inside the click handler (Safari refuses clipboard writes after an await). */
export function useCopy(): [state: "idle" | "copied" | "failed", copy: (text: string) => void] {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copy = useCallback((text: string) => {
    if (timer.current) clearTimeout(timer.current);
    let p: Promise<void>;
    try {
      p = navigator.clipboard.writeText(text);
    } catch {
      p = Promise.reject(new Error("no clipboard"));
    }
    p.then(
      () => setState("copied"),
      () => setState("failed"),
    ).finally(() => {
      timer.current = setTimeout(() => setState("idle"), 2500);
    });
  }, []);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return [state, copy];
}

export function CopyButton({ text, label = "Copiar", size = "sm" }: { text: string; label?: string; size?: "sm" | "md" }) {
  const [state, copy] = useCopy();
  return (
    <span className="inline-flex items-center gap-2">
      <Button type="button" size={size} variant="secondary" onClick={() => copy(text)}>
        {state === "copied" ? "Copiado ✓" : label}
      </Button>
      <span aria-live="polite" className="sr-only">
        {state === "copied" ? "Copiado." : state === "failed" ? "No se pudo copiar; selecciónalo y cópialo a mano." : ""}
      </span>
    </span>
  );
}

/** A read-only code block with a copy button. `copyText` defaults to what is shown. */
export function CodeBlock({
  code,
  copyText,
  label,
  maxHeight = "22rem",
  wrap = false,
}: {
  code: string;
  copyText?: string;
  label: string;
  maxHeight?: string;
  wrap?: boolean;
}) {
  return (
    <figure className="overflow-hidden rounded-lg border border-line bg-subtle">
      <figcaption className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        <span className="text-[0.6875rem] font-medium text-muted">{label}</span>
        <CopyButton text={copyText ?? code} />
      </figcaption>
      <pre
        tabIndex={0}
        aria-label={label}
        style={{ maxHeight }}
        className={`u-focus overflow-auto px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed text-foreground ${wrap ? "whitespace-pre-wrap break-all" : ""}`}
      >
        <code>{code}</code>
      </pre>
    </figure>
  );
}

// ── switch ───────────────────────────────────────────────────────────────────

/**
 * A bare on/off switch for a table row (the label is for screen readers). While its request is in
 * flight it is NOT `disabled` — disabling the focused input drops keyboard focus to <body>. It
 * stays focusable, says it is busy (aria-busy + aria-disabled) and ignores further toggles.
 */
export function InlineSwitch({
  checked,
  onChange,
  label,
  disabled,
  busy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <input
      type="checkbox"
      role="switch"
      aria-label={label}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      checked={checked}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        // A click while busy would flip the native checkbox before React re-renders it.
        if (busy) e.preventDefault();
      }}
      onChange={(e) => {
        if (busy) return;
        onChange(e.target.checked);
      }}
      className={`${SWITCH} relative z-[1] ${busy ? "opacity-60" : ""}`}
    />
  );
}

// ── toast ────────────────────────────────────────────────────────────────────

/** One page-level toast (the HoursScreen pattern). `show("Destino pausado")`. */
export function useToast(): { toast: ReactNode; show: (msg: string) => void } {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = useCallback((m: string) => {
    if (timer.current) clearTimeout(timer.current);
    setMsg(m);
    timer.current = setTimeout(() => setMsg(null), 3200);
  }, []);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const toast = (
    <div aria-live="polite" role="status" className="pointer-events-none fixed inset-x-0 bottom-6 z-[90] flex justify-center px-4">
      {msg ? (
        <div className="flex min-h-[44px] items-center gap-2 rounded-sch-control bg-foreground px-4 text-sm text-background shadow-[var(--shadow-float)]">
          <span aria-hidden>✓</span>
          {msg}
        </div>
      ) : null}
    </div>
  );
  return { toast, show };
}

// ── one-time secret ──────────────────────────────────────────────────────────

/**
 * Shows a destination's signing secret ONCE (after create or rotate). It cannot be dismissed by
 * Escape, the backdrop, or anything but the explicit «Ya la guardé».
 */
export function SecretPanel({
  secret,
  destinationName,
  rotated = false,
  onDone,
}: {
  secret: string;
  destinationName: string;
  rotated?: boolean;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // Escape is a no-op: the only way out is «Ya la guardé».
  useFocusTrap(ref as RefObject<HTMLElement | null>, { active: true, onClose: () => {} });
  const [state, copy] = useCopy();
  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center sm:items-center sm:p-4">
      <div aria-hidden className="absolute inset-0 bg-black/40" />
      <div
        ref={ref}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="secret-title"
        aria-describedby="secret-warning"
        tabIndex={-1}
        className="relative w-full max-w-md rounded-t-2xl border border-line bg-popover p-5 text-popover-foreground shadow-[0_16px_40px_rgba(18,21,27,0.2)] sm:rounded-2xl sm:p-6"
      >
        <h2 id="secret-title" className="text-base font-semibold text-foreground">
          {rotated ? "Nueva clave para firmar" : COPY.secretTitle}
        </h2>
        <p className="mt-1 text-[0.8125rem] text-muted">
          {rotated
            ? `La clave anterior de ${destinationName} sigue funcionando 24 horas. Cámbiala en tu automatización antes de que venza.`
            : `Con esta clave tu automatización comprueba que los datos de ${destinationName} vienen de MAI.`}
        </p>
        <input
          readOnly
          value={secret}
          aria-label="Clave para firmar"
          onFocus={(e) => e.currentTarget.select()}
          className="u-mono mt-4 w-full rounded-sch-control border border-line bg-background px-2.5 py-2 text-[0.75rem] text-foreground"
        />
        <div className="mt-3 flex items-center gap-2">
          <Button type="button" variant="secondary" onClick={() => copy(secret)}>
            {state === "copied" ? "Copiada ✓" : "Copiar clave"}
          </Button>
          <span aria-live="polite" className="text-xs text-muted">
            {state === "failed" ? "No se pudo copiar; selecciónala y cópiala a mano." : ""}
          </span>
        </div>
        <p id="secret-warning" role="status" className="mt-4 rounded-sch-control bg-warn-soft px-3.5 py-2.5 text-[0.8125rem] font-medium text-warn">
          {COPY.secretWarning}
        </p>
        <div className="mt-5 flex justify-end">
          <Button type="button" variant="primary" onClick={onDone} data-autofocus>
            {COPY.secretSaved}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── async states ─────────────────────────────────────────────────────────────

export function InlineError({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-[var(--status-no_show-fg)]">
      <span className="min-w-0 flex-1">{children}</span>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="u-focus rounded-md px-2 py-1 text-xs font-medium underline underline-offset-2">
          {COPY.retry}
        </button>
      ) : null}
    </div>
  );
}
