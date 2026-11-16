"use client";

/**
 * hooks-3 — «Plantillas listas»: the ready-made automations as cards. Choosing one opens the stepper
 * prefilled (/webhooks/nueva?plantilla=<key>); the owner still picks the destination and pastes their
 * own approved WhatsApp template. No next/navigation here (DOM-testable): `hrefFor` builds links.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button, buttonClass } from "@/components/ui/controls";
import { LoadError, SkeletonRows } from "@/components/ui/module/States";
import { PRESETS_COPY, shortOffset } from "@/lib/outbound/labels";
import type { OutboundPreset } from "@/lib/outbound/types";
import { useOutbound } from "./OutboundData";

type Load = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; presets: OutboundPreset[] };

function facts(p: OutboundPreset): string[] {
  const out = [`${shortOffset(p.schedule.offset_minutes)} ${p.schedule.anchor === "appointment.starts_at" ? "de la cita" : "de completarla"}`];
  if (p.schedule.quiet_hours) out.push(`no de noche (${p.schedule.quiet_hours.start}–${p.schedule.quiet_hours.end})`);
  if (p.whatsapp.quick_reply_payloads.length) out.push(`${p.whatsapp.quick_reply_payloads.length} botones`);
  return out;
}

export function PresetPicker({ hrefFor, onBack }: { hrefFor: (key: string) => string; onBack?: () => void }) {
  const { api } = useOutbound();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let live = true;
    void api.presets().then((r) => {
      if (live) setLoad(r.ok ? { state: "ready", presets: r.data.presets } : { state: "error", error: r.error });
    });
    return () => {
      live = false;
    };
  }, [api, nonce]);

  return (
    <section aria-labelledby="presets-title" className="mx-auto flex w-full max-w-[64rem] flex-col gap-4 px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 id="presets-title" className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">
            {PRESETS_COPY.title}
          </h1>
          <p className="mt-1 max-w-prose text-[0.8125rem] text-muted">{PRESETS_COPY.summary}</p>
        </div>
        {onBack ? (
          <Button variant="tertiary" size="sm" onClick={onBack}>
            {PRESETS_COPY.back}
          </Button>
        ) : null}
      </header>
      {load.state === "loading" ? (
        <SkeletonRows rows={2} />
      ) : load.state === "error" ? (
        <LoadError body={load.error || PRESETS_COPY.loadError}>
          <Button onClick={() => setNonce((n) => n + 1)}>Reintentar</Button>
        </LoadError>
      ) : (
        <ul className="m-0 grid list-none gap-3 p-0 md:grid-cols-2">
          {load.presets.map((p) => (
            <li key={p.key} className="flex flex-col gap-3 rounded-sch-card border border-line bg-surface px-4 py-4">
              <div>
                <h2 className="text-[0.9375rem] font-semibold text-foreground">{p.label}</h2>
                <p className="mt-1 text-[0.8125rem] leading-relaxed text-muted">{p.description}</p>
              </div>
              <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                {facts(p).map((f) => (
                  <li key={f} className="rounded-full bg-chip px-2 py-0.5 text-xs text-muted">
                    {f}
                  </li>
                ))}
              </ul>
              <div className="mt-auto">
                <Link href={hrefFor(p.key)} className={buttonClass({ variant: "primary", size: "sm" })}>
                  {PRESETS_COPY.use}
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
