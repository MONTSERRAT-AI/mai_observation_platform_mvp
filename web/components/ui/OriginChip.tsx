/**
 * THE origin chip of the platform: where a contact came from, as one categorical pill. Its words
 * and colours come from `originColumnChip` (web/lib/originDisplay.ts); this is the one place that
 * draws it, so the Inbox header, the contacts table and the pipeline drawer cannot drift.
 * An optional `detail` (the ad name, …) follows quietly inside the pill.
 */
export function OriginChip({
  chip,
  detail = null,
  title = "De dónde vino este contacto",
}: {
  chip: { label: string; tone: string };
  detail?: string | null;
  title?: string;
}) {
  return (
    <span data-origin-chip="" title={title} className={`inline-flex w-fit min-w-0 max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${chip.tone}`}>
      <span className="shrink-0">{chip.label}</span>
      {detail ? <span className="truncate font-normal opacity-80">· {detail}</span> : null}
    </span>
  );
}
