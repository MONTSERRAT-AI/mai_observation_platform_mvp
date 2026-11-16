import type { OriginKind } from "@worker/db/repositories/attribution.js";

/**
 * PURE display vocabulary for a contact's lead ORIGIN (AT-2). The origin_kind set is a FACT
 * (set by capture, the booking path, a merge or a person); this maps each kind to the Spanish
 * DISPLAY GROUP the UI shows and filters by, and to a human label. Dependency-free so the
 * contacts filter, the origin card and any badge share ONE mapping and can't drift.
 *
 * Groups (the filter options, in order):
 *   Anuncio               — meta_ad, meta_post            (an ad/post brought them)
 *   Orgánico              — organic_whatsapp, booking_page, booked_by_contact
 *   Desconocido           — import, unknown               (we can't attribute it)
 *   Asignado manualmente  — manual                        (a person decided)
 */

export type OriginGroupKey = "anuncio" | "organico" | "desconocido" | "manual";

export interface OriginGroup {
  key: OriginGroupKey;
  label: string;
  kinds: OriginKind[];
}

export const ORIGIN_GROUPS: OriginGroup[] = [
  { key: "anuncio", label: "Anuncio", kinds: ["meta_ad", "meta_post"] },
  { key: "organico", label: "Orgánico", kinds: ["organic_whatsapp", "booking_page", "booked_by_contact"] },
  { key: "desconocido", label: "Desconocido", kinds: ["import", "unknown"] },
  { key: "manual", label: "Asignado manualmente", kinds: ["manual"] },
];

const KIND_LABEL: Record<OriginKind, string> = {
  meta_ad: "Anuncio de Meta",
  meta_post: "Publicación de Meta",
  organic_whatsapp: "WhatsApp orgánico",
  booking_page: "Página de reservas",
  booked_by_contact: "Agendado por otro contacto",
  import: "Importado",
  manual: "Asignado manualmente",
  unknown: "Desconocido",
};

const GROUP_OF: Record<OriginKind, OriginGroupKey> = {
  meta_ad: "anuncio",
  meta_post: "anuncio",
  organic_whatsapp: "organico",
  booking_page: "organico",
  booked_by_contact: "organico",
  import: "desconocido",
  unknown: "desconocido",
  manual: "manual",
};

export function isOriginGroupKey(v: string | null | undefined): v is OriginGroupKey {
  return v === "anuncio" || v === "organico" || v === "desconocido" || v === "manual";
}

/** The kinds a group filter expands to. A null/unknown contact (origin never set) is shown
 *  under "Desconocido", so that group also includes the NULL case — the caller handles null
 *  separately (it filters by origin_kind IN (...), which never matches NULL), see the page. */
export function kindsForGroup(group: OriginGroupKey): OriginKind[] {
  return ORIGIN_GROUPS.find((g) => g.key === group)?.kinds ?? [];
}

export function originGroupLabel(group: OriginGroupKey): string {
  return ORIGIN_GROUPS.find((g) => g.key === group)?.label ?? "Desconocido";
}

/** The display group of a kind (or null origin → "desconocido"). */
export function originGroupOf(kind: OriginKind | null): OriginGroupKey {
  return kind ? GROUP_OF[kind] : "desconocido";
}

export function originKindLabel(kind: OriginKind | null): string {
  return kind ? KIND_LABEL[kind] : "Desconocido";
}

// ── The categorical ORIGIN chip (§1), one per origin_kind ────────────────────────────
// This is THE display vocabulary for a contact/opportunity origin, shared by the contacts
// list, the contact record's Origen card, the pipeline drawer and the Inbox header — so the
// colour and the label can never drift between surfaces. A finer DISPLAY than the 4 filter
// groups: it splits `booking_page` (blue "Página de reservas") and `organic_whatsapp` (teal
// "WhatsApp") out of the coarse "Orgánico" group. Every tone is a CATEGORICAL token from
// globals.css, disjoint from the semantic ramp (money/alert/attention), and the label always
// rides along, so the chip survives grayscale + colour-blindness. Sorting + filtering still
// use the 4 groups above, so the column stays in sync with the Origen filter.
//   Anuncio → violet · WhatsApp → teal · Página de reservas → blue · Desconocido → grey ·
//   Asignado manualmente → neutral OUTLINE (set by a person — differs by shape, not just hue).

/** The categorical chip for an origin kind: { label, tone }. `tone` is bg + text (+ border for
 *  the manual outline) Tailwind utilities. booked_by_contact rides the organic/WhatsApp tone
 *  with its own label (it came through a WhatsApp conversation someone else started). */
export function originColumnChip(kind: OriginKind | null): { label: string; tone: string } {
  if (kind === "meta_ad" || kind === "meta_post") return { label: "Anuncio", tone: "bg-origin-ad-bg text-origin-ad-fg" };
  if (kind === "booking_page") return { label: "Página de reservas", tone: "bg-origin-booking-bg text-origin-booking-fg" };
  if (kind === "organic_whatsapp") return { label: "WhatsApp", tone: "bg-origin-whatsapp-bg text-origin-whatsapp-fg" };
  if (kind === "booked_by_contact") return { label: "Orgánico", tone: "bg-origin-whatsapp-bg text-origin-whatsapp-fg" };
  if (kind === "manual") return { label: "Asignado manualmente", tone: "bg-origin-manual-bg text-origin-manual-fg border border-origin-manual-border" };
  return { label: "Desconocido", tone: "bg-origin-unknown-bg text-origin-unknown-fg" };
}

export interface OriginColumnSource {
  originKind: OriginKind | null;
  adName: string | null;
  adHeadline: string | null;
  adIsTest: boolean | null;
  campaignName: string | null;
}

/**
 * Just the AD NAME (fallback headline) for ad origins — no campaign. The board card's one-line
 * origin uses this ("Anuncio · <ad name>"); the campaign moves to the tooltip/detail. Returns
 * "Anuncio de prueba" for a test ad, and null for every non-ad origin.
 */
export function originColumnAdName(s: OriginColumnSource): string | null {
  if (s.originKind === "meta_ad" || s.originKind === "meta_post") {
    if (s.adIsTest) return "Anuncio de prueba";
    return (s.adName && s.adName.trim()) || (s.adHeadline && s.adHeadline.trim()) || null;
  }
  return null;
}

/**
 * The quieter second line under the chip. Ad origins show the ad name (fallback headline) · campaign
 * — or "Anuncio de prueba" when the driving ad is a test ad. Organic/booked/manual get a short
 * clarifier; booking_page and unknown get none.
 */
export function originColumnDetail(s: OriginColumnSource): string | null {
  const { originKind, adName, adHeadline, adIsTest, campaignName } = s;
  if (originKind === "meta_ad" || originKind === "meta_post") {
    if (adIsTest) return "Anuncio de prueba";
    const ad = (adName && adName.trim()) || (adHeadline && adHeadline.trim()) || null;
    const parts = [ad, campaignName].filter((x): x is string => !!x && x.trim() !== "");
    return parts.length ? parts.join(" · ") : null;
  }
  if (originKind === "organic_whatsapp") return "WhatsApp";
  if (originKind === "booked_by_contact") return "Reservado por otra persona";
  if (originKind === "manual") return campaignName && campaignName.trim() ? campaignName : null;
  return null;
}
