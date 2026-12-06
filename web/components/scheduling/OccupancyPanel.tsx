"use client";

import { useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { loadOccupancyDayAction } from "@/lib/occupancyActions";
import type { OccupancyScreenView } from "@/lib/occupancyScreen";
import { OccupancyScreen } from "./OccupancyScreen";

/**
 * fase-5 B — Ocupación, routed (docs/ux/occupancy.md): URL params in (period, pro, site, tab), router
 * pushes out, and the day detail through its server action. The screen itself is OccupancyScreen.
 */

/** The routed screen: URL params in, router pushes out. */
export function OccupancyPanel({ view }: { view: OccupancyScreenView }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, startTransition] = useTransition();
  const nav = (patch: Record<string, string | null | undefined>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined || v === "") p.delete(k);
      else p.set(k, v);
    }
    startTransition(() => router.push(p.size ? `${pathname}?${p}` : pathname, { scroll: false }));
  };
  return (
    <OccupancyScreen
      view={view}
      pending={pending}
      onPeriod={(key, from, to) => nav({ period: key === "this_month" ? null : key, from: key === "custom" ? from : null, to: key === "custom" ? to : null })}
      onPro={(pro) => nav({ pro })}
      onSite={(site) => nav({ site, pro: null })}
      onTab={(tab) => nav({ tab: tab === "general" ? null : tab })}
      onRetry={() => startTransition(() => router.refresh())}
      loadDay={(day) => loadOccupancyDayAction(view.clientId, day, view.siteId ?? undefined, view.pro ?? undefined)}
    />
  );
}
