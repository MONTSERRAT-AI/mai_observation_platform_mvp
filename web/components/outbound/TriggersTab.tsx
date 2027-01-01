"use client";

/**
 * hooks-2 — the «Disparadores» tab: every automation the owner set up, each read as one plain
 * sentence ("Cuando se crea una cita · solo WhatsApp → n8n"), with an on/off switch, the last
 * delivery and the 7-day success rate. Red appears ONLY where the owner must act: the destination
 * was paused automatically, or deliveries failed in the last 24 h. Everything else stays quiet.
 *
 * No navigation here (testable in happy-dom): opening the editor, the stepper or the Entregas log
 * goes through the callbacks the screen passes in.
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { ListGroup, ListRow, ListTable, type ListColumn } from "@/components/ui/module/ListTable";
import { EmptyState, LoadError, SkeletonRows } from "@/components/ui/module/States";
import { Menu, MenuButton, MenuSeparator } from "@/components/scheduling/ui/Menu";
import { useOutbound } from "@/components/outbound/OutboundData";
import { InlineError, InlineSwitch, RelTime, StatusChip, useToast } from "@/components/outbound/kit";
import { COPY, WA_META_COPY, lastStatusWord, successRateLabel } from "@/lib/outbound/labels";
import { asFilters, scheduledSentence, whenSentence } from "@/lib/outbound/sentence";
import type { DestinationView, SummaryRow, TriggerView } from "@/lib/outbound/types";

// ── copy owned by this tab ───────────────────────────────────────────────────

export const TRIGGERS_COPY = {
  listLabel: "Automatizaciones",
  colName: "Automatización",
  colDestination: "Destino",
  colLast: "Última entrega",
  colRate: "Éxito 7 días",
  colOn: "Activa",
  rateHint: "Entregas exitosas en los últimos 7 días. No cuenta las pruebas.",
  noDeliveries: "Sin entregas aún",
  destinationMissing: "Destino eliminado",
  destinationPaused: "Destino pausado",
  destinationAutoPaused: "Destino pausado automáticamente",
  on: "Activa",
  off: "Apagada",
  edit: "Editar",
  viewDeliveries: "Ver entregas",
  delete: "Eliminar",
  deleteConfirm: "Eliminar",
  deleted: "Automatización eliminada",
  enabled: "Automatización activada",
  disabled: "Automatización apagada",
  resumed: "Destino reanudado",
  summaryError: "No se pudo cargar el historial de entregas.",
  switchLabel: (name: string) => `Activar «${name}»`,
  menuLabel: (name: string) => `Acciones de ${name}`,
  failures24h: (n: number) => `${n} ${n === 1 ? "fallo" : "fallos"} en 24 h`,
  count: (n: number) => `${n} ${n === 1 ? "automatización" : "automatizaciones"}`,
} as const;

type OpenDeliveries = (f: { trigger_id?: string; destination_id?: string }) => void;

/** The ⋯ trigger of a row's menu ("t:<id>" desktop table, "m:<id>" phone list). */
function menuTrigger(key: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-trigger-menu="${CSS.escape(key)}"] button[aria-haspopup="menu"]`);
}


export function TriggersTab({
  onNewTrigger,
  onEditTrigger,
  onOpenDeliveries,
}: {
  onNewTrigger: () => void;
  onEditTrigger: (id: string) => void;
  onOpenDeliveries: OpenDeliveries;
}) {
  const o = useOutbound();
  const { toast, show } = useToast();
  /** Switch target while the request is in flight (optimistic; reverts on error). */
  const [pendingSwitch, setPendingSwitch] = useState<Record<string, boolean>>({});
  const [resuming, setResuming] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<TriggerView | null>(null);
  /** The menu key ("t:<id>" / "m:<id>") the delete was started from — where focus goes back. */
  const deleteFrom = useRef<string | null>(null);
  /** Where focus goes once the delete dialog has CLOSED and React has committed (the row gone
   *  after a delete). An effect, not a timer: a setTimeout(0) could fire before that commit,
   *  see the dialog's button still focused, give up — and focus then fell to <body>. */
  const focusAfterClose = useRef<(() => HTMLElement | null) | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { api, upsertTrigger, upsertDestination, reloadSummary, removeTrigger } = o;

  const toggle = useCallback(
    async (t: TriggerView, next: boolean) => {
      setError(null);
      setPendingSwitch((p) => ({ ...p, [t.id]: next }));
      const r = await api.setTriggerEnabled(t.id, next);
      setPendingSwitch((p) => {
        const rest = { ...p };
        delete rest[t.id];
        return rest;
      });
      if (r.ok) {
        upsertTrigger(r.data);
        show(next ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.disabled);
      } else {
        setError(r.error);
      }
    },
    [api, upsertTrigger, show],
  );

  const resume = useCallback(
    async (destinationId: string) => {
      setError(null);
      setResuming(destinationId);
      const r = await api.resumeDestination(destinationId);
      setResuming(null);
      if (r.ok) {
        upsertDestination(r.data);
        void reloadSummary();
        show(TRIGGERS_COPY.resumed);
      } else {
        setError(r.error);
      }
    },
    [api, upsertDestination, reloadSummary, show],
  );

  const confirmDelete = useCallback(async () => {
    if (!deleting) return;
    setDeletePending(true);
    setDeleteError(null);
    const r = await api.deleteTrigger(deleting.id);
    setDeletePending(false);
    if (r.ok) {
      // The row (and its ⋯ button) is about to go: land on the next row's ⋯ (or the previous
      // one), in the same list the user was in; with no rows left, on «Nueva automatización».
      const list = o.triggers.state === "ready" ? o.triggers.data : [];
      const i = list.findIndex((x) => x.id === deleting.id);
      const neighbour = list[i + 1] ?? list[i - 1] ?? null;
      const at = deleteFrom.current?.split(":")[0] ?? "t";
      removeTrigger(deleting.id);
      setDeleting(null);
      deleteFrom.current = null;
      focusAfterClose.current = () => (neighbour ? menuTrigger(`${at}:${neighbour.id}`) : document.querySelector<HTMLElement>("[data-triggers-empty-cta]"));
      show(TRIGGERS_COPY.deleted);
    } else {
      setDeleteError(r.error);
    }
  }, [api, deleting, removeTrigger, show, o.triggers]);

  // Runs after the commit that closed the dialog (and removed the row): the dialog's own focus
  // restore has already happened, so only step in if focus is nowhere real.
  useEffect(() => {
    const find = focusAfterClose.current;
    if (!find || deleting) return;
    focusAfterClose.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    find()?.focus({ preventScroll: true });
  }, [deleting, o.triggers]);

  // WA-1: when a trigger uses a template linked from Meta and the CONNECTION stopped working, ONE
  // banner for the page (not a reason per trigger).
  const usesMeta = o.triggers.state === "ready" && o.triggers.data.some((t) => t.whatsapp_template?.source === "meta");
  const [connectionIssue, setConnectionIssue] = useState<string | null>(null);
  useEffect(() => {
    if (!usesMeta) return;
    let live = true;
    void api.whatsappConnection().then((r) => {
      if (live && r.ok && r.data.connected && r.data.status === "invalid") setConnectionIssue(r.data.last_error ?? "");
    });
    return () => {
      live = false;
    };
  }, [api, usesMeta]);

  // ── states ────────────────────────────────────────────────────────────────

  if (o.triggers.state === "error") {
    return (
      <LoadError body={o.triggers.error}>
        <Button onClick={() => void o.reloadTriggers()}>{COPY.retry}</Button>
      </LoadError>
    );
  }
  if (o.destinations.state === "error") {
    return (
      <LoadError body={o.destinations.error}>
        <Button onClick={() => void o.reloadDestinations()}>{COPY.retry}</Button>
      </LoadError>
    );
  }
  if (o.triggers.state === "loading" || o.destinations.state === "loading") {
    return <SkeletonRows rows={4} label="Cargando automatizaciones…" />;
  }

  const triggers = o.triggers.data;
  if (triggers.length === 0) {
    return (
      <>
        <EmptyState title={COPY.emptyTriggersTitle} body={COPY.emptyTriggersBody}>
          <Button variant="primary" onClick={onNewTrigger} data-triggers-empty-cta="">
            {COPY.newTrigger}
          </Button>
        </EmptyState>
        {toast}
      </>
    );
  }

  const summaryLoading = o.summary.state === "loading";
  const rows: RowModel[] = triggers.map((t) => {
    const destination = o.destinationById(t.destination_id);
    return {
      t,
      direct: !!(t.kind === "scheduled" && t.whatsapp_template && o.registry.state === "ready" && o.registry.data.directReminders),
      checked: pendingSwitch[t.id] ?? t.enabled,
      busy: t.id in pendingSwitch,
      destination,
      summary: o.triggerSummary(t.id),
      sentence: t.kind === "scheduled" ? scheduledSentence(t, o.catalog, o.timeZone) : whenSentence(t.event_type, asFilters(t.filters), o.catalog),
    };
  });

  const actions: RowActions = {
    timeZone: o.timeZone,
    summaryLoading,
    resuming,
    onToggle: (t, next) => void toggle(t, next),
    onResume: (id) => void resume(id),
    onOpenDeliveries,
    menuFor: (t, at) => (
      <div data-trigger-menu={`${at}:${t.id}`}>
        <Menu
          floating
          label={TRIGGERS_COPY.menuLabel(t.name)}
          open={menu === `${at}:${t.id}`}
          onToggle={() => setMenu(menu === `${at}:${t.id}` ? null : `${at}:${t.id}`)}
          onClose={() => setMenu(null)}
        >
          <MenuButton
            onClick={() => {
              setMenu(null);
              onEditTrigger(t.id);
            }}
          >
            {TRIGGERS_COPY.edit}
          </MenuButton>
          <MenuButton
            onClick={() => {
              setMenu(null);
              onOpenDeliveries({ trigger_id: t.id });
            }}
          >
            {TRIGGERS_COPY.viewDeliveries}
          </MenuButton>
          <MenuSeparator />
          <MenuButton
            danger
            onClick={() => {
              // Hand focus back to the row's ⋯ BEFORE the portaled item unmounts: the confirm
              // records the focused element as where to return on «Volver» / Escape.
              const key = `${at}:${t.id}`;
              menuTrigger(key)?.focus({ preventScroll: true });
              deleteFrom.current = key;
              setMenu(null);
              setDeleteError(null);
              setDeleting(t);
            }}
          >
            {TRIGGERS_COPY.delete}
          </MenuButton>
        </Menu>
      </div>
    ),
  };

  return (
    <div className="flex flex-col">
      {usesMeta && connectionIssue !== null ? (
        <div className="px-4 pt-4 sm:px-6">
          <div role="alert" className="rounded-sch-card border border-danger/35 bg-danger/10 px-4 py-3 text-[0.8125rem]">
            <p className="font-semibold text-[var(--status-no_show-fg)]">{WA_META_COPY.invalidConnection}</p>
            {connectionIssue ? <p className="mt-0.5 text-foreground">{connectionIssue}</p> : null}
            <p className="mt-0.5 text-muted">{WA_META_COPY.invalidConnectionHint}</p>
            <Link className="mt-1 inline-block font-medium underline underline-offset-2" href={`/clients/${encodeURIComponent(o.clientId)}/integraciones`}>
              {WA_META_COPY.fixConnection}
            </Link>
          </div>
        </div>
      ) : null}
      {error || o.summary.state === "error" ? (
        <div className="flex flex-col gap-2 px-4 pt-4 sm:px-6">
          {error ? <InlineError>{error}</InlineError> : null}
          {o.summary.state === "error" ? <InlineError onRetry={() => void o.reloadSummary()}>{TRIGGERS_COPY.summaryError}</InlineError> : null}
        </div>
      ) : null}

      <DesktopTable rows={rows} actions={actions} onEdit={onEditTrigger} />
      <PhoneList rows={rows} actions={actions} />

      <p className="px-4 py-4 text-[0.7812rem] text-muted sm:px-6">{TRIGGERS_COPY.count(rows.length)}</p>

      {deleting ? (
        <ConfirmLayer
          id="delete-trigger"
          title={COPY.deleteTriggerTitle}
          body={COPY.deleteTriggerBody}
          cancelLabel="Volver"
          confirmLabel={TRIGGERS_COPY.deleteConfirm}
          tone="destructive"
          pending={deletePending}
          onCancel={() => {
            if (deletePending) return;
            setDeleting(null);
            const key = deleteFrom.current;
            deleteFrom.current = null;
            if (key) focusAfterClose.current = () => menuTrigger(key);
          }}
          onConfirm={() => void confirmDelete()}
        >
          {deleteError ? <InlineError>{deleteError}</InlineError> : null}
        </ConfirmLayer>
      ) : null}
      {toast}
    </div>
  );
}

// ── row model + pieces ───────────────────────────────────────────────────────

interface RowModel {
  direct: boolean;
  t: TriggerView;
  checked: boolean;
  busy: boolean;
  destination: DestinationView | null;
  summary: SummaryRow | null;
  sentence: string;
}

interface RowActions {
  timeZone: string;
  summaryLoading: boolean;
  resuming: string | null;
  onToggle: (t: TriggerView, next: boolean) => void;
  onResume: (destinationId: string) => void;
  onOpenDeliveries: OpenDeliveries;
  menuFor: (t: TriggerView, at: "t" | "m") => ReactNode;
}

const TEXT_LINK = "u-focus relative z-[1] rounded-sm text-left font-medium underline underline-offset-2";

/** The destination name plus, when it matters, its state. Red only when the owner must act. */
function DestinationCell({ row, a }: { row: RowModel; a: RowActions }) {
  const { destination: d, t } = row;
  if (row.direct) return <span>WhatsApp de MAI</span>;
  if (!d) return <span className="text-muted">{TRIGGERS_COPY.destinationMissing}</span>;
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="truncate">{d.name}</span>
      {d.status === "auto_paused" ? (
        t.enabled ? (
          <span className="flex flex-wrap items-center gap-1.5">
            <StatusChip tone="error" title={d.auto_paused_reason ?? undefined}>
              {TRIGGERS_COPY.destinationAutoPaused}
            </StatusChip>
            <Button size="sm" variant="secondary" loading={a.resuming === d.id} loadingLabel="Reanudando…" onClick={() => a.onResume(d.id)}>
              {COPY.resume}
            </Button>
          </span>
        ) : (
          <span className="text-[0.75rem] text-muted">{TRIGGERS_COPY.destinationAutoPaused}</span>
        )
      ) : d.status === "paused" ? (
        <span className="text-[0.75rem] text-muted">{TRIGGERS_COPY.destinationPaused}</span>
      ) : null}
    </span>
  );
}

function LastDelivery({ row, a }: { row: RowModel; a: RowActions }) {
  const s = row.summary;
  if (a.summaryLoading) return <span className="text-faint">…</span>;
  if (!s || !s.last_delivery_at) return <span className="text-muted">{TRIGGERS_COPY.noDeliveries}</span>;
  const word = lastStatusWord(s.last_status);
  return (
    <span className="whitespace-nowrap text-muted">
      <RelTime iso={s.last_delivery_at} timeZone={a.timeZone} />
      {word ? ` · ${word}` : null}
    </span>
  );
}

/** "3 fallos en 24 h" → opens Entregas filtered to this trigger. Red only on a live trigger. */
function Failures({ row, a }: { row: RowModel; a: RowActions }) {
  const n = row.summary?.failed_24h ?? 0;
  if (n <= 0) return null;
  return (
    <button type="button" onClick={() => a.onOpenDeliveries({ trigger_id: row.t.id })} className={`${TEXT_LINK} text-[0.75rem] ${row.t.enabled ? "text-danger" : "text-muted"}`}>
      {TRIGGERS_COPY.failures24h(n)}
    </button>
  );
}

function Rate({ row, a }: { row: RowModel; a: RowActions }) {
  if (a.summaryLoading) return <span className="text-faint">…</span>;
  return (
    <span title={TRIGGERS_COPY.rateHint} className="tabular-nums">
      {successRateLabel(row.summary?.success_rate_7d)}
    </span>
  );
}

function Switch({ row, a }: { row: RowModel; a: RowActions }) {
  return (
    // A <label>, so clicking the «Activa»/«Apagada» word toggles the switch (and the row's
    // click-to-edit ignores it) instead of opening the editor.
    <label className="inline-flex cursor-pointer items-center gap-2">
      <InlineSwitch checked={row.checked} busy={row.busy} label={TRIGGERS_COPY.switchLabel(row.t.name)} onChange={(next) => a.onToggle(row.t, next)} />
      <span className="text-[0.75rem] text-muted">{row.checked ? TRIGGERS_COPY.on : TRIGGERS_COPY.off}</span>
    </label>
  );
}

// ── desktop (md+) ────────────────────────────────────────────────────────────

const COLUMNS: ListColumn[] = [
  { key: "name", label: TRIGGERS_COPY.colName },
  { key: "destination", label: TRIGGERS_COPY.colDestination, className: "w-[15rem]" },
  { key: "last", label: TRIGGERS_COPY.colLast, className: "w-[11rem]" },
  { key: "rate", label: TRIGGERS_COPY.colRate, align: "right", className: "w-[7rem] hidden lg:table-cell" },
  { key: "on", label: TRIGGERS_COPY.colOn, className: "w-[8rem]" },
];

function DesktopTable({ rows, actions: a, onEdit }: { rows: RowModel[]; actions: RowActions; onEdit: (id: string) => void }) {
  return (
    <ListTable label={TRIGGERS_COPY.listLabel} columns={COLUMNS}>
      <ListGroup span={COLUMNS.length + 1}>
        {rows.map((row) => (
          <ListRow
            key={row.t.id}
            columns={COLUMNS}
            name={row.t.name}
            onOpen={() => onEdit(row.t.id)}
            openLabel={TRIGGERS_COPY.edit}
            openKey={`trigger:${row.t.id}`}
            dimmed={!row.t.enabled}
            menu={a.menuFor(row.t, "t")}
            cells={[
              <span key="n" className="block py-2">
                <span className={`block truncate font-semibold ${row.t.enabled ? "text-foreground" : "text-muted"}`}>{row.t.name}</span>
                <span className="block truncate text-[0.78125rem] font-normal text-muted">{row.sentence}</span>
                <ReviewChip t={row.t} />
              </span>,
              <DestinationCell key="d" row={row} a={a} />,
              <span key="l" className="flex flex-col items-start gap-0.5">
                <LastDelivery row={row} a={a} />
                <Failures row={row} a={a} />
              </span>,
              <Rate key="r" row={row} a={a} />,
              <Switch key="s" row={row} a={a} />,
            ]}
          />
        ))}
      </ListGroup>
    </ListTable>
  );
}

// ── phones (below md) ────────────────────────────────────────────────────────

function PhoneList({ rows, actions: a }: { rows: RowModel[]; actions: RowActions }) {
  return (
    <div className="px-4 pt-4 md:hidden">
      <ul aria-label={TRIGGERS_COPY.listLabel} className="rounded-sch-card border border-line bg-surface">
        {rows.map((row) => (
          <li key={row.t.id} className="flex items-start gap-3 border-b border-line-soft px-4 py-3 last:border-b-0">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className={`break-words text-[0.9375rem] font-semibold ${row.t.enabled ? "text-foreground" : "text-muted"}`}>{row.t.name}</span>
              <span className="text-[0.8125rem] text-muted">{row.sentence}</span>
              <ReviewChip t={row.t} />
              <div className="text-[0.8125rem] text-foreground">
                <DestinationCell row={row} a={a} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.78125rem]">
                <LastDelivery row={row} a={a} />
                {!a.summaryLoading && row.summary?.success_rate_7d != null ? (
                  <span title={TRIGGERS_COPY.rateHint} className="tabular-nums text-muted">
                    {successRateLabel(row.summary.success_rate_7d)} éxito (7 días)
                  </span>
                ) : null}
                <Failures row={row} a={a} />
              </div>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <Switch row={row} a={a} />
              {a.menuFor(row.t, "m")}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** WA-1 «Necesita revisión»: the linked Meta template is gone, no longer approved, or changed. */
function ReviewChip({ t }: { t: TriggerView }) {
  if (!t.review_reason) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
      <StatusChip tone="warn" title={t.review_reason}>
        {WA_META_COPY.needsReview}
      </StatusChip>
      <span className="min-w-0 text-[0.75rem] font-normal text-muted">{t.review_reason}</span>
    </span>
  );
}
