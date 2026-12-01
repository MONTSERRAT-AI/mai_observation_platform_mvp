"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { formatDayLabelEs, formatLocalDateTime, formatTime24, localDayKey } from "@/lib/format";
import { agendaDateKey } from "@/lib/contactShared";
import { timelineCopy, TIMELINE_FILTERS } from "@/lib/timelineCopy";
import { CRM_COPY } from "@/lib/contactLabels";
import { KindIcon } from "./KindIcon";
import { addNoteAction, loadContactTimelineAction } from "@/lib/crmActions";
import type { TimelineSource } from "@worker/db/repositories/contactTimeline.js";

/**
 * The CENTER of the record (C-4): the UNIFIED timeline. One place, every kind. Copy
 * comes from timelineCopy (title_key → words). Filtering pushes down to the C-3 API at
 * source granularity (never a client-side hide); "Load more" is keyset, never offset.
 * Visual weight follows importance — appointments/conversations/notes read as
 * substantive entries; CRM facts read as quiet log lines. Inline note + task composers
 * write through C-3 and the new entry appears after a first-page reload.
 */

export interface TimelineItemView {
  id: string;
  kind: string;
  occurred_at: string;
  actor: string;
  summary: string | null;
  ref: Record<string, unknown>;
  meta: Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const INPUT = "w-full rounded-lg border border-line-strong bg-transparent px-2 py-1.5 text-sm";

/** Actor attribution: a named agent/user if we have one, else the actor role word. */
function actorLabel(item: TimelineItemView): string {
  const name = str(item.meta.actorName);
  if (name) return name;
  switch (item.actor) {
    case "customer":
      return "Cliente";
    case "bot":
      return "Bot";
    case "user":
      return "Agente";
    case "automation":
      return "Automatización";
    default:
      return "Sistema";
  }
}

function ConversationExtra({ clientId, item }: { clientId: string; item: TimelineItemView }) {
  const convId = str(item.ref.conversationId);
  const count = num(item.meta.messageCount);
  return (
    <div className="mt-0.5 flex items-center gap-2 text-xs text-faint">
      {count !== null ? <span>{count === 1 ? "1 mensaje" : `${count} mensajes`}</span> : null}
      {convId ? (
        <Link href={`/clients/${clientId}/inbox?c=${encodeURIComponent(convId)}`} className="text-muted hover:text-foreground">
          Abrir conversación
        </Link>
      ) : null}
    </div>
  );
}

function AppointmentExtra({ clientId, item, timezone }: { clientId: string; item: TimelineItemView; timezone?: string }) {
  const startAt = str(item.meta.startAt);
  const staff = str(item.meta.staffName);
  const apptId = str(item.ref.appointmentId);
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-faint">
      {startAt ? <span>{formatLocalDateTime(startAt, timezone)}</span> : null}
      {staff ? <span>· {staff}</span> : null}
      {startAt ? (
        <Link
          // ux-3: open THAT appointment (the Agenda resolves its own site and day from `appt`).
          href={`/clients/${clientId}/scheduling/agenda?date=${agendaDateKey(startAt, timezone)}${apptId ? `&appt=${encodeURIComponent(apptId)}` : ""}`}
          className="inline-flex items-center text-muted hover:text-foreground max-sm:min-h-[44px]"
        >
          Abrir cita
        </Link>
      ) : null}
    </div>
  );
}

function TimelineRow({ clientId, item, appointmentTimezone }: { clientId: string; item: TimelineItemView; appointmentTimezone?: string }) {
  const copy = timelineCopy(item.kind);
  const when = new Date(item.occurred_at);

  if (copy.weight === "quiet") {
    // Compact one-liner log line — no summary block.
    return (
      <li className="flex items-center gap-2.5 py-1.5 pl-1 text-xs text-muted">
        <KindIcon kind={copy.icon} className="size-3.5 shrink-0 text-faint" />
        <span className="text-foreground">{copy.title}</span>
        <span className="text-faint">· {actorLabel(item)}</span>
        <span className="ml-auto shrink-0 text-faint">{formatTime24(when)}</span>
      </li>
    );
  }

  // Substantive entry — icon chip, title, summary, attribution.
  return (
    <li className="flex gap-3 py-2.5">
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full border border-line bg-card text-muted">
        <KindIcon kind={copy.icon} className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <span className="text-sm font-medium text-foreground">{copy.title}</span>
          <span className="shrink-0 text-xs text-faint" title={formatLocalDateTime(when)}>
            {formatTime24(when)}
          </span>
        </div>
        {item.summary ? <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-sm text-muted">{item.summary}</p> : null}
        {item.kind === "conversation" ? <ConversationExtra clientId={clientId} item={item} /> : null}
        {item.kind.startsWith("appointment_") ? <AppointmentExtra clientId={clientId} item={item} timezone={appointmentTimezone} /> : null}
        <p className="mt-0.5 text-[11px] text-faint">{actorLabel(item)}</p>
      </div>
    </li>
  );
}

export function ContactTimeline({
  clientId,
  contactId,
  initialItems,
  initialCursor,
  appointmentTimezones = {},
  bare = false,
}: {
  clientId: string;
  contactId: string;
  initialItems: TimelineItemView[];
  initialCursor: string | null;
  /** Per appointment id, from site-scoped data already loaded by the server. */
  appointmentTimezones?: Record<string, string>;
  /** ux-3 D: inside the ficha's «Actividad» section — no card of its own (no cards in cards) and
   *  no composer (the «Notas» section already has «Agregar nota»). */
  bare?: boolean;
}) {
  const [items, setItems] = useState<TimelineItemView[]>(initialItems);
  const [cursor, setCursor] = useState<string | null>(initialCursor);
  const [filter, setFilter] = useState(0); // index into TIMELINE_FILTERS ("All" = 0)
  const [loading, setLoading] = useState(false);
  const [composerErr, setComposerErr] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();

  const sourcesFor = (idx: number): TimelineSource[] => TIMELINE_FILTERS[idx].sources ?? [];

  const reload = async (idx: number) => {
    setLoading(true);
    const r = await loadContactTimelineAction(clientId, contactId, null, sourcesFor(idx));
    setLoading(false);
    if (r.ok) {
      setItems(r.page.items);
      setCursor(r.page.nextCursor);
    }
  };
  const pickFilter = (idx: number) => {
    setFilter(idx);
    void reload(idx);
  };
  const loadMore = async () => {
    if (!cursor) return;
    setLoading(true);
    const r = await loadContactTimelineAction(clientId, contactId, cursor, sourcesFor(filter));
    setLoading(false);
    if (r.ok) {
      setItems((prev) => [...prev, ...r.page.items]);
      setCursor(r.page.nextCursor);
    }
  };

  const addNote = () => {
    const body = note.trim();
    if (!body) return;
    setComposerErr(null);
    start(async () => {
      const r = await addNoteAction(clientId, contactId, body);
      if (!r.ok) setComposerErr(r.error);
      else {
        setNote("");
        await reload(filter);
      }
    });
  };
  // Group items by local day for date separators (matching the inbox thread treatment).
  const groups: { key: string; label: string; items: TimelineItemView[] }[] = [];
  const now = new Date();
  for (const it of items) {
    const d = new Date(it.occurred_at);
    const key = localDayKey(d);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(it);
    else groups.push({ key, label: formatDayLabelEs(d, now), items: [it] });
  }

  return (
    <div className={bare ? "-mx-5 flex flex-col" : "flex flex-col gap-3"}>
      {/* Inline composers */}
      {/* THE COMPOSER — its own white card (artboard 23a). It was `bg-card`, a 2%-black
          tint, which on a grey canvas read as neither the canvas nor a card. */}
      {bare ? null : <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5 shadow-[var(--shadow-card)]">
        <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Agregar nota…" rows={2} className={INPUT} />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={addNote} disabled={pending || !note.trim()} className="rounded-md bg-ink px-3 py-1.5 text-sm font-semibold text-ink-fg transition-colors hover:bg-ink-hover disabled:cursor-not-allowed disabled:opacity-50">
            Agregar nota
          </button>
          {composerErr ? <span className="text-xs text-danger">{composerErr}</span> : null}
        </div>
      </div>}

      {/*
        THE FILTER ROW, as a TAB STRIP (artboard 23a) rather than the pills it used to be.
        They were `rounded-full` chips, which read as one more set of controls in a column
        that already has a composer above it; an underlined tab row reads as "these are
        views of the thing below", which is what they are. Each still pushes down to the
        C-3 API at source granularity — never a client-side hide.

        `role="tablist"` and `aria-selected` replace the old `aria-pressed`: these are
        mutually exclusive VIEWS of one region, not five independent toggles, and a screen
        reader should hear them that way.
      */}
      {/*
        THE TIMELINE CARD (artboard 23a): the tab row is the card's own header strip and the
        entries fill its body. Both used to sit straight on the grey canvas, so the tabs
        looked like loose controls and the rows like a list with no container — which is
        what made this column not read as the design.

        `overflow-hidden` clips the tab row's bottom rule and the rows' dividers to the
        rounded corners; without it they square off the card's top and bottom edges.
      */}
      <div className={bare ? "flex min-w-0 flex-col" : "flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-[var(--shadow-card)]"}>
      <div className="flex items-center gap-4 border-b border-line-soft px-4" role="tablist">
        {TIMELINE_FILTERS.map((f, idx) => (
          <button
            key={f.label}
            type="button"
            role="tab"
            onClick={() => pickFilter(idx)}
            aria-selected={filter === idx}
            className={`-mb-px shrink-0 whitespace-nowrap border-b-2 pb-2.5 pt-3 text-[0.78125rem] transition-colors ${
              filter === idx
                ? "border-ink font-semibold text-foreground"
                : "border-transparent text-muted hover:text-foreground"
            }`}
          >
            {f.label}
          </button>
        ))}
        {/* The count is of what is LOADED, so it says so — "5 eventos" beside a keyset
            list that has more pages would otherwise read as a total. */}
        <span className="ml-auto shrink-0 pb-2.5 pt-3 text-[0.71875rem] text-faint">
          {items.length} {items.length === 1 ? "evento" : "eventos"}
          {/* A trailing "+" when a further page exists, so the count cannot be read as
              a total. */}
          {cursor ? "+" : ""}
        </span>
      </div>

      {/* Timeline */}
      {items.length === 0 ? (
        <div className="px-6 py-12 text-center">
          <p className="text-sm font-medium text-muted">Todavía no hay nada aquí</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-faint">
            Las conversaciones, citas, notas y cambios de este contacto aparecerán aquí a medida que ocurran.
          </p>
        </div>
      ) : (
        <div className="flex flex-col px-4 pb-2">
          {groups.map((g) => (
            <div key={g.key}>
              {/* The day label is a LEFT-ALIGNED heading, not a centred pill (artboard
                  23a). Inside a card the pill read as a chip floating over the list; a
                  quiet left-aligned line reads as what it is — a heading for the entries
                  under it. (The inbox thread keeps its centred seam: there the label
                  divides two sides of a conversation, so centring it is meaningful.) */}
              <div className="px-1 pb-1 pt-3 text-[0.6875rem] font-semibold text-faint first:pt-1">
                {g.label}
              </div>
              <ul className="flex flex-col divide-y divide-line/60">
                {g.items.map((it) => (
                  <TimelineRow key={it.id} clientId={clientId} item={it} appointmentTimezone={appointmentTimezones[str(it.ref.appointmentId) ?? ""]} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {cursor ? (
        <div className="flex justify-center border-t border-line-soft py-2.5">
          <button type="button" onClick={loadMore} disabled={loading} className="rounded-lg border border-line px-3 py-1.5 text-sm text-muted transition-colors hover:bg-subtle hover:text-foreground disabled:opacity-50">
            {loading ? "Cargando…" : CRM_COPY.actions.loadMore}
          </button>
        </div>
      ) : null}
      </div>
    </div>
  );
}
