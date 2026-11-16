import { connection } from "next/server";
import { parseScreenParams } from "@/lib/outbound/screenNav";
import { OutboundScreen } from "@/components/outbound/OutboundScreen";

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * /clients/{id}/webhooks — «Envíos a otras apps». Access is decided in the layout (and every API
 * call re-checks it). The URL carries the tab and, on Entregas, the filters + the open delivery
 * (?tab=entregas&disparador=…&destino=…&estado=…&dia=…&entrega=…), validated here; anything
 * malformed is dropped.
 */
export default async function ClientWebhooksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await connection();
  const s = parseScreenParams(await searchParams);
  return <OutboundScreen initialTab={s.tab} initialDeliveryId={s.deliveryId} initialDeliveryFilters={s.deliveryFilters} />;
}
