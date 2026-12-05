/** fase-4 — the dashboard's shape while it loads: four tiles, the chart, the list. No text. */
export default function Loading() {
  const block = "animate-pulse rounded-xl bg-subtle motion-reduce:animate-none";
  return (
    <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4" role="status" aria-label="Cargando">
      <div className={`${block} h-8 w-48`} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className={`${block} h-[104px]`} />
        ))}
      </div>
      <div className="grid gap-3 lg:grid-cols-3">
        <div className={`${block} h-[260px] lg:col-span-2`} />
        <div className={`${block} h-[260px]`} />
      </div>
    </div>
  );
}
