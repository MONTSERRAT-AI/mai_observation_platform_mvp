import { connection } from "next/server";
import { notFound } from "next/navigation";
import { loadMyDayView } from "@/lib/myDayData";
import { MyDayPanel } from "@/components/scheduling/MyDayPanel";
import { ResultsFrame } from "@/components/results/ResultsFrame";

/**
 * fase-4b — «Mi día», a professional's home: today, his own appointments and numbers only.
 * Gating and the whole payload come from `loadMyDayView` (own-only, server-enforced); anyone who
 * is not a professional login with performance.own gets a 404.
 */
export default async function MiDiaPage({ params }: { params: Promise<{ clientId: string }> }) {
  await connection();
  const { clientId } = await params;
  const res = await loadMyDayView(clientId);
  if (!res.ok) notFound();
  return (
    <ResultsFrame clientId={res.clientId} current="my-day">
      <MyDayPanel initial={res} />
    </ResultsFrame>
  );
}
