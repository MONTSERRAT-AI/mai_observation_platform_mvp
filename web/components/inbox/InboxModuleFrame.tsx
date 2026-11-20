"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSidebar } from "@/components/SidebarContext";
import { MaiAssistant } from "./MaiAssistant";

export function InboxModuleFrame({ clientId, children }: { clientId: string; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const search = useSearchParams();
  const { collapsed } = useSidebar();
  const base = `/clients/${clientId}/inbox`;
  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
    <nav aria-label="Inbox" className={`${collapsed ? "flex" : "flex xl:hidden"} -mx-[var(--content-pad)] -mt-[var(--content-pad)] mb-[var(--content-pad)] shrink-0 items-center gap-1 border-b border-line bg-surface px-2`}>
      {[["", "Conversaciones"], ["/canales", "Canales"], ["/plantillas", "Plantillas"]].map(([suffix,label]) => {
        const active = suffix ? pathname.startsWith(base + suffix) : pathname === base;
        return <Link key={suffix} href={base + suffix} aria-current={active ? "page" : undefined} className={`u-focus inline-flex min-h-11 items-center border-b-2 px-2 text-[13px] ${active ? "border-foreground font-semibold text-foreground" : "border-transparent text-muted"}`}>{label}</Link>;
      })}
    </nav>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    <MaiAssistant key={clientId} clientId={clientId} conversationOpen={pathname === base && !!search.get("c")} onNavigate={(href) => router.push(href, { scroll: false })} />
  </div>;
}
