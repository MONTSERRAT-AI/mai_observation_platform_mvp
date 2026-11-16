"use client";

/**
 * hooks-2 — one client-side data context for the «Envíos a otras apps» screens. Loads the registry,
 * triggers, destinations and the 7-day summary through the outbound API (each with its own loading /
 * error state), and exposes reloaders + local patchers so a row action updates instantly without a
 * full refetch. The page passes what only the server knows: the client id/name, the site timezone
 * and the client's catalog (services / staff / sites) for the filter pickers.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { outboundClient, type OutboundClient } from "@/lib/outbound/client";
import type { DestinationView, OutboundCatalog, Registry, RegistryEvent, Summary, SummaryRow, TriggerView } from "@/lib/outbound/types";

export type Loadable<T> = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; data: T };

export interface OutboundDataValue {
  clientId: string;
  clientName: string;
  timeZone: string;
  catalog: OutboundCatalog;
  api: OutboundClient;
  registry: Loadable<Registry>;
  triggers: Loadable<TriggerView[]>;
  destinations: Loadable<DestinationView[]>;
  summary: Loadable<Summary>;
  reloadRegistry: () => Promise<void>;
  reloadTriggers: () => Promise<void>;
  reloadDestinations: () => Promise<void>;
  reloadSummary: () => Promise<void>;
  reloadAll: () => Promise<void>;
  /** Replace (or insert) one row locally after a successful mutation. */
  upsertTrigger: (t: TriggerView) => void;
  removeTrigger: (id: string) => void;
  upsertDestination: (d: DestinationView) => void;
  removeDestination: (id: string) => void;
  /** Lookups (null while loading or when unknown). */
  eventDef: (type: string | null | undefined) => RegistryEvent | null;
  destinationById: (id: string | null | undefined) => DestinationView | null;
  triggerSummary: (id: string) => SummaryRow | null;
  destinationSummary: (id: string) => SummaryRow | null;
}

const Ctx = createContext<OutboundDataValue | null>(null);

export function useOutbound(): OutboundDataValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useOutbound must be used inside <OutboundDataProvider>");
  return v;
}

export function OutboundDataProvider({
  clientId,
  clientName,
  timeZone,
  catalog,
  children,
}: {
  clientId: string;
  clientName: string;
  timeZone: string;
  catalog: OutboundCatalog;
  children: ReactNode;
}) {
  const api = useMemo(() => outboundClient(clientId), [clientId]);
  const [registry, setRegistry] = useState<Loadable<Registry>>({ state: "loading" });
  const [triggers, setTriggers] = useState<Loadable<TriggerView[]>>({ state: "loading" });
  const [destinations, setDestinations] = useState<Loadable<DestinationView[]>>({ state: "loading" });
  const [summary, setSummary] = useState<Loadable<Summary>>({ state: "loading" });

  const reloadRegistry = useCallback(async () => {
    const r = await api.registry();
    setRegistry(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
  }, [api]);
  const reloadTriggers = useCallback(async () => {
    const r = await api.listTriggers();
    setTriggers(r.ok ? { state: "ready", data: r.data.triggers } : { state: "error", error: r.error });
  }, [api]);
  const reloadDestinations = useCallback(async () => {
    const r = await api.listDestinations();
    setDestinations(r.ok ? { state: "ready", data: r.data.destinations } : { state: "error", error: r.error });
  }, [api]);
  const reloadSummary = useCallback(async () => {
    const r = await api.summary();
    setSummary(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
  }, [api]);
  const reloadAll = useCallback(async () => {
    await Promise.all([reloadRegistry(), reloadTriggers(), reloadDestinations(), reloadSummary()]);
  }, [reloadRegistry, reloadTriggers, reloadDestinations, reloadSummary]);

  // First load: state is set only in the promise callbacks (never synchronously in the effect),
  // and a late reply after unmount / client switch is dropped.
  useEffect(() => {
    let alive = true;
    const settle = <T,>(set: (v: Loadable<T>) => void) => (r: { ok: true; data: T } | { ok: false; error: string }) => {
      if (alive) set(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
    };
    api.registry().then(settle<Registry>(setRegistry));
    api.listTriggers().then((r) => settle<TriggerView[]>(setTriggers)(r.ok ? { ok: true, data: r.data.triggers } : r));
    api.listDestinations().then((r) => settle<DestinationView[]>(setDestinations)(r.ok ? { ok: true, data: r.data.destinations } : r));
    api.summary().then(settle<Summary>(setSummary));
    return () => {
      alive = false;
    };
  }, [api]);

  const upsertTrigger = useCallback((t: TriggerView) => {
    setTriggers((cur) => {
      if (cur.state !== "ready") return cur;
      const i = cur.data.findIndex((x) => x.id === t.id);
      return { state: "ready", data: i < 0 ? [...cur.data, t] : cur.data.map((x) => (x.id === t.id ? t : x)) };
    });
  }, []);
  const removeTrigger = useCallback((id: string) => {
    setTriggers((cur) => (cur.state === "ready" ? { state: "ready", data: cur.data.filter((x) => x.id !== id) } : cur));
  }, []);
  const upsertDestination = useCallback((d: DestinationView) => {
    setDestinations((cur) => {
      if (cur.state !== "ready") return cur;
      const i = cur.data.findIndex((x) => x.id === d.id);
      return { state: "ready", data: i < 0 ? [...cur.data, d] : cur.data.map((x) => (x.id === d.id ? d : x)) };
    });
  }, []);
  const removeDestination = useCallback((id: string) => {
    setDestinations((cur) => (cur.state === "ready" ? { state: "ready", data: cur.data.filter((x) => x.id !== id) } : cur));
  }, []);

  const value = useMemo<OutboundDataValue>(() => {
    // Scheduled anchors resolve like events (by their payload type), so every step that reads the
    // catalog (filters, fields, WhatsApp params) works for both kinds.
    const events: RegistryEvent[] =
      registry.state === "ready"
        ? [
            ...registry.data.events,
            ...(registry.data.anchors ?? []).map((a) => ({
              type: a.type,
              label: a.type_label,
              description: a.description,
              entity: a.entity,
              fields: a.fields,
              default_fields: a.default_fields,
              filter_keys: a.filter_keys,
            })),
          ]
        : [];
    const dests = destinations.state === "ready" ? destinations.data : [];
    const sumT = summary.state === "ready" ? summary.data.triggers : [];
    const sumD = summary.state === "ready" ? summary.data.destinations : [];
    return {
      clientId,
      clientName,
      timeZone,
      catalog,
      api,
      registry,
      triggers,
      destinations,
      summary,
      reloadRegistry,
      reloadTriggers,
      reloadDestinations,
      reloadSummary,
      reloadAll,
      upsertTrigger,
      removeTrigger,
      upsertDestination,
      removeDestination,
      eventDef: (type) => (type ? (events.find((e) => e.type === type) ?? null) : null),
      destinationById: (id) => (id ? (dests.find((d) => d.id === id) ?? null) : null),
      triggerSummary: (id) => sumT.find((r) => r.id === id) ?? null,
      destinationSummary: (id) => sumD.find((r) => r.id === id) ?? null,
    };
  }, [clientId, clientName, timeZone, catalog, api, registry, triggers, destinations, summary, reloadRegistry, reloadTriggers, reloadDestinations, reloadSummary, reloadAll, upsertTrigger, removeTrigger, upsertDestination, removeDestination]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
