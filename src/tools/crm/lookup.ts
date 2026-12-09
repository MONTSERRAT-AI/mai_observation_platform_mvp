import { toolError, toolOk, type ToolOutcome, type ToolScope } from "../outcome.js";
import { resolveLabels } from "../scheduling/common.js";
import { loadMachineContact, toCompactContact } from "./contacts.js";
import { findContactIdsByIdentity } from "../../db/repositories/contactIdentities.js";
import { isSentinelIdentifier } from "../../identity/sentinel.js";

/**
 * buscar_cliente — GET /api/crm/v1/contacts/lookup. Read-only identity resolution (C-2 model): the
 * value is normalized (E.164 phone / lowercased email / opaque external) before lookup. Creates
 * NOTHING — a not_found lets an agent ask "do we know this person?" and branch to upsert.
 */
export interface LookupContactInput {
  phone?: string | null;
  email?: string | null;
  external_id?: string | null;
  compact?: string | null;
  tz?: string | null;
  locale?: string | null;
}

const NOT_FOUND = "No contact matches that identity. Call POST /api/crm/v1/contacts/upsert to create one, or check the phone/email/external id.";

export async function lookupContactTool(scope: ToolScope, input: LookupContactInput): Promise<ToolOutcome> {
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;

  const phone = input.phone ?? undefined;
  const email = input.email ?? undefined;
  const externalId = input.external_id ?? undefined;
  if (!phone && !email && !externalId) {
    return toolError("bad_request", "invalid_request", "Provide at least one of phone, email, or external_id.");
  }
  // ID-H §1: a placeholder lookup value must fail loud, not silently match a collapsed contact.
  for (const v of [phone, email, externalId]) {
    if (v !== undefined && isSentinelIdentifier(v)) {
      return toolError("unprocessable", "invalid_identity", "The lookup value is empty or a placeholder, not a real identifier.");
    }
  }

  const ids = await findContactIdsByIdentity(
    { tenantId: scope.tenantId, clientId: scope.clientId, channelUserId: externalId, phone, email },
  );
  if (ids.length === 0) return toolError("not_found", "contact_not_found", NOT_FOUND);

  const contact = await loadMachineContact(scope.tenantId, scope.clientId, ids[0], { tzOverride: labels.tzOverride, locale: labels.locale });
  if (!contact) return toolError("not_found", "contact_not_found", NOT_FOUND);
  const compact = input.compact === "true";
  return toolOk({ contact: compact ? toCompactContact(contact) : contact });
}
