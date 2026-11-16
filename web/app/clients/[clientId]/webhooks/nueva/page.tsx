import { connection } from "next/server";
import { TriggerStepperPage } from "@/components/outbound/TriggerStepperPage";

/** /clients/{id}/webhooks/nueva — create an automation (gate: the webhooks layout).
 *  `?plantilla=<key>` starts from a «Plantilla lista» (hooks-3). */
export default async function NewWebhookTriggerPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const sp = await searchParams;
  const raw = sp.plantilla;
  const presetKey = typeof raw === "string" && /^[a-z_]{1,40}$/.test(raw) ? raw : null;
  return <TriggerStepperPage mode="create" presetKey={presetKey} />;
}
