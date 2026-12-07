"use client";

/**
 * saas-2.4 — the pieces both views of «Conexión de WhatsApp» share.
 * Colour rule (docs/ui-redesign-crm-inbox.md): green / amber / red appear ONLY on status marks
 * (dots, step marks, the quality dot). Actions are ink; everything else is neutral.
 */
import type { ReactNode } from "react";
import { avatarColor } from "@/lib/avatarColor";
import type { QualityView } from "@worker/connections/types.js";
import { RelTime } from "@/components/outbound/kit";

export async function post(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: "Sin conexión. Vuelve a intentar." } };
  }
}

/** A wa.me link to MAI's team with the message already written; null when no number is configured. */
export function supportHref(phone: string | null, text: string): string | null {
  return phone ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}` : null;
}

function initials(name: string | null): string {
  // «Barbería de Prueba» → BP: the small joining words are not part of a business's initials.
  const words = (name ?? "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w && !/^(de|del|la|las|el|los|y|e|en)$/i.test(w));
  if (!words.length) return "#";
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/** The number as WhatsApp shows a business: picture disc, verified name, «Cuenta de empresa», number. */
export function BusinessProfile({ name, phone, aside }: { name: string | null; phone: string | null; aside?: ReactNode }) {
  const seed = phone ?? name ?? "";
  return (
    <div className="flex items-center gap-4" data-testid="wa-profile">
      <span
        aria-hidden
        className={`inline-flex size-14 shrink-0 select-none items-center justify-center rounded-full text-[1.0625rem] font-semibold ${initials(name) === "#" ? "bg-chip text-muted" : avatarColor(seed)}`}
      >
        {initials(name)}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[0.9375rem] font-semibold text-foreground">{name ?? "Tu negocio"}</p>
        <p className="text-xs text-muted">Cuenta de empresa de WhatsApp</p>
        <p className="mt-1 text-[1.25rem] font-semibold leading-tight tracking-[-0.01em] text-foreground [font-variant-numeric:tabular-nums]">
          {phone ?? "Número sin dato"}
        </p>
      </div>
      {aside ? <div className="shrink-0 self-start">{aside}</div> : null}
    </div>
  );
}

export type Mark = "ok" | "fail" | "warn" | "pending" | "running" | "current";

const DOT: Record<"ok" | "warn" | "fail" | "muted", string> = {
  ok: "bg-success",
  warn: "bg-warn",
  fail: "bg-danger",
  muted: "bg-faint",
};

/** A status line: a coloured dot and words. The words carry the meaning; the dot only repeats it. */
export function StatusLine({ tone, children }: { tone: keyof typeof DOT; children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-[0.8125rem] font-medium text-foreground" data-tone={tone}>
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${DOT[tone]}`} />
      {children}
    </p>
  );
}

/** A step / check mark, 22px. */
export function StepMark({ mark, n }: { mark: Mark; n?: number }) {
  const base = "inline-flex size-[22px] shrink-0 items-center justify-center rounded-full text-[0.6875rem] font-semibold";
  if (mark === "ok") {
    return (
      <span aria-label="Listo" className={`${base} bg-success/10 text-[var(--status-confirmed-fg)]`}>
        <svg viewBox="0 0 16 16" className="size-3" aria-hidden><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
    );
  }
  if (mark === "fail") {
    return (
      <span aria-label="Falló" className={`${base} bg-danger/10 text-[var(--status-no_show-fg)]`}>
        <svg viewBox="0 0 16 16" className="size-3" aria-hidden><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      </span>
    );
  }
  if (mark === "warn") return <span aria-label="Con aviso" className={`${base} bg-warn-soft text-warn`}>!</span>;
  if (mark === "running") return <span aria-label="Comprobando" className={`${base} border-2 border-line-strong border-r-transparent motion-safe:animate-spin`} />;
  if (mark === "current") return <span className={`${base} bg-ink text-ink-fg`}>{n}</span>;
  return <span aria-label="Pendiente" className={`${base} border border-dashed border-line-strong text-faint`}>{n ?? ""}</span>;
}

const QUALITY_TONE: Record<QualityView["level"], keyof typeof DOT> = { good: "ok", medium: "warn", risk: "fail", unrated: "muted" };

export function QualityRow({ quality, checkedAt, timeZone }: { quality: QualityView; checkedAt: string | null; timeZone: string }) {
  return (
    <div className="flex flex-col gap-1" data-testid="wa-quality" data-level={quality.level}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-[0.8125rem] text-muted">
          Calidad del número
          <span className="ml-2 inline-flex items-center gap-1.5 font-semibold text-foreground">
            <span aria-hidden className={`size-2 rounded-full ${DOT[QUALITY_TONE[quality.level]]}`} />
            {quality.label}
          </span>
        </p>
        {checkedAt ? (
          <p className="text-xs text-faint">
            Revisado <RelTime iso={checkedAt} timeZone={timeZone} />
          </p>
        ) : null}
      </div>
      <p className="max-w-prose text-[0.8125rem] text-muted">{quality.explanation}</p>
    </div>
  );
}

/** A side-panel card with a small heading. */
export function SidePanel({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section className="rounded-sch-card border border-line bg-surface p-4 sm:p-5" data-testid={testId}>
      <h2 className="text-[0.875rem] font-semibold text-foreground">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}
