import { sendEmail } from "./email";
import { alertOnEscalation as alertOnEscalationWith } from "@worker/tools/handoff/escalationAlert.js";

/**
 * PHASE 2 §1 — alert the people with inbox access when the bot escalates. saas-3.1: the alert moved
 * to src/tools/handoff/escalationAlert.ts (shared with the engine); here it is bound to the web
 * mailer, the one guarded door to Resend (never sends from a test run).
 */
export function alertOnEscalation(params: Parameters<typeof alertOnEscalationWith>[0]): Promise<void> {
  return alertOnEscalationWith(params, sendEmail);
}
