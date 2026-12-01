import { InboxModuleFrame } from "@/components/inbox/InboxModuleFrame";

export default function InboxLayout({ children }: { children: React.ReactNode }) {
  return <InboxModuleFrame>{children}</InboxModuleFrame>;
}
