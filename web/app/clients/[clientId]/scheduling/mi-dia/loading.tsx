/** fase-4b — «Mi día» while it loads: three tiles, the next appointment, the list. No text. */
export default function Loading() {
  const block = "animate-pulse rounded-xl bg-subtle motion-reduce:animate-none";
  return (
    <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4" role="status" aria-label="Cargando">
      <div className={`${block} h-8 w-40`} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className={`${block} col-span-2 h-[76px] sm:col-span-1`} />
        <div className={`${block} h-[76px]`} />
        <div className={`${block} h-[76px]`} />
      </div>
      <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className={`${block} h-[180px]`} />
        <div className={`${block} h-[280px]`} />
      </div>
    </div>
  );
}
