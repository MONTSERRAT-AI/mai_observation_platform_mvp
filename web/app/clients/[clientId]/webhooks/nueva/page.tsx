import { connection } from "next/server";
import { TriggerStepperPage } from "@/components/outbound/TriggerStepperPage";

/** /clients/{id}/webhooks/nueva — create an automation (gate: the webhooks layout). */
export default async function NewWebhookTriggerPage() {
  await connection();
  return <TriggerStepperPage mode="create" />;
}
