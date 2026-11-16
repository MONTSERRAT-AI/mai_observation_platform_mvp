"use client";

/**
 * hooks-2 — the «Envíos a otras apps» screen shell: the header card (title, tabs, one-line summary,
 * «Nueva automatización») in the pipeline style, and the active tab below. The ONLY outbound
 * component (with TriggerStepperPage) that touches next/navigation: the tabs never do — they get
 * callbacks. The URL is the state (?tab=…, and on Entregas its filters + the open delivery); the
 * server page parses it and hands it in as initial* props, which also arrive again after a
 * back/forward navigation, so the screen follows them.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { PageShell } from "@/components/ui/PageShell";
import { buttonClass } from "@/components/ui/controls";
import { COPY, PAGE_LABEL, PAGE_SUMMARY, TAB_LABEL, type OutboundTab, PRESETS_COPY } from "@/lib/outbound/labels";
import {
  ATTENTION_LABEL,
  filtersKey,
  screenHref,
  tabAttention,
  toFiltersParam,
  webhooksBase,
  type AttentionTone,
  type DeliveryFiltersParam,
} from "@/lib/outbound/screenNav";
import { useOutbound } from "./OutboundData";
import { TriggersTab } from "./TriggersTab";
import { DestinationsTab } from "./DestinationsTab";
import { DeliveriesTab } from "./DeliveriesTab";

const TABS: readonly OutboundTab[] = ["triggers", "destinations", "deliveries"];

export function OutboundScreen({
  initialTab,
  initialDeliveryId,
  initialDeliveryFilters,
}: {
  initialTab: OutboundTab;
  initialDeliveryId: string | null;
  initialDeliveryFilters: DeliveryFiltersParam;
}) {
  const router = useRouter();
  const { clientId, triggers, destinations, summary } = useOutbound();
  const base = webhooksBase(clientId);

  const [tab, setTab] = useState<OutboundTab>(initialTab);
  // Entregas filters: `mountFilters` are the ones the tab MOUNTS with (a remount — `mount` bump —
  // only when they change from OUTSIDE: a jump, a hand-picked tab, back/forward); `filters` are the
  // CURRENT ones, also updated by the tab itself (no remount) and written to the URL.
  const [deliveries, setDeliveries] = useState({ mountFilters: initialDeliveryFilters, filters: initialDeliveryFilters, mount: 0 });
  const [deliveryId, setDeliveryId] = useState<string | null>(initialDeliveryId);

  // Follow the URL when it changes under us (back/forward, a pasted link): the server page hands
  // the new values in as props. Our own replace() comes back with the values we already set, so
  // it changes nothing. (State adjusted during render, keyed by VALUE — not an effect.)
  const incomingKey = filtersKey(initialDeliveryFilters);
  const [seen, setSeen] = useState({ tab: initialTab, id: initialDeliveryId, key: incomingKey });
  if (seen.tab !== initialTab || seen.id !== initialDeliveryId || seen.key !== incomingKey) {
    setSeen({ tab: initialTab, id: initialDeliveryId, key: incomingKey });
    if (seen.tab !== initialTab) setTab(initialTab);
    if (seen.id !== initialDeliveryId) setDeliveryId(initialDeliveryId);
    if (seen.key !== incomingKey) {
      setDeliveries((cur) =>
        filtersKey(cur.filters) === incomingKey ? cur : { mountFilters: initialDeliveryFilters, filters: initialDeliveryFilters, mount: cur.mount + 1 },
      );
    }
  }

  const replace = useCallback(
    (next: { tab: OutboundTab; deliveryId: string | null; deliveryFilters: DeliveryFiltersParam }) =>
      router.replace(screenHref(clientId, next), { scroll: false }),
    [router, clientId],
  );

  const selectTab = (t: OutboundTab) => {
    if (t === tab) return;
    // A tab picked by hand opens clean: Entregas without the filters of a previous jump.
    const filters: DeliveryFiltersParam = {};
    setTab(t);
    setDeliveryId(null);
    setDeliveries((cur) => (filtersKey(cur.filters) === filtersKey(filters) ? cur : { mountFilters: filters, filters, mount: cur.mount + 1 }));
    replace({ tab: t, deliveryId: null, deliveryFilters: filters });
  };

  const onOpenDeliveries = useCallback(
    (f: { trigger_id?: string; destination_id?: string }) => {
      const filters: DeliveryFiltersParam = {};
      if (f.trigger_id) filters.trigger_id = f.trigger_id;
      if (f.destination_id) filters.destination_id = f.destination_id;
      setTab("deliveries");
      setDeliveryId(null);
      setDeliveries((cur) => ({ mountFilters: filters, filters, mount: cur.mount + 1 }));
      replace({ tab: "deliveries", deliveryId: null, deliveryFilters: filters });
    },
    [replace],
  );

  const onDeliveryOpenChange = useCallback(
    (id: string | null) => {
      setDeliveryId(id);
      replace({ tab: "deliveries", deliveryId: id, deliveryFilters: deliveries.filters });
    },
    [replace, deliveries.filters],
  );

  // A filter changed inside Entregas: keep it as the current set (no remount — the tab already
  // shows it) and write it to the URL, keeping the open delivery, if any.
  const onDeliveryFiltersChange = useCallback(
    (f: DeliveryFiltersParam) => {
      const filters = toFiltersParam(f);
      setDeliveries((cur) => ({ ...cur, filters }));
      replace({ tab: "deliveries", deliveryId, deliveryFilters: filters });
    },
    [replace, deliveryId],
  );

  const onNewTrigger = useCallback(() => router.push(`${base}/nueva`), [router, base]);
  const onEditTrigger = useCallback((id: string) => router.push(`${base}/editar/${encodeURIComponent(id)}`), [router, base]);

  const attention = useMemo(
    () =>
      tabAttention(
        triggers.state === "ready" ? triggers.data : null,
        destinations.state === "ready" ? destinations.data : null,
        summary.state === "ready" ? summary.data : null,
      ),
    [triggers, destinations, summary],
  );
  const toneOf = (t: OutboundTab): AttentionTone =>
    t === "triggers" ? attention.triggers : t === "destinations" ? attention.destinations : null;

  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-[var(--content-pad)]">
      <PageShell grow={false} clip={false}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 sm:px-4">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="u-page-title shrink-0 text-[17px] font-semibold tracking-[-0.02em] text-foreground">{PAGE_LABEL}</h1>
            <nav aria-label="Secciones de envíos" className="flex min-w-0 max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-chip p-0.5">
              {TABS.map((t) => (
                <TabButton key={t} active={tab === t} onClick={() => selectTab(t)} label={TAB_LABEL[t]} tone={toneOf(t)} />
              ))}
            </nav>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Link href={`${base}/plantillas`} className={buttonClass({ variant: "secondary", size: "sm" })}>
              {PRESETS_COPY.entry}
            </Link>
            <Link href={`${base}/nueva`} className={buttonClass({ variant: "primary", size: "sm" })}>
              {COPY.newTrigger}
            </Link>
          </div>
        </div>
        <p className="border-t border-line px-3 py-2 text-xs text-muted sm:px-4">{PAGE_SUMMARY}</p>
      </PageShell>

      <div className="flex min-h-0 flex-1 flex-col gap-[var(--content-pad)]">
        {tab === "triggers" ? (
          <TriggersTab onNewTrigger={onNewTrigger} onEditTrigger={onEditTrigger} onOpenDeliveries={onOpenDeliveries} />
        ) : tab === "destinations" ? (
          <DestinationsTab onOpenDeliveries={onOpenDeliveries} />
        ) : (
          <DeliveriesTab
            key={deliveries.mount}
            initialFilters={deliveries.mountFilters}
            initialDeliveryId={deliveryId}
            onDeliveryOpenChange={onDeliveryOpenChange}
            onFiltersChange={onDeliveryFiltersChange}
          />
        )}
      </div>
    </main>
  );
}

/** The pipeline's chip-track tab (PipelinePanel `Tab`), with an attention dot whose meaning is
 *  also in words (title + screen-reader text) — never colour alone. */
function TabButton({ active, onClick, label, tone }: { active: boolean; onClick: () => void; label: string; tone: AttentionTone }) {
  const said = tone ? ATTENTION_LABEL[tone] : undefined;
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      title={said}
      className={`u-focus flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${active ? "bg-surface text-foreground shadow-sm" : "text-muted hover:text-foreground"}`}
    >
      {tone ? <span aria-hidden className={`size-1.5 rounded-full ${tone === "danger" ? "bg-danger" : "bg-warn"}`} /> : null}
      {label}
      {said ? <span className="sr-only">{` (${said})`}</span> : null}
    </button>
  );
}
