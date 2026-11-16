"use client";

import { ModuleRouteError } from "@/components/ui/module/RouteStates";
import { PAGE_LABEL } from "@/lib/outbound/labels";

export default function Error({ error, unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
  return <ModuleRouteError title={PAGE_LABEL} error={error} retry={unstable_retry} />;
}
