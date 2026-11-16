"use client";

/**
 * hooks-2 — the «Entregas» tab: every send to the client's destinations, newest first, with the
 * plain status of each one. Filters (Estado · Disparador · Destino · Fecha) sit in a pipeline-style
 * header that wraps on phones, each active filter shows as a removable chip, and «Cargar más» walks
 * the API's keyset cursor. A row opens the detail drawer (deep-linkable through `initialDeliveryId`;
 * the parent hears every open/close through `onDeliveryOpenChange`, and every filter change through
 * `onFiltersChange`, so it can keep the URL in step). A resend from the drawer is prepended to the
 * list only when it matches the active filters, and the drawer switches to it (unless the owner
 * closed the drawer while the resend was in flight).
 *
 * No navigation imports: the parent owns the URL.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/controls";
import { ListGroup, ListRow, ListTable, MobileGroup, MobileList, MobileRow, type ListColumn } from "@/components/ui/module/ListTable";
import { EmptyState, LoadError, SkeletonRows } from "@/components/ui/module/States";
import { useOutbound } from "@/components/outbound/OutboundData";
import { InlineError, RelTime, StatusChip, useToast } from "@/components/outbound/kit";
import { DELIVERY_COPY, DeliveryDrawer, type NamedDelivery } from "@/components/outbound/DeliveryDrawer";
import { COPY, DELIVERY_DISPLAY, DELIVERY_FILTERS, TEST_BADGE, deliveryDisplay, eventShort, type DeliveryFilterValue } from "@/lib/outbound/labels";
import { dayStartIso, exactTime, latencyLabel, nextDay, relativeTime } from "@/lib/outbound/format";
import type { DeliveryQuery } from "@/lib/outbound/client";
import type { DeliveryView } from "@/lib/outbound/types";

export interface DeliveryFilters {
  status: DeliveryFilterValue | "";
  trigger_id: string;
  destination_id: string;
  /** "YYYY-MM-DD" in the site timezone, or "". */
  day: string;
}

const EMPTY: DeliveryFilters = { status: "", trigger_id: "", destination_id: "", day: "" };
const STATUS_VALUES = new Set<string>(DELIVERY_FILTERS.map((f) => f.value));

function normalize(f?: { status?: string; trigger_id?: string; destination_id?: string; day?: string }): DeliveryFilters {
  return {
    status: f?.status && STATUS_VALUES.has(f.status) ? (f.status as DeliveryFilterValue) : "",
    trigger_id: f?.trigger_id ?? "",
    destination_id: f?.destination_id ?? "",
    day: f?.day && /^\d{4}-\d{2}-\d{2}$/.test(f.day) ? f.day : "",
  };
}

/** UI filters → API query (the day becomes [00:00, next 00:00) in the site timezone). */
export function deliveryQuery(f: DeliveryFilters, timeZone: string, cursor: string | null = null): DeliveryQuery {
  const q: DeliveryQuery = { status: f.status, cursor, limit: 50 };
  if (f.trigger_id) q.trigger_id = f.trigger_id;
  if (f.destination_id) q.destination_id = f.destination_id;
  if (f.day) {
    q.from = dayStartIso(f.day, timeZone) ?? undefined;
    q.to = dayStartIso(nextDay(f.day), timeZone) ?? undefined;
  }
  return q;
}

/**
 * Does a delivery belong in the list the API would return for these filters? The client-side twin of
 * the deliveries query: `test` = tests only; `retrying` = waiting for / in flight on a 2nd+ attempt
 * (RETRYING_SQL — a fresh pending row with 0 attempts is «En cola», not retrying); any other status
 * is the raw status (tests included); the day is [00:00, next 00:00) in the site timezone.
 */
export function matchesDeliveryFilters(
  d: Pick<DeliveryView, "status" | "attempt_count" | "is_test" | "trigger_id" | "destination_id" | "created_at">,
  f: DeliveryFilters,
  timeZone: string,
): boolean {
  if (f.status === "test") {
    if (!d.is_test) return false;
  } else if (f.status === "retrying") {
    const retrying = (d.status === "pending" && d.attempt_count > 0) || (d.status === "sending" && d.attempt_count > 1);
    if (!retrying) return false;
  } else if (f.status && d.status !== f.status) return false;
  if (f.trigger_id && d.trigger_id !== f.trigger_id) return false;
  if (f.destination_id && d.destination_id !== f.destination_id) return false;
  if (f.day) {
    const t = Date.parse(d.created_at);
    const from = dayStartIso(f.day, timeZone);
    const to = dayStartIso(nextDay(f.day), timeZone);
    if (Number.isNaN(t)) return false;
    if (from && t < Date.parse(from)) return false;
    if (to && t >= Date.parse(to)) return false;
  }
  return true;
}

const hasFilters = (f: DeliveryFilters) => Boolean(f.status || f.trigger_id || f.destination_id || f.day);

type ListState =
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ready"; rows: NamedDelivery[]; cursor: string | null };

/** A page can come back empty with a cursor (keyset): follow it a few times before giving up. */
const MAX_EMPTY_FOLLOW = 3;

const COLUMNS: ListColumn[] = [
  { key: "event", label: "Evento", className: "w-[22%]" },
  { key: "time", label: "Hora", className: "w-[11%]" },
  { key: "trigger", label: "Disparador", className: "w-[17%] hidden lg:table-cell" },
  { key: "destination", label: "Destino", className: "w-[15%]" },
  { key: "status", label: "Estado", className: "w-[17%]" },
  { key: "code", label: "Respuesta", align: "right", className: "w-[8%]" },
  { key: "latency", label: "Tiempo", align: "right", className: "w-[8%] hidden lg:table-cell" },
  { key: "attempts", label: "Intentos", align: "right", className: "w-[7%]" },
];

const SELECT = "u-focus h-[34px] max-w-[12rem] rounded-lg border border-line-strong bg-surface px-2.5 text-xs text-foreground outline-none transition focus:border-foreground";

export function DeliveriesTab({
  initialFilters,
  initialDeliveryId = null,
  onDeliveryOpenChange,
  onFiltersChange,
}: {
  initialFilters?: { status?: string; trigger_id?: string; destination_id?: string; day?: string };
  initialDeliveryId?: string | null;
  onDeliveryOpenChange?: (id: string | null) => void;
  /** Every filter change made inside the tab (the parent writes it to the URL). */
  onFiltersChange?: (filters: DeliveryFilters) => void;
}) {
  const { api, timeZone, triggers, destinations, eventDef, destinationById } = useOutbound();
  const { toast, show } = useToast();

  // A new filter set from the parent (e.g. «Ver entregas» on a trigger) replaces the current one.
  const initialKey = JSON.stringify(normalize(initialFilters));
  const [seenKey, setSeenKey] = useState(initialKey);
  const [filters, setFilters] = useState<DeliveryFilters>(() => normalize(initialFilters));
  const [list, setList] = useState<ListState>({ state: "loading" });
  if (seenKey !== initialKey) {
    setSeenKey(initialKey);
    setFilters(normalize(initialFilters));
    setList({ state: "loading" });
  }

  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [openId, setOpenId] = useState<string | null>(initialDeliveryId);
  // The parent may change the deep link (back/forward): follow it.
  const [seenOpen, setSeenOpen] = useState<string | null>(initialDeliveryId);
  if (seenOpen !== initialDeliveryId) {
    setSeenOpen(initialDeliveryId);
    setOpenId(initialDeliveryId);
  }
  const seq = useRef(0);

  /** Fetch one page, following empty pages that still carry a cursor. */
  const fetchPage = useCallback(
    async (f: DeliveryFilters, cursor: string | null) => {
      let cur = cursor;
      for (let i = 0; ; i++) {
        const r = await api.listDeliveries(deliveryQuery(f, timeZone, cur));
        if (!r.ok) return r;
        if (r.data.deliveries.length > 0 || !r.data.next_cursor || i >= MAX_EMPTY_FOLLOW) return r;
        cur = r.data.next_cursor;
      }
    },
    [api, timeZone],
  );

  useEffect(() => {
    const mine = ++seq.current;
    fetchPage(filters, null).then((r) => {
      if (mine !== seq.current) return;
      setMoreError(null);
      setList(r.ok ? { state: "ready", rows: r.data.deliveries as NamedDelivery[], cursor: r.data.next_cursor } : { state: "error", error: r.error });
    });
  }, [fetchPage, filters, reloadTick]);

  const reload = () => {
    setList({ state: "loading" });
    setReloadTick((n) => n + 1);
  };

  const apply = (patch: Partial<DeliveryFilters>) => {
    const next = { ...filters, ...patch };
    setList({ state: "loading" });
    setFilters(next);
    onFiltersChange?.(next);
  };

  async function loadMore() {
    if (list.state !== "ready" || !list.cursor) return;
    const mine = seq.current;
    setMoreBusy(true);
    setMoreError(null);
    const r = await fetchPage(filters, list.cursor);
    setMoreBusy(false);
    if (mine !== seq.current) return;
    if (!r.ok) return setMoreError(r.error);
    setList((cur) => {
      if (cur.state !== "ready") return cur;
      const have = new Set(cur.rows.map((x) => x.id));
      const fresh = (r.data.deliveries as NamedDelivery[]).filter((x) => !have.has(x.id));
      return { state: "ready", rows: [...cur.rows, ...fresh], cursor: r.data.next_cursor };
    });
  }

  const open = (id: string | null) => {
    setOpenId(id);
    onDeliveryOpenChange?.(id);
  };

  /** A resend succeeded. The new row joins the list only if the active filters would return it
   *  (a fresh «En cola» row never belongs under «Fallida» or an earlier day); the drawer switches to
   *  it only if the owner has not closed the drawer meanwhile. The toast always confirms. */
  const onResent = (created: DeliveryView, drawerOpen: boolean) => {
    if (matchesDeliveryFilters(created, filters, timeZone)) {
      setList((cur) => (cur.state === "ready" ? { ...cur, rows: [created as NamedDelivery, ...cur.rows.filter((x) => x.id !== created.id)] } : cur));
    }
    if (drawerOpen) open(created.id);
    show(DELIVERY_COPY.resendQueued);
  };

  // ── filter options + chips ──
  const triggerList = triggers.state === "ready" ? triggers.data : [];
  const destList = destinations.state === "ready" ? destinations.data : [];
  const triggerOpts = triggerList.map((t) => ({ value: t.id, label: t.name }));
  if (filters.trigger_id && !triggerOpts.some((o) => o.value === filters.trigger_id)) triggerOpts.push({ value: filters.trigger_id, label: "Otro disparador" });
  const destOpts = destList.map((d) => ({ value: d.id, label: d.name }));
  if (filters.destination_id && !destOpts.some((o) => o.value === filters.destination_id)) destOpts.push({ value: filters.destination_id, label: "Otro destino" });

  const chips: { id: string; label: string; patch: Partial<DeliveryFilters> }[] = [];
  if (filters.status) chips.push({ id: "status", label: `Estado: ${DELIVERY_FILTERS.find((x) => x.value === filters.status)?.label}`, patch: { status: "" } });
  if (filters.trigger_id) chips.push({ id: "trigger", label: `Disparador: ${triggerOpts.find((o) => o.value === filters.trigger_id)?.label}`, patch: { trigger_id: "" } });
  if (filters.destination_id) chips.push({ id: "dest", label: `Destino: ${destOpts.find((o) => o.value === filters.destination_id)?.label}`, patch: { destination_id: "" } });
  if (filters.day) chips.push({ id: "day", label: `Fecha: ${dayLabel(filters.day)}`, patch: { day: "" } });

  // ── row presentation ──
  const rowView = (d: NamedDelivery) => {
    const display = deliveryDisplay(d, destinationById(d.destination_id)?.status);
    return {
      label: eventDef(d.event_type)?.label ?? eventShort(d.event_type),
      trigger: d.trigger_name ?? (d.is_test ? TEST_BADGE : "—"),
      destination: d.destination_name ?? destinationById(d.destination_id)?.name ?? "—",
      chip: <StatusChip tone={DELIVERY_DISPLAY[display].tone}>{DELIVERY_DISPLAY[display].label}</StatusChip>,
      testBadge: d.is_test ? <StatusChip tone="muted">{TEST_BADGE}</StatusChip> : null,
      code: d.last_status_code === null ? "—" : String(d.last_status_code),
      // hooks-3: why it was not sent («La cita se canceló.», «Caía en el horario de silencio…»).
      reason: (d.status === "cancelled" || d.status === "expired") && d.last_error ? d.last_error : null,
    };
  };

  return (
    <div className="flex flex-col">
      {/* Filters — one row that wraps on phones. */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5 sm:px-4" role="group" aria-label="Filtrar entregas">
        <FilterSelect label="Estado" value={filters.status} onChange={(v) => apply({ status: v as DeliveryFilterValue | "" })} options={[{ value: "", label: "Todas las entregas" }, ...DELIVERY_FILTERS.map((x) => ({ value: x.value, label: x.label }))]} />
        <FilterSelect label="Disparador" value={filters.trigger_id} onChange={(v) => apply({ trigger_id: v })} options={[{ value: "", label: "Todos los disparadores" }, ...triggerOpts]} />
        <FilterSelect label="Destino" value={filters.destination_id} onChange={(v) => apply({ destination_id: v })} options={[{ value: "", label: "Todos los destinos" }, ...destOpts]} />
        <label className="flex items-center">
          <span className="sr-only">Fecha</span>
          <input type="date" aria-label="Fecha" value={filters.day} onChange={(e) => apply({ day: e.target.value })} className={SELECT} />
        </label>
        <Button size="sm" variant="tertiary" className="ml-auto" onClick={reload} disabled={list.state === "loading"}>
          Actualizar
        </Button>
      </div>
      {chips.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2 sm:px-4" role="group" aria-label="Filtros activos">
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              onClick={() => apply(chip.patch)}
              className="u-focus inline-flex items-center gap-1 rounded-full border border-line-strong bg-subtle py-1 pl-2.5 pr-1.5 text-[0.6875rem] font-medium text-foreground transition hover:bg-chip"
            >
              <span className="max-w-[16rem] truncate">{chip.label}</span>
              <span aria-hidden className="text-faint">×</span>
              <span className="sr-only">Quitar este filtro</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => apply(EMPTY)}
            className="u-focus ml-0.5 text-[0.6875rem] font-medium text-muted underline-offset-2 transition hover:text-foreground hover:underline"
          >
            Quitar filtros
          </button>
        </div>
      ) : null}

      {list.state === "loading" ? (
        <SkeletonRows label="Cargando entregas…" />
      ) : list.state === "error" ? (
        <LoadError body={list.error}>
          <Button size="sm" onClick={reload}>
            {COPY.retry}
          </Button>
        </LoadError>
      ) : list.rows.length === 0 ? (
        hasFilters(filters) ? (
          <EmptyState title="Sin resultados" body={COPY.noDeliveryResults}>
            <Button size="sm" onClick={() => apply(EMPTY)}>
              Quitar filtros
            </Button>
          </EmptyState>
        ) : (
          <EmptyState title={COPY.emptyDeliveriesTitle} body={COPY.emptyDeliveriesBody} />
        )
      ) : (
        <>
          <ListTable label="Entregas" columns={COLUMNS} withMenu={false}>
            <ListGroup span={COLUMNS.length}>
              {list.rows.map((d) => {
                const v = rowView(d);
                return (
                  <ListRow
                    key={d.id}
                    columns={COLUMNS}
                    name={v.label}
                    openLabel="Ver entrega"
                    openKey={d.id}
                    onOpen={() => open(d.id)}
                    cells={[
                      v.label,
                      <RelTime key="t" iso={d.created_at} timeZone={timeZone} className="text-muted" />,
                      v.trigger,
                      v.destination,
                      // Wraps instead of clipping: at md widths chip + «Prueba» don't fit on one line.
                      <span key="s" className="flex flex-wrap items-center gap-1 whitespace-normal py-1" data-testid="delivery-status">
                        {v.chip}
                        {v.testBadge}
                        {v.reason ? (
                          <span className="block w-full text-xs leading-snug text-muted" data-testid="delivery-reason">
                            {v.reason}
                          </span>
                        ) : null}
                      </span>,
                      <span key="c" className="tabular-nums">{v.code}</span>,
                      <span key="l" className="tabular-nums text-muted">{latencyLabel(d.last_latency_ms)}</span>,
                      <span key="a" className="tabular-nums">{d.attempt_count}</span>,
                    ]}
                  />
                );
              })}
            </ListGroup>
          </ListTable>

          <MobileList>
            <MobileGroup>
              {list.rows.map((d) => {
                const v = rowView(d);
                return (
                  <MobileRow
                    key={d.id}
                    title={v.label}
                    openLabel="Ver entrega"
                    openKey={d.id}
                    onOpen={() => open(d.id)}
                    badges={
                      <>
                        {v.chip}
                        {v.testBadge}
                      </>
                    }
                    subtitle={
                      <>
                        <TapTime iso={d.created_at} timeZone={timeZone} />
                        {` · ${v.destination} · ${v.code}`}
                        {v.reason ? <span className="block text-xs text-muted">{v.reason}</span> : null}
                      </>
                    }
                  />
                );
              })}
            </MobileGroup>
          </MobileList>

          <div className="flex flex-col items-center gap-2 px-4 pb-5 pt-2">
            {moreError ? <InlineError onRetry={loadMore}>{moreError}</InlineError> : null}
            {list.cursor ? (
              <Button size="sm" onClick={loadMore} loading={moreBusy} loadingLabel="Cargando…">
                Cargar más
              </Button>
            ) : (
              <p className="text-[0.7812rem] text-muted">
                {list.rows.length === 1 ? "1 entrega" : `${list.rows.length} entregas`}
              </p>
            )}
          </div>
        </>
      )}

      {openId ? (
        <DeliveryDrawer key={openId} deliveryId={openId} onClose={() => open(null)} onOpenDelivery={(id) => open(id)} onResent={onResent} />
      ) : null}
      {toast}
    </div>
  );
}

/**
 * The phone row's time: relative, and a TAP shows the exact time in place (phones have no hover) —
 * the same behaviour as kit's RelTime. Not a <button>: the whole MobileRow is already one, and a
 * button can't nest in a button. The tap stops propagation, so tapping anywhere else on the row
 * still opens the drawer. Screen readers get the row's own label; the drawer states the exact time.
 */
function TapTime({ iso, timeZone }: { iso: string; timeZone: string }) {
  const [exact, setExact] = useState(false);
  const full = exactTime(iso, timeZone, { withSeconds: true });
  return (
    <span
      data-testid="row-time"
      title={full}
      onClick={(e) => {
        e.stopPropagation();
        setExact((v) => !v);
      }}
      className="relative z-[1] tabular-nums"
    >
      <time dateTime={iso} suppressHydrationWarning>
        {exact ? full : relativeTime(iso, undefined, timeZone)}
      </time>
    </span>
  );
}

function FilterSelect({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  return (
    <label className="flex items-center">
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className={SELECT}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** "16 nov 2026" from "2026-11-16" (a calendar day, no timezone shift). */
function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  try {
    return new Intl.DateTimeFormat("es-CO", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d))).replace(/\./g, "");
  } catch {
    return day;
  }
}
