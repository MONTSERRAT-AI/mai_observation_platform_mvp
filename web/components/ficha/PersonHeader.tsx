import type { PersonIdentity, QuickAction, QuickActionKey } from "@/lib/ficha/model";
import { PersonAvatar } from "./Avatars";
import { ClientTypeChip, FichaOriginChip } from "./Chips";
import { IconCalendarPlus, IconChat, IconRecord } from "./icons";

/**
 * THE identity header for a person — identical wherever a person appears (docs/ux/ficha-system.md
 * §Identidad): avatar, name, ONE identity line, the client-type and origin chips, and the quick
 * actions in their fixed order. It draws only what the view hands it; the rules (no raw ids,
 * which actions are possible) live in lib/ficha/rules.ts.
 */
export function PersonHeader({ identity, actions, as: Title = "h2", reserveClose = true }: {
  identity: PersonIdentity;
  actions: QuickAction[];
  /** h1 on the full contact page; h2 when it heads the ficha; h3 inside an appointment's ficha. */
  as?: "h1" | "h2" | "h3";
  /** Leave room for the shell's close button on the first line. */
  reserveClose?: boolean;
}) {
  return (
    <div data-ficha-person>
      <div className={`flex min-w-0 items-start gap-3 ${reserveClose ? "pr-9" : ""}`}>
        <PersonAvatar initials={identity.initials} seed={identity.avatarSeed} />
        <div className="min-w-0 flex-1">
          <Title
            className={`truncate text-[1rem] font-semibold leading-6 ${identity.nameIsPlaceholder ? "text-muted" : "text-foreground"}`}
            title={identity.name}
          >
            {identity.name}
          </Title>
          {identity.identityLine ? (
            <p className="truncate text-[0.8125rem] leading-5 text-muted tabular-nums" data-ficha-identity-line title={identity.identityLine}>
              {identity.identityLine}
            </p>
          ) : null}
          {identity.clientType || identity.origin ? (
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
              {identity.clientType ? <ClientTypeChip clientType={identity.clientType} /> : null}
              {identity.origin ? <FichaOriginChip origin={identity.origin} /> : null}
            </div>
          ) : null}
        </div>
      </div>
      {actions.length > 0 ? <QuickActions actions={actions} /> : null}
    </div>
  );
}

const ICON: Record<QuickActionKey, () => React.ReactElement> = {
  conversation: IconChat,
  book: IconCalendarPlus,
  record: IconRecord,
};

const TILE = "flex h-[3.25rem] min-w-0 flex-col items-center justify-center gap-1 rounded-lg border px-0.5 text-center text-[0.6875rem] font-medium leading-[1.1] @min-[26rem]:text-[0.75rem]";

/**
 * Equal tiles, icon over label, in the fixed order the view already sorted them in. A tile with
 * no href is DISABLED: muted, not a link, its reason as the tooltip and in its accessible name. It
 * stays focusable so a keyboard or screen-reader user also learns why.
 */
export function QuickActions({ actions }: { actions: QuickAction[] }) {
  return (
    <nav aria-label="Acciones rápidas" className="mt-3">
      <ul className="grid gap-1.5 @min-[26rem]:gap-2" style={{ gridTemplateColumns: `repeat(${actions.length}, minmax(0, 1fr))` }}>
        {actions.map((a) => {
          const Icon = ICON[a.key];
          const label = a.name === a.label ? undefined : a.name;
          return (
            <li key={a.key} className="min-w-0">
              {a.href ? (
                <a
                  href={a.href}
                  title={a.name}
                  aria-label={label}
                  data-quick-action={a.key}
                  className={`u-focus ${TILE} border-line text-foreground transition-colors hover:bg-subtle motion-reduce:transition-none`}
                >
                  <Icon />
                  <span className="line-clamp-2">{a.label}</span>
                </a>
              ) : (
                <span
                  role="link"
                  aria-disabled="true"
                  tabIndex={0}
                  title={a.disabledReason ?? undefined}
                  aria-label={a.disabledReason ? `${a.name}. ${a.disabledReason}` : label}
                  data-quick-action={a.key}
                  data-disabled=""
                  className={`u-focus ${TILE} cursor-not-allowed border-line text-faint`}
                >
                  <Icon />
                  <span className="line-clamp-2">{a.label}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
