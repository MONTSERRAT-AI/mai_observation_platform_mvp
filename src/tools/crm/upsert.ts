import { z } from "zod";
import { INVALID_JSON, toolError, toolOk, type JsonBody, type ToolOutcome, type ToolScope } from "../outcome.js";
import { loadEnrichmentContact, applyConsentAsAutomation } from "./contacts.js";
import { identitiesSchema } from "../lib/identities.js";
import { resolveContactByIdentity } from "../../db/repositories/contactIdentities.js";
import { updateContact, setContactWhatsappUsername } from "../../db/repositories/contacts.js";
import { listFieldDefinitions, validateCustomFieldValues } from "../../db/repositories/clientFieldDefinitions.js";
import { isSentinelIdentifier } from "../../identity/sentinel.js";

/**
 * guardar_datos_cliente — POST /api/crm/v1/contacts/upsert. The ONE path that may create a contact —
 * through C-2's resolveContactByIdentity chokepoint (normalizes phone/email/external so the same
 * person can't fork into two contacts; records duplicate candidates rather than silently merging).
 * Profile fields are FILL-EMPTY; consent, when supplied, OVERWRITES (an explicit opt-out must stick).
 * Naturally idempotent. Channel-blind: `source_label` is just a free label.
 */
export const UpsertContactBody = z
  .object({
    phone: z.string().trim().min(1).max(64).optional(),
    email: z.string().trim().min(1).max(256).optional(),
    external_id: z.string().trim().min(1).max(256).optional(),
    name: z.string().trim().max(256).optional(),
    // JP-3: the customer's visible WhatsApp username (contacts[0].profile.username), e.g.
    // "nanditho.66". DISPLAY/contact-point only — stored without "@", NEVER a match key.
    whatsapp_username: z.string().trim().max(100).optional(),
    custom_fields: z.record(z.string(), z.unknown()).optional(),
    consent: z.enum(["unknown", "opted_in", "opted_out"]).optional(),
    source_label: z.string().trim().max(64).optional(),
    // I-1: additional identities to attach to the resolved contact (phone/email/external),
    // beyond the primary phone/email/external_id. All go through the same collision rules.
    identities: identitiesSchema,
  })
  .strict();

export interface UpsertContactInput {
  /** The JSON body (see UpsertContactBody), or INVALID_JSON. */
  body: JsonBody;
}

export async function upsertContactTool(scope: ToolScope, input: UpsertContactInput): Promise<ToolOutcome> {
  const { tenantId, clientId } = scope;
  if (input.body === INVALID_JSON) return toolError("unprocessable", "invalid_body", "Request body must be valid JSON.");
  const parsed = UpsertContactBody.safeParse(input.body);
  if (!parsed.success) return toolError("unprocessable", "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
  const body = parsed.data;

  // ID-H §1: refuse placeholder identifiers so a misconfigured workflow can't key a contact on
  // "undefined"/an unrendered expression (which would fuse strangers). Fail loud.
  for (const v of [body.phone, body.email, body.external_id]) {
    if (v !== undefined && isSentinelIdentifier(v)) {
      return toolError("unprocessable", "invalid_identity", "phone/email/external_id is empty or a placeholder, not a real identifier.");
    }
  }
  for (const it of body.identities ?? []) {
    if (isSentinelIdentifier(it.value)) return toolError("unprocessable", "invalid_identity", "identities: a value is empty or a placeholder, not a real identifier.");
  }

  // At least one identity is required — the primary is phone → email → external.
  const primary = body.phone ?? body.email ?? body.external_id;
  if (!primary) return toolError("unprocessable", "invalid_body", "Provide at least one identity: phone, email, or external_id.");

  // Validate custom fields (if any) BEFORE creating/mutating anything.
  let customValue: Record<string, unknown> | undefined;
  let customClear: string[] = [];
  if (body.custom_fields !== undefined) {
    const defs = await listFieldDefinitions(tenantId, clientId, { enabledOnly: true });
    const check = validateCustomFieldValues(defs, body.custom_fields);
    if (!check.ok) return toolError("unprocessable", "validation", check.error);
    customValue = check.value;
    customClear = check.clear;
  }

  // Resolve (create-or-match) through the identity spine — fill-empty for name/phone/email.
  const { contact } = await resolveContactByIdentity({
    tenantId,
    clientId,
    channel: body.source_label ?? "api",
    channelUserId: primary,
    name: body.name ?? null,
    phone: body.phone ?? null,
    email: body.email ?? null,
    identities: body.identities,
  });

  if (customValue !== undefined) {
    // PARTIAL: merge these keys, clear the emptied ones, preserve everything else.
    await updateContact(tenantId, contact.id, { custom_fields: customValue, custom_fields_clear: customClear }, clientId, { kind: "automation", userId: null });
  }
  if (body.consent !== undefined && body.consent !== contact.messaging_consent) {
    await applyConsentAsAutomation(tenantId, clientId, contact.id, body.consent, body.source_label ?? "api");
  }
  // JP-3: record the visible WhatsApp username on the already-resolved contact (never used to match).
  if (body.whatsapp_username !== undefined) {
    await setContactWhatsappUsername(tenantId, clientId, contact.id, body.whatsapp_username);
  }

  // Enrichment response — NO appointment-shaped field (see loadEnrichmentContact). A contact
  // write must never look like a booking confirmation.
  const summary = await loadEnrichmentContact(tenantId, clientId, contact.id);
  return toolOk({ contact: summary });
}
