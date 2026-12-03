/**
 * CONTACTS LIST LAYOUT — the pure half of ContactsTable, unit-tested on its own
 * (test/unit/contactListLayout.test.ts).
 *
 * Three widths, one list:
 *   - phone (< md)      a compact row per contact (mobileRowLines), no table at all — the
 *                       desktop table measured 860px inside a 345px card at 390;
 *   - tablet (md – lg)  the table without `Visitas atendidas` (it still lives in the record)
 *                       and a 44px record link, so it fits the ~720px a 768px screen leaves
 *                       without scrolling sideways;
 *   - desktop (lg+)     the core columns (§5 retired Dueño), unchanged otherwise.
 */
import { displayContactName, isMeaningfulName } from "./contactName";
import type { ContactColumnKey } from "./contactColumns";

/*
 * EVERY TRACK'S MINIMUM FITS ITS CONTENT. A grid track never shrinks below its `minmax()` floor,
 * and the table is never narrower than the sum of those floors (contactsTableMinWidth) — the
 * container scrolls sideways instead. So the floors are what keep one cell out of the next: each
 * is the measured width of that column's header and longest COMMON value (Geist at the table's
 * sizes; test/unit/contactsTableOverflow.test.ts renders the table in Chrome to hold this). Rarer,
 * longer values — a long ad name, «… (primer contacto)», a long authorization line — end in an
 * ellipsis inside their own cell, with the full text on hover.
 *
 * Origen 140: «Asignado manualmente», the widest origin chip (138px; «Página de reservas» = 114).
 * Visitas 124: «Última visita 30 de sept» (119).
 */

/** The core columns, in order (desktop, lg+): Nombre · Teléfono (reach) · Origen · Visitas atendidas ·
 *  record-link. (§5 removed the Dueño disc track; §6 demoted Última interacción to an optional, since
 *  the reach it echoed is already in the Nombre/Teléfono columns.) The §6 identity columns — Tipo de
 *  cliente, Canal preferido, Barbero habitual, Autorización, Pipeline — ride in as default OPTIONAL
 *  tracks (spliced before the record link). */
export const CORE_TEMPLATE =
  "minmax(200px,1.7fr) minmax(128px,1fr) minmax(140px,0.9fr) minmax(124px,0.86fr) 28px";

/** Tablet (md – lg): no Visitas track, and the record link's track is a 44px target. */
export const TABLET_TEMPLATE =
  "minmax(180px,1.7fr) minmax(124px,1fr) minmax(140px,0.9fr) 44px";

/** Each opt-in column's track, sized to its own header and common values. */
export const OPTIONAL_TRACKS: Record<ContactColumnKey, string> = {
  stage: "minmax(96px,0.8fr)", // «Tipo de cliente» header 79, «Recurrente» chip 73
  preferredChannel: "minmax(132px,1fr)", // «Página de reservas» 113; «… (primer contacto)» truncates
  barbero: "minmax(140px,1fr)", // «Profesional habitual» header 108; avatar + name
  autorizacion: "minmax(150px,1.1fr)", // «Autorización de datos» header 118; long lines truncate
  pipeline: "minmax(112px,0.8fr)", // «Sin venta abierta» 101
  channel: "minmax(112px,0.8fr)", // a free-text source label
  nextAppt: "minmax(176px,1fr)", // «Dec 06, 2026, 02:32 PM» (mono) 172
  visits: "minmax(88px,0.6fr)", // «Visitas totales» header 78
  lastInteraction: "minmax(108px,0.8fr)", // «Última interacción» header 98
  consent: "minmax(96px,0.7fr)", // «Consentimiento» header 85
  created: "minmax(88px,0.6fr)", // «hace 12 sem» 74
};

/** Splice the optional columns' tracks in before the LAST (record-link) track. */
export function withOptionalTracks(template: string, columns: readonly ContactColumnKey[]): string {
  const tracks = template.split(" ");
  const last = tracks.pop()!;
  return [...tracks, ...columns.map((k) => OPTIONAL_TRACKS[k]), last].join(" ");
}

/** The minimum width a grid template needs: track minimums + column gaps + row padding. */
export function templateMinWidth(template: string, gapPx = 10, paddingPx = 32): number {
  const tracks = template.split(" ");
  const min = tracks.reduce((sum, t) => {
    const m = /^minmax\((\d+)px,/.exec(t) ?? /^(\d+)px$/.exec(t);
    return sum + (m ? Number(m[1]) : 0);
  }, 0);
  return min + gapPx * (tracks.length - 1) + paddingPx;
}

/** The design's floors: the table never renders narrower than these, even with few columns. */
export const TABLE_FLOOR = { desktop: 860, tablet: 680 } as const;

/**
 * The table's minimum width with these optional columns on: the design floor, or the sum of every
 * track's minimum when that is wider. The table gets exactly this as its `min-width`, so a row
 * always holds all of its tracks and the container scrolls — instead of the tracks spilling past
 * a row whose background, border and hover stop short of the last columns.
 */
export function contactsTableMinWidth(columns: readonly ContactColumnKey[], layout: "desktop" | "tablet"): number {
  const template = layout === "desktop" ? CORE_TEMPLATE : TABLET_TEMPLATE;
  return Math.max(TABLE_FLOOR[layout], templateMinWidth(withOptionalTracks(template, columns)));
}

export interface MobileRowContact {
  name: string | null;
  channel_user_id: string;
  phone_e164: string | null;
  email: string | null;
}

/**
 * The phone row's two text lines: WHO (name, else the raw id) and HOW TO REACH THEM —
 * the phone if there is one, else the email. When the list projection has neither,
 * direct the user to the record: additional canonical identities may exist there.
 * Everything else (visits, columns) lives in the record.
 */
export function mobileRowLines(c: MobileRowContact): { title: string; titleIsId: boolean; identity: string; identityKind: "phone" | "email" | "none" } {
  // The SAME display name the pipeline board + queue use (shared helper): a real stored name, else
  // the masked phone, else "Sin nombre" — never the junk name "." and never the raw channel id.
  const named = isMeaningfulName(c.name);
  const title = displayContactName({ name: c.name, phoneE164: c.phone_e164, channelUserId: c.channel_user_id });
  if (c.phone_e164) return { title, titleIsId: !named, identity: c.phone_e164, identityKind: "phone" };
  if (c.email) return { title, titleIsId: !named, identity: c.email, identityKind: "email" };
  return { title, titleIsId: !named, identity: "Ver datos en la ficha", identityKind: "none" };
}
