import Link from "next/link";
import { CHANNEL_KINDS, type ChannelAccountDTO, type ChannelAvailability, type ChannelKind } from "@worker/inboxChannels/types.js";
import { PageTitle } from "@/components/ui/PageTitle";
import { ChannelMark, CHANNEL_LABEL } from "./ChannelBadge";

/** The four states a channel card can show. */
export type ChannelCardStatus = "active" | "inactive" | "available" | "unavailable";

const STATUS: Record<ChannelCardStatus, { label: string; className: string }> = {
  active: { label: "Activa", className: "bg-success/12 text-success" },
  inactive: { label: "Desactivada", className: "bg-warn-soft text-warn" },
  available: { label: "Disponible", className: "bg-chip text-foreground" },
  unavailable: { label: "No disponible", className: "bg-chip text-muted" },
};

const KIND_LINE: Record<ChannelKind, string> = {
  whatsapp: "WhatsApp Business",
  instagram: "Mensajes directos",
  messenger: "Mensajes de Facebook",
};

const KIND_TAG: Record<ChannelKind, string> = { whatsapp: "Mensajería", instagram: "Red social", messenger: "Red social" };

const KIND_ABOUT: Record<ChannelKind, string> = {
  whatsapp: "Recibe y responde los mensajes de WhatsApp de tus clientes, con el bot o con tu equipo, y envía plantillas aprobadas por Meta.",
  instagram: "Los mensajes directos de tu cuenta de Instagram llegarán al mismo Inbox que WhatsApp.",
  messenger: "Los mensajes de tu página de Facebook llegarán al mismo Inbox que WhatsApp.",
};

/**
 * One card per channel, all alike. A channel with an account is «Activa» when connected and
 * «Desactivada» otherwise; without an account it is «Disponible» when this installation can
 * connect it and «No disponible» when it cannot yet.
 */
export function channelCard(kind: ChannelKind, accounts: ReadonlyArray<ChannelAccountDTO>, availability: ReadonlyArray<ChannelAvailability>): { status: ChannelCardStatus; line: string } {
  const own = accounts.filter((a) => a.kind === kind && a.state !== "never_connected");
  const live = own.find((a) => a.state === "connected");
  if (live) return { status: "active", line: live.address ?? live.label };
  const known = own.find((a) => a.state === "disconnected" || a.state === "attention");
  if (known) return { status: "inactive", line: known.issue ?? known.address ?? known.label };
  const enabled = availability.find((a) => a.kind === kind)?.enabled ?? false;
  return { status: enabled ? "available" : "unavailable", line: KIND_LINE[kind] };
}

/** Inbox › Canales: read-only. Connecting stays in Ajustes › Conexión de WhatsApp. */
export function ChannelsOverview({ clientId, accounts, availability, canManage }: { clientId: string; accounts: ChannelAccountDTO[]; availability: ChannelAvailability[]; canManage: boolean }) {
  const active = CHANNEL_KINDS.filter((kind) => channelCard(kind, accounts, availability).status === "active").length;
  return (
    <div className="w-full space-y-5 p-4 md:p-6">
      <header className="space-y-1">
        <PageTitle title="Canales" count={`${active} de ${CHANNEL_KINDS.length} activos`} />
        <p className="max-w-xl text-sm text-muted">Las cuentas por las que tus clientes te escriben, todas en un solo Inbox.</p>
      </header>
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {CHANNEL_KINDS.map((kind) => {
          const card = channelCard(kind, accounts, availability);
          const status = STATUS[card.status];
          return (
            <li key={kind} data-channel-card={kind} data-status={card.status} className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4 shadow-[var(--shadow-card)]">
              <div className="flex items-start justify-between gap-3">
                <ChannelMark kind={kind} size={36} />
                <span className="whitespace-nowrap rounded-full border border-line-strong px-2.5 py-0.5 text-xs font-medium text-muted">{KIND_TAG[kind]}</span>
              </div>
              <div className="min-w-0">
                <p className="text-[15px] font-semibold text-foreground">{CHANNEL_LABEL[kind]}</p>
                <p className="truncate text-[13px] text-muted" title={card.line}>{card.line}</p>
              </div>
              <p className="flex-1 text-[13px] leading-relaxed text-muted">{KIND_ABOUT[kind]}</p>
              <div className="flex min-h-12 items-center justify-between gap-3 border-t border-line pt-3">
                {canManage && kind === "whatsapp" ? (
                  <Link href={`/clients/${clientId}/whatsapp`} className="u-focus inline-flex min-h-9 items-center gap-1.5 rounded-md text-[13px] font-medium text-foreground underline-offset-2 hover:underline">
                    <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
                    Administrar conexión
                  </Link>
                ) : <span />}
                <span className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${status.className}`}>
                  <span aria-hidden className="size-1.5 rounded-full bg-current" />
                  {status.label}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
