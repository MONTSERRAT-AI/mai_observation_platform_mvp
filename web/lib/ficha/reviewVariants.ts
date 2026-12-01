import { SYSTEM_ROLE_PERMISSIONS, AGENCY_PERMISSIONS, type PermissionKey } from "@/lib/permissions/catalog";
import type { FichaViewer, PersonRaw } from "./build";

/**
 * REVIEW ONLY (/dev/fichas). The viewers the review page draws with, and the FORCED variants it
 * uses when the client's data has no real example of a layout-breaking case. A forced variant is
 * always labelled «Caso forzado» on the page; it changes a copy of the data in memory, never the
 * database. Pure, unit-tested (test/unit/fichaRules.test.ts).
 */

export const AGENCY_VIEWER: FichaViewer = { perms: AGENCY_PERMISSIONS, isAgency: true, isProfessional: false };

/** Recepción (the Setter system role) as it ships. */
export const SETTER_VIEWER: FichaViewer = { perms: SYSTEM_ROLE_PERMISSIONS.setter, isAgency: false, isProfessional: false };

/** Recepción with «Ver cobros» (payments.view) taken away — the «without money» case. The default
 *  Recepción role DOES hold payments.view, so this is a business that removed it. */
export const SETTER_NO_MONEY_VIEWER: FichaViewer = {
  perms: new Set<PermissionKey>([...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== "payments.view")),
  isAgency: false,
  isProfessional: false,
};

/** A professional login (Profesional role, bound to its column). */
export const PROFESSIONAL_VIEWER: FichaViewer = { perms: SYSTEM_ROLE_PERMISSIONS.staff, isAgency: false, isProfessional: true };

const clone = <T>(v: T): T => structuredClone(v);

/** No phone: the person is known by their WhatsApp username only. */
export function forceUsernameOnly(raw: PersonRaw): PersonRaw {
  const r = clone(raw);
  r.contact.phoneE164 = null;
  r.contact.phoneDisplay = null;
  r.contact.email = null;
  r.contact.name = null;
  r.contact.whatsappUsername = r.contact.whatsappUsername ?? "valentina.rios.barber";
  return r;
}

/** Very long name and service names, to prove truncation. */
export function forceLongText(raw: PersonRaw): PersonRaw {
  const r = clone(raw);
  r.contact.name = `${raw.contact.name?.trim() || "María Fernanda"} de los Ángeles Restrepo Villalobos Santamaría`;
  r.appointments = r.appointments.map((a) => ({ ...a, serviceName: `${a.serviceName} con lavado, masaje capilar y perfilado de barba premium` }));
  return r;
}

/** No origin recorded. */
export function forceNoOrigin(raw: PersonRaw): PersonRaw {
  const r = clone(raw);
  r.contact.origin = { kind: null, adName: null, adHeadline: null, adIsTest: null, campaignName: null };
  return r;
}

/** No WhatsApp conversation (a booking-page contact): «Conversación» shows disabled. */
export function forceNoConversation(raw: PersonRaw): PersonRaw {
  const r = clone(raw);
  r.conversationId = null;
  r.messages = [];
  return r;
}

/** Strip every staff photo (the «no photo» case, when the data has photos). */
export function forceNoStaffPhotos(raw: PersonRaw): PersonRaw {
  const r = clone(raw);
  r.appointments = r.appointments.map((a) => ({ ...a, staffPhotoUrl: null }));
  return r;
}
