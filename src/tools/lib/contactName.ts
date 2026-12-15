/**
 * ONE display name for a contact, shared by the pipeline board, the "sin respuesta" queue and
 * the contacts list so they never disagree. DISPLAY ONLY — it never rewrites the stored name.
 *
 * The stored `name` (the WhatsApp profile name when WhatsApp set it, or a name a person typed)
 * is used when it is a REAL name. It is not when it is empty, whitespace, or only punctuation /
 * symbols (the production board showed a card titled "."). An emoji-only name ("😀", "🇨🇴") IS a
 * real name and is kept. When the stored name is junk we fall back to the masked phone, then to
 * a neutral "Sin nombre".
 */

/** A raw channel id (a WhatsApp BSUID such as «CO.STGC1A2B…»). Same shape as
 *  src/scheduling/phone.ts isBsuid. It is NEVER shown as a name or an identity line — it is an
 *  id, not something a person can read (ux-3: fixed here, at the source, for every screen). */
const RAW_CHANNEL_ID = /^[A-Za-z]{2}(?:\.[A-Za-z0-9]+)+$/;
export function isRawChannelId(value: string | null | undefined): boolean {
  const v = (value ?? "").trim();
  return v.length > 0 && v.length <= 128 && RAW_CHANNEL_ID.test(v);
}

/** A character that makes a name "real": any letter or number, OR an emoji / pictograph / flag
 *  (so "😀" stays a name, but ".", "!!", "—" and "   " do not). */
const MEANINGFUL = /[\p{L}\p{N}]|\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

export function isMeaningfulName(name: string | null | undefined): boolean {
  if (!name) return false;
  const t = name.trim();
  if (isRawChannelId(t)) return false; // a channel id stored as the name is not a name
  if (!MEANINGFUL.test(t)) return false; // empty / whitespace / punctuation-only (e.g. ".")
  // JP-7b §7: a lone alphanumeric character ("a", "x", "1") is a placeholder, not a name. A single
  // EMOJI stays a real name (one pictograph), so only plain letters/digits of length 1 are junk.
  if ([...t].length === 1 && !EMOJI.test(t)) return false;
  return true;
}

/**
 * A privacy-masked phone for display: "+573120000220" → "+57 312 ••• 0220". Keeps a leading
 * country/area hint and the last four digits, masks the middle. Returns null when there are not
 * enough digits to mask meaningfully (so a non-phone id never shows as a fake phone).
 */
export function maskPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7) return null;
  const last4 = digits.slice(-4);
  const lead = digits.slice(0, digits.length - 4).slice(0, 5); // up to 5 leading digits
  const head = [lead.slice(0, 2), lead.slice(2, 5)].filter(Boolean).join(" ");
  return `+${head} ••• ${last4}`;
}

export interface ContactNameSource {
  name: string | null | undefined;
  /** JP-3: the visible WhatsApp username (stored without "@") — shown as "@handle" when there is no
   *  real name, BEFORE the masked phone (a handle the customer chose is friendlier than a number). */
  whatsappUsername?: string | null;
  /** The E.164 phone (preferred source for the masked fallback). */
  phoneE164?: string | null;
  /** The channel id — for WhatsApp this is usually the phone, so it is the last-resort source. */
  channelUserId?: string | null;
}

/**
 * The contact's display name, in fallback order (DISPLAY ONLY — never rewrites the stored name):
 *   real stored name (the WhatsApp profile name or a typed name) → "@username" → masked phone →
 *   "Sin nombre". A username can change hands, so it is only ever a LABEL here, never a key.
 */
export function displayContactName(src: ContactNameSource): string {
  if (isMeaningfulName(src.name)) return src.name!.trim();
  const handle = src.whatsappUsername?.trim();
  if (handle) return `@${handle}`;
  // The channel id is only a phone on the old WhatsApp ids; a BSUID («CO.…») is never masked
  // into a fake number.
  return maskPhone(src.phoneE164) ?? (isRawChannelId(src.channelUserId) ? null : maskPhone(src.channelUserId)) ?? "Sin nombre";
}

/**
 * PHASE 2 §3 (audit G-11) — at least ONE way to reach the person, in priority order: a real phone,
 * then email, then the "@username", and as a last resort the honest "Solo WhatsApp (sin número
 * visible)" for a WhatsApp-only contact with no phone/email/handle. Never exposes the raw
 * channel id / ctwa_clid — a channel id present only means "they reached us on WhatsApp".
 */
export function reachableContact(src: {
  phoneE164?: string | null;
  email?: string | null;
  whatsappUsername?: string | null;
  channelUserId?: string | null;
}): string {
  const phone = src.phoneE164?.trim();
  if (phone) return phone;
  const email = src.email?.trim();
  if (email) return email;
  const handle = src.whatsappUsername?.trim();
  if (handle) return `@${handle}`;
  return src.channelUserId?.trim() ? "Solo WhatsApp (sin número visible)" : "Sin contacto";
}
