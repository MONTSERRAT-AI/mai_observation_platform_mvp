import type { AppointmentStatus } from "@/components/scheduling/agenda/status";
import { OriginChip } from "@/components/ui/OriginChip";
import type { ClientTypeView, OriginChipView } from "@/lib/ficha/model";

/**
 * THE shared chips (docs/ux/ficha-system.md §Chips). One shape for all of them: a 20px pill,
 * 11px medium text in sentence case, truncated inside its row with the FULL text on hover
 * (`title`). Colour is never the only carrier: every chip prints its own words.
 */

const SHAPE = "inline-flex h-5 min-w-0 max-w-full items-center rounded-full px-2 text-[0.6875rem] font-medium leading-none";

function Pill({ className, title, children, testId }: { className: string; title: string; children: string; testId: string }) {
  return (
    <span className={`${SHAPE} ${className}`} title={title} data-ficha-chip={testId}>
      <span className="truncate">{children}</span>
    </span>
  );
}

/**
 * How the person reached the business: THE platform origin chip (components/ui/OriginChip, shared
 * with the Inbox header, the contacts table and the pipeline drawer), capped so a long ad name
 * truncates inside it with the full text on hover.
 */
export function FichaOriginChip({ origin }: { origin: OriginChipView }) {
  const chip = <OriginChip chip={{ label: origin.label, tone: origin.toneClass }} detail={origin.detail} title={origin.title} />;
  // With a destination (the campaign, or everyone who came the same way) the chip is the link.
  return origin.href ? (
    <a
      href={origin.href}
      className="u-focus inline-flex min-w-0 max-w-[16rem] rounded-full transition-opacity hover:opacity-80 motion-reduce:transition-none"
      data-ficha-chip="origin"
      aria-label={`${origin.title}. Ver de dónde llegó`}
    >
      {chip}
    </a>
  ) : (
    <span className="inline-flex min-w-0 max-w-[16rem]" data-ficha-chip="origin">
      {chip}
    </span>
  );
}

/** «Tipo de cliente», derived from visits. Recurrente is the one solid chip. */
export function ClientTypeChip({ clientType }: { clientType: ClientTypeView }) {
  const tone =
    clientType.type === "recurrente"
      ? "bg-foreground text-background"
      : clientType.type === "inactivo"
        ? "border border-line text-faint"
        : "bg-chip text-muted";
  return (
    <Pill className={tone} title={clientType.title} testId="client-type">
      {clientType.label}
    </Pill>
  );
}

const STATUS_TONE: Record<AppointmentStatus, string> = {
  scheduled: "border border-dashed border-line-strong text-muted",
  confirmed: "bg-chip text-foreground",
  completed: "bg-success/10 text-success",
  cancelled: "border border-line text-faint",
  no_show: "bg-warn-soft text-warn",
};

/** D3 «Sin cerrar»: outlined warn — distinct from the FILLED warn of an Inasistencia. */
const UNCLOSED_TONE = "border border-warn/40 text-warn";

/** An appointment's state, read-only. Same words as the Agenda (components/scheduling/agenda/status). */
export function ApptStatusChip({ status, label, unclosed = false }: { status: AppointmentStatus; label: string; unclosed?: boolean }) {
  return (
    <Pill className={`shrink-0 ${unclosed ? UNCLOSED_TONE : (STATUS_TONE[status] ?? STATUS_TONE.scheduled)}`} title={`Estado: ${label}`} testId="appt-status">
      {label}
    </Pill>
  );
}

/** A quiet neutral chip (a sale's state, «Perdida»…). */
export function QuietChip({ children, tone = "neutral", title }: { children: string; tone?: "neutral" | "warn" | "ok"; title?: string }) {
  const cls = tone === "warn" ? "bg-warn-soft text-warn" : tone === "ok" ? "bg-success/10 text-success" : "bg-chip text-muted";
  return (
    <Pill className={`shrink-0 ${cls}`} title={title ?? children} testId="quiet">
      {children}
    </Pill>
  );
}
