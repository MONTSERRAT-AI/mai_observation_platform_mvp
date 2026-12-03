import { avatarColor } from "@/lib/avatarColor";
import type { StaffView } from "@/lib/ficha/model";

/**
 * THE two avatars of the product (docs/ux/ficha-system.md §Avatares).
 *
 * PersonAvatar — a customer. Contacts have no photo: a two-tone disc seeded by the contact id
 * (lib/avatarColor), so the same person is the same colour on every screen. «?» (nobody) and
 * «#» (only a number) are drawn neutral, never in a person's colour.
 *
 * StaffAvatar — a professional. The photo when there is one, the initials otherwise, at FOUR
 * sizes only, the same everywhere: xs 20 (inline in a sentence/row), sm 24 (rows, pills,
 * agenda columns), md 32 (cards, selectors), lg 40 (a header). A staff disc is neutral, so it
 * can never be mistaken for a customer.
 */

const PERSON_SIZE = { sm: "size-7 text-[0.6875rem]", md: "size-10 text-[0.875rem]" } as const;

export function PersonAvatar({ initials, seed, size = "md" }: { initials: string; seed: string; size?: keyof typeof PERSON_SIZE }) {
  const neutral = initials === "?" || initials === "#";
  return (
    <span
      aria-hidden
      data-ficha-avatar="person"
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold ${PERSON_SIZE[size]} ${
        neutral ? "bg-chip text-muted" : avatarColor(seed)
      }`}
    >
      {initials}
    </span>
  );
}

export const STAFF_AVATAR_PX = { xs: 20, sm: 24, md: 32, lg: 40 } as const;
const STAFF_SIZE = {
  xs: "size-5 text-[0.5625rem]",
  sm: "size-6 text-[0.625rem]",
  md: "size-8 text-[0.75rem]",
  lg: "size-10 text-[0.875rem]",
} as const;

export function StaffAvatar({ staff, size = "sm" }: { staff: StaffView; size?: keyof typeof STAFF_SIZE }) {
  if (staff.photoUrl) {
    return (
      // A plain <img>: staff photos are remote https URLs of any host, so next/image's
      // allow-list does not apply; the name always sits beside it, so alt stays empty.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={staff.photoUrl}
        alt=""
        data-ficha-avatar="staff-photo"
        width={STAFF_AVATAR_PX[size]}
        height={STAFF_AVATAR_PX[size]}
        loading="lazy"
        className={`${STAFF_SIZE[size]} shrink-0 rounded-full object-cover ring-1 ring-line`}
      />
    );
  }
  return (
    <span
      aria-hidden
      data-ficha-avatar="staff-initials"
      className={`${STAFF_SIZE[size]} inline-flex shrink-0 select-none items-center justify-center rounded-full bg-chip font-semibold text-muted ring-1 ring-line`}
    >
      {staff.initials}
    </span>
  );
}

/** A professional as a value: avatar + name, truncated. */
export function StaffLabel({ staff, size = "sm" }: { staff: StaffView; size?: keyof typeof STAFF_SIZE }) {
  return (
    // max-w-full: squeezed (a table cell), the name ends in an ellipsis instead of being clipped.
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 align-middle">
      <StaffAvatar staff={staff} size={size} />
      <span className="truncate" title={staff.name}>
        {staff.name}
      </span>
    </span>
  );
}
