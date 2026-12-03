/**
 * THE origin chip of the platform: where a contact came from, as one categorical pill. Its words
 * and colours come from `originColumnChip` (web/lib/originDisplay.ts); this is the one place that
 * draws it, so the Inbox header, the contacts table and the pipeline drawer cannot drift.
 * An optional `detail` (the ad name, …) follows quietly inside the pill.
 *
 * The pill never grows past its container (`max-w-full`): squeezed, the detail gives way first,
 * then the label itself ends in an ellipsis — it never spills into whatever sits beside it (the
 * contacts table's «Visitas» column, once). The hover title always carries the full text.
 */
export function OriginChip({
  chip,
  detail = null,
  title,
}: {
  chip: { label: string; tone: string };
  detail?: string | null;
  /** Hover text; defaults to «Origen: <label> · <detail>», i.e. everything the pill may cut. */
  title?: string;
}) {
  return (
    <span
      data-origin-chip=""
      title={title ?? `Origen: ${chip.label}${detail ? ` · ${detail}` : ""}`}
      className={`inline-flex w-fit min-w-0 max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${chip.tone}`}
    >
      <span className="min-w-0 truncate">{chip.label}</span>
      {detail ? <span className="min-w-0 shrink-[100] truncate font-normal opacity-80">· {detail}</span> : null}
    </span>
  );
}
