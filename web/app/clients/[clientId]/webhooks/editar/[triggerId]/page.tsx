import { connection } from "next/server";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/clientModuleValidation";
import { TriggerStepperPage } from "@/components/outbound/TriggerStepperPage";

/** /clients/{id}/webhooks/editar/{triggerId} — edit an automation (gate: the webhooks layout; the
 *  trigger itself is loaded through the API, which 404s a foreign/unknown id). */
export default async function EditWebhookTriggerPage({ params }: { params: Promise<{ clientId: string; triggerId: string }> }) {
  await connection();
  const { triggerId } = await params;
  if (!isUuid(triggerId)) notFound();
  return <TriggerStepperPage mode="edit" triggerId={triggerId} />;
}
