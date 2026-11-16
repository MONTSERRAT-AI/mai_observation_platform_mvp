"use client";

/**
 * hooks-2 — the route wrapper of the automation stepper (/webhooks/nueva, /webhooks/editar/<id>).
 * The stepper itself never navigates; this thin shell turns «done» and «cancel» into a return to
 * the Disparadores tab. It renders the page's <main>, so TriggerStepper must not render its own.
 */
import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { TAB_PARAM } from "@/lib/outbound/labels";
import { webhooksBase } from "@/lib/outbound/screenNav";
import { useOutbound } from "./OutboundData";
import { TriggerStepper } from "./TriggerStepper";

export function TriggerStepperPage(props: { mode: "create" } | { mode: "edit"; triggerId: string }) {
  const router = useRouter();
  const { clientId } = useOutbound();
  const back = useCallback(
    () => router.push(`${webhooksBase(clientId)}?tab=${TAB_PARAM.triggers}`),
    [router, clientId],
  );
  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-[var(--content-pad)]">
      {props.mode === "edit" ? (
        <TriggerStepper key={props.triggerId} mode="edit" triggerId={props.triggerId} onDone={back} onCancel={back} />
      ) : (
        <TriggerStepper mode="create" onDone={back} onCancel={back} />
      )}
    </main>
  );
}
