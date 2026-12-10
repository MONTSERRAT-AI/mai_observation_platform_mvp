import { InboxModuleFrame } from "@/components/inbox/InboxModuleFrame";

export default async function InboxLayout({ children, params }: { children: React.ReactNode; params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  return <InboxModuleFrame clientId={clientId}>{children}</InboxModuleFrame>;
}
