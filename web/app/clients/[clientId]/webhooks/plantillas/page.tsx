import { connection } from "next/server";
import { PresetPickerPage } from "@/components/outbound/PresetPickerPage";

/** /clients/{id}/webhooks/plantillas — «Plantillas listas» (gate: the webhooks layout). */
export default async function WebhookPresetsPage() {
  await connection();
  return <PresetPickerPage />;
}
