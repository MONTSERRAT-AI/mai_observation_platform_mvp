"use client";

/**
 * hooks-2 — the «Destinos» tab: every address MAI sends to, with its status in words (Activo /
 * Pausado / Pausado automáticamente + the reason) and «Reanudar» right on the row when it is not
 * sending. A row opens the DestinationDrawer (all actions + «Cómo conectarlo»). «Nuevo destino»
 * opens the form in a dialog; on create the one-time secret panel takes over, then closes.
 *
 * Desktop: aligned ListTable. Phones (< md): the MobileList cards — same data, nothing squeezed.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/controls";
import { InfoDialog } from "@/components/ui/module/ConfirmLayer";
import { ListTable, ListGroup, ListRow, MobileList, MobileGroup, MobileRow, type ListColumn } from "@/components/ui/module/ListTable";
import { EmptyState, LoadError, SkeletonRows } from "@/components/ui/module/States";
import { COPY, DESTINATION_STATUS, lastStatusWord } from "@/lib/outbound/labels";
import { splitUrl } from "@/lib/outbound/format";
import type { DestinationView, DestinationWithSecret } from "@/lib/outbound/types";
import { InlineError, RelTime, SecretPanel, StatusChip, useToast } from "./kit";
import { DestinationDrawer } from "./DestinationDrawer";
import { DestinationForm } from "./DestinationForm";
import { useOutbound } from "./OutboundData";

export const DESTINATIONS_TAB_COPY = {
  intro: "Las direcciones de tus automatizaciones a las que enviamos los datos.",
  listLabel: "Destinos",
  colName: "Destino",
  colUrl: "Dirección",
  colStatus: "Estado",
  colLast: "Último envío",
  open: "Ver destino",
  resumedToast: "Destino reanudado",
  createdToast: "Destino creado",
  summaryError: "No se pudo cargar el historial de entregas.",
} as const;

const T = DESTINATIONS_TAB_COPY;

const COLUMNS: ListColumn[] = [
  { key: "name", label: T.colName, className: "w-[22%]" },
  { key: "url", label: T.colUrl },
  { key: "status", label: T.colStatus, className: "w-[30%]" },
  { key: "last", label: T.colLast, className: "w-36 hidden lg:table-cell" },
  { key: "action", label: "", align: "right", className: "w-32" },
];

function UrlCell({ url }: { url: string }) {
  const { host, path } = splitUrl(url);
  return (
    <span className="u-mono text-[0.78rem]" title={url}>
      <span className="text-foreground">{host}</span>
      <span className="text-muted">{path}</span>
    </span>
  );
}

function StatusCell({ d }: { d: DestinationView }) {
  const s = DESTINATION_STATUS[d.status];
  return (
    <span className="flex flex-col items-start gap-0.5 whitespace-normal py-1">
      <StatusChip tone={s.tone}>{s.label}</StatusChip>
      {d.status === "auto_paused" && d.auto_paused_reason ? <span className="text-xs text-danger">{d.auto_paused_reason}</span> : null}
    </span>
  );
}

export function DestinationsTab({ onOpenDeliveries }: { onOpenDeliveries: (f: { trigger_id?: string; destination_id?: string }) => void }) {
  const { api, destinations, reloadDestinations, upsertDestination, destinationSummary, summary, reloadSummary, timeZone } = useOutbound();
  const { toast, show } = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<DestinationWithSecret | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  async function resume(d: DestinationView) {
    if (resuming) return;
    setRowError(null);
    setResuming(d.id);
    const r = await api.resumeDestination(d.id);
    setResuming(null);
    if (!r.ok) return setRowError(`${d.name}: ${r.error}`);
    upsertDestination(r.data);
    show(T.resumedToast);
  }

  /** After a delete the removed row can't take focus back: move it to the next row (or the
   *  previous one when it was last), else «Nuevo destino» (header or the empty state). */
  // Where focus goes after a delete. Applied in an EFFECT, i.e. after the commit that removed the row
  // and closed the drawer (and after the drawer trap's own focus restore). A setTimeout could fire
  // before React committed, find focus still inside the drawer, and give up.
  const [pendingFocus, setPendingFocus] = useState<{ deletedId: string; nextId: string | null } | null>(null);
  function focusAfterDelete(id: string) {
    const list = destinations.state === "ready" ? destinations.data : [];
    const i = list.findIndex((x) => x.id === id);
    const next = i < 0 ? undefined : (list[i + 1] ?? list[i - 1]);
    setPendingFocus({ deletedId: id, nextId: next?.id ?? null });
  }
  const deletedGone = pendingFocus !== null && destinations.state === "ready" && !destinations.data.some((x) => x.id === pendingFocus.deletedId);
  useEffect(() => {
    if (!pendingFocus || !deletedGone || openId !== null) return;
    const active = document.activeElement;
    const userMovedOn = active && active !== document.body && active.isConnected && !active.closest('[role="dialog"], [role="alertdialog"]');
    if (!userMovedOn) {
      const visible = (sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel)).find((x) => x.isConnected && x.getClientRects().length > 0) ?? document.querySelector<HTMLElement>(sel);
      const target = (pendingFocus.nextId ? visible(`[data-open-key="${CSS.escape(`dest-${pendingFocus.nextId}`)}"]`) : null) ?? visible("[data-new-destination]");
      target?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot request, consumed once applied
    setPendingFocus(null);
  }, [pendingFocus, deletedGone, openId]);

  const newButton = (
    <Button variant="primary" size="sm" data-new-destination="" onClick={() => setCreating(true)}>
      {COPY.newDestination}
    </Button>
  );

  let body;
  if (destinations.state === "loading") body = <SkeletonRows rows={3} label="Cargando destinos…" />;
  else if (destinations.state === "error")
    body = (
      <LoadError body={destinations.error}>
        <Button size="sm" onClick={() => void reloadDestinations()}>
          {COPY.retry}
        </Button>
      </LoadError>
    );
  else if (destinations.data.length === 0)
    body = (
      <EmptyState title={COPY.emptyDestinationsTitle} body={COPY.emptyDestinationsBody}>
        {newButton}
      </EmptyState>
    );
  else {
    const list = destinations.data;
    const resumeButton = (d: DestinationView) =>
      d.status === "active" ? null : (
        <Button
          size="sm"
          variant={d.status === "auto_paused" ? "primary" : "secondary"}
          loading={resuming === d.id}
          loadingLabel="Reanudando…"
          onClick={() => void resume(d)}
          aria-label={`${COPY.resume} ${d.name}`}
        >
          {COPY.resume}
        </Button>
      );
    const lastCell = (d: DestinationView) => {
      const s = destinationSummary(d.id);
      if (summary.state === "loading") return <span className="text-faint">…</span>;
      if (!s || !s.last_delivery_at) return <span className="text-faint">—</span>;
      const word = lastStatusWord(s.last_status);
      return (
        <span className="inline-flex items-center gap-1.5 text-muted">
          <RelTime iso={s.last_delivery_at} timeZone={timeZone} />
          {word ? <span>· {word}</span> : null}
        </span>
      );
    };
    body = (
      <>
        <ListTable label={T.listLabel} columns={COLUMNS} withMenu={false}>
          <ListGroup span={COLUMNS.length}>
            {list.map((d) => (
              <ListRow
                key={d.id}
                columns={COLUMNS}
                name={d.name}
                openLabel={T.open}
                openKey={`dest-${d.id}`}
                onOpen={() => setOpenId(d.id)}
                cells={[d.name, <UrlCell key="u" url={d.url} />, <StatusCell key="s" d={d} />, lastCell(d), resumeButton(d)]}
              />
            ))}
          </ListGroup>
        </ListTable>
        <MobileList>
          <MobileGroup>
            {list.map((d) => {
              const s = DESTINATION_STATUS[d.status];
              const { host, path } = splitUrl(d.url, 18);
              return (
                <MobileRow
                  key={d.id}
                  title={d.name}
                  openLabel={T.open}
                  openKey={`dest-${d.id}`}
                  onOpen={() => setOpenId(d.id)}
                  badges={
                    <>
                      <StatusChip tone={s.tone}>{s.label}</StatusChip>
                      {d.status === "auto_paused" && d.auto_paused_reason ? (
                        <span className="basis-full text-xs font-normal text-danger">{d.auto_paused_reason}</span>
                      ) : null}
                    </>
                  }
                  subtitle={
                    <span className="u-mono text-[0.75rem]">
                      {host}
                      {path}
                    </span>
                  }
                  menu={resumeButton(d)}
                />
              );
            })}
          </MobileGroup>
        </MobileList>
      </>
    );
  }

  const open = openId && destinations.state === "ready" ? (destinations.data.find((d) => d.id === openId) ?? null) : null;

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4 sm:px-6">
        <p className="min-w-0 flex-1 text-[0.8125rem] text-muted">{T.intro}</p>
        {destinations.state === "ready" && destinations.data.length > 0 ? newButton : null}
      </div>
      {rowError || (summary.state === "error" && destinations.state === "ready" && destinations.data.length > 0) ? (
        <div className="flex flex-col gap-2 px-4 pt-3 sm:px-6">
          {rowError ? <InlineError>{rowError}</InlineError> : null}
          {summary.state === "error" && destinations.state === "ready" && destinations.data.length > 0 ? (
            <InlineError onRetry={() => void reloadSummary()}>{T.summaryError}</InlineError>
          ) : null}
        </div>
      ) : null}
      {body}

      {open ? (
        <DestinationDrawer key={open.id} destination={open} onClose={() => setOpenId(null)} onOpenDeliveries={onOpenDeliveries} onNotice={show} onDeleted={focusAfterDelete} />
      ) : null}

      {creating && !created ? (
        <InfoDialog id="dest-new" title={COPY.newDestination} onClose={() => setCreating(false)}>
          <DestinationForm onCancel={() => setCreating(false)} onCreated={(r) => setCreated(r)} />
        </InfoDialog>
      ) : null}
      {created ? (
        <SecretPanel
          secret={created.secret}
          destinationName={created.destination.name}
          onDone={() => {
            setCreated(null);
            setCreating(false);
            show(T.createdToast);
          }}
        />
      ) : null}
      {toast}
    </div>
  );
}
