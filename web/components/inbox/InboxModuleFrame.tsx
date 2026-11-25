/** The Inbox module frame. With «Canales» and «Plantillas» removed (ux-1) the Inbox is a single
 *  page, so there is no sub-navigation here; the floating MAI launcher is gone too. */
export function InboxModuleFrame({ children }: { children: React.ReactNode }) {
  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
  </div>;
}
