import { QuickRepliesPanel } from "@/components/inbox/QuickRepliesPanel";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { loadTemplateCatalogAction } from "@/lib/templateActions";
import { TemplatesPanel } from "@/components/inbox/TemplatesPanel";

export default async function TemplatesPage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  await requireClientModulePage(clientId, "inbox", "inbox.view");
  const loaded = await loadTemplateCatalogAction(clientId);
  if (!loaded.ok) return <p className="p-5 text-sm text-muted">{loaded.error}</p>;
  return <TemplatesPanel quickRepliesContent={<QuickRepliesPanel clientId={clientId}/>} clientId={clientId} initialCatalog={loaded.catalog} />;
}
