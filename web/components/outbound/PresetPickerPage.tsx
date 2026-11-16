"use client";

/** hooks-3 — route wrapper of «Plantillas listas»: renders the page's <main> and the back navigation. */
import { useRouter } from "next/navigation";
import { PageShell } from "@/components/ui/PageShell";
import { TAB_PARAM } from "@/lib/outbound/labels";
import { webhooksBase } from "@/lib/outbound/screenNav";
import { useOutbound } from "./OutboundData";
import { PresetPicker } from "./PresetPicker";

export function PresetPickerPage() {
  const router = useRouter();
  const { clientId } = useOutbound();
  const base = webhooksBase(clientId);
  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-[var(--content-pad)]">
      <PageShell className="overflow-y-auto" ariaLabel="Plantillas listas">
        <PresetPicker hrefFor={(key) => `${base}/nueva?plantilla=${encodeURIComponent(key)}`} onBack={() => router.push(`${base}?tab=${TAB_PARAM.triggers}`)} />
      </PageShell>
    </main>
  );
}
