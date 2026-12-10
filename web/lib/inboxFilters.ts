/**
 * ux-1 B — the Inbox list's EXTRA filters: anything that narrows the list beyond the default
 * view (the state segment and the search are not "extra"). Each active one is shown as a
 * removable chip; when none is active the chip line does not exist.
 *
 * Today the only extra filter is the workflow ("flujo"). New ones (a date, a tag…) are added
 * here so the filter button's count and the chip line can never disagree.
 */

export interface InboxFilterWorkflow {
  id: string;
  name: string | null;
}

export interface ActiveInboxFilter {
  key: "flow";
  /** What kind of filter it is, read before the value: «Flujo». */
  label: string;
  value: string;
}

/** A business with one flow (or none) has nothing to choose: the flow is not a filter there.
 *  `null` = this login has no workflow switcher at all. */
export function flowFilterAvailable(workflows: ReadonlyArray<InboxFilterWorkflow> | null): boolean {
  return workflows !== null && workflows.length > 1;
}

export function activeInboxFilters({
  scope,
  workflows,
  fallbackName = null,
}: {
  scope: "all" | string;
  workflows: ReadonlyArray<InboxFilterWorkflow> | null;
  /** The flow's name when the list of workflows does not carry it (e.g. read off a row). */
  fallbackName?: string | null;
}): ActiveInboxFilter[] {
  const out: ActiveInboxFilter[] = [];
  // A persisted scope is still shown (and clearable) for a login without the switcher; with a
  // single flow the scope narrows nothing worth reading, so it is not presented.
  const singleFlow = workflows !== null && workflows.length <= 1;
  if (scope !== "all" && !singleFlow) {
    const name = workflows?.find((w) => w.id === scope)?.name ?? fallbackName;
    out.push({ key: "flow", label: "Flujo", value: name ?? "seleccionado" });
  }
  return out;
}

/** «1 filtro activo» / «2 filtros activos» — the filter button's accessible count. */
export function activeFiltersLabel(n: number): string {
  return n === 0 ? "Filtros" : `Filtros, ${n} ${n === 1 ? "activo" : "activos"}`;
}

/**
 * Which channel a conversation belongs to, for the channel filter only. A conversation that came
 * through a direct MAI connection carries its channel account. One that came through an n8n
 * automation (Gallery today) has no account linked, but its contact records the channel it
 * arrived on («whatsapp»): use that, so those conversations are not counted as zero. This is a
 * reading aid; sending rules still follow `channelAccount` alone.
 */
export function conversationChannelKind(v: { channelAccount?: { kind: "whatsapp" | "instagram" | "messenger" } | null; channel?: string | null }): "whatsapp" | "instagram" | "messenger" | null {
  if (v.channelAccount) return v.channelAccount.kind;
  return v.channel === "whatsapp" || v.channel === "instagram" || v.channel === "messenger" ? v.channel : null;
}
