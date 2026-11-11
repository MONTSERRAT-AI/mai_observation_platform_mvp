"use client";

import { useMemo, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ModuleSurface, SurfaceHeader } from "@/components/ui/module/ModuleSurface";
import { Segmented } from "@/components/ui/controls";
import { PeriodControl } from "@/components/ui/PeriodControl";
import { DASH, fmtMoney, fmtPct } from "@/lib/campaignMetrics";
import type { SalesView } from "@/lib/salesData";
import type { ProductSalesViewRow, ServiceProSalesRow, ServiceSalesRow } from "@/lib/salesView";

/**
 * PHASE 4 §3 — «Qué se vende»: per service, per professional and products, for one period. The
 * payload was permission-filtered on the server (web/lib/salesData.ts): without `canMoney` no row
 * carries `money` and no money column is drawn; a Staff login only ever receives its own rows.
 */

type Vista = "servicios" | "profesionales" | "productos";
const INPUT = "u-focus h-[44px] rounded-sch-control border border-line-strong bg-surface px-2.5 text-xs text-foreground outline-none lg:h-[30px]";
const TH = "whitespace-nowrap px-2.5 py-1.5 font-medium";
const TD = "u-tnum whitespace-nowrap px-2.5 py-2 text-right";

export function SalesPanel({ view }: { view: SalesView }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const asked = sp.get("vista");
  // A Staff login has no «Por profesional» view (only its own rows) — that link falls back to Servicios.
  const vista: Vista = asked === "productos" ? "productos" : asked === "profesionales" && !view.isStaff ? "profesionales" : "servicios";

  const nav = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "") p.delete(k);
      else p.set(k, v);
    }
    const qs = p.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const onPeriod = (key: string, from?: string, to?: string) =>
    nav({ period: key === view.defaultPeriodKey ? null : key, from: key === "custom" ? from ?? null : null, to: key === "custom" ? to ?? null : null });

  const controls = (
    <>
      {!view.isStaff && view.professionals.length > 1 ? (
        <select aria-label="Profesional" value={view.selectedPro ?? ""} onChange={(e) => nav({ pro: e.target.value || null })} className={`${INPUT} max-w-[12rem]`}>
          <option value="">Todos los profesionales</option>
          {view.professionals.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      ) : null}
      <PeriodControl period={view.period} months={view.periodMonths} onPeriod={onPeriod} label="Periodo de las citas" triggerLabel={`Citas de: ${view.period.label}`} highlightKey={view.defaultPeriodKey} />
    </>
  );

  const t = view.servicesTotal;
  return (
    <ModuleSurface label="Qué se vende">
      <SurfaceHeader
        title={view.isStaff ? "Lo que haces" : "Qué se vende"}
        summary={
          view.isStaff
            ? "Tus citas del periodo, por servicio: cuántas se reservaron, cuántas se atendieron y cuántas no llegaron."
            : view.canMoney
              ? "Cada servicio y cada profesional: reservas, asistencias, inasistencias y lo cobrado. Los productos van aparte."
              : "Cada servicio y cada profesional: reservas, asistencias e inasistencias. Los productos van aparte."
        }
        actions={controls}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-6">
        {/* The period at a glance — one line, so the tables stay the focus. */}
        <div className="flex flex-wrap items-end gap-x-8 gap-y-3 border-t border-line-soft px-4 py-4 md:px-[20px]">
          {view.canMoney && t.money ? (
            <div>
              <div className="text-xs text-muted">Cobrado en servicios</div>
              <div className="u-tnum text-[2rem] font-semibold leading-none tracking-[-0.02em] text-foreground">{fmtMoney(t.money.cobrado)}</div>
            </div>
          ) : null}
          <Figure label="Reservas" value={String(t.bookings)} />
          <Figure label="Asistieron" value={`${t.attended}`} sub={fmtPct(t.attended, t.bookings)} />
          <Figure label="No llegaron" value={`${t.noShows}`} sub={fmtPct(t.noShows, t.bookings)} />
          {view.canMoney && t.money ? <Figure label="Ticket promedio" value={fmtMoney(t.money.ticket)} /> : null}
        </div>

        <div className="border-t border-line-soft px-4 py-3 md:px-[20px]">
          <Segmented
            label="Vista"
            size="sm"
            value={vista}
            options={[
              { value: "servicios", label: "Servicios" },
              ...(view.isStaff ? [] : [{ value: "profesionales" as const, label: "Por profesional" }]),
              { value: "productos", label: "Productos" },
            ] as Array<{ value: Vista; label: string }>}
            onChange={(v) => nav({ vista: v === "servicios" ? null : v })}
          />
        </div>

        {vista === "servicios" ? <ServicesTable rows={view.services} canMoney={view.canMoney} /> : null}
        {vista === "profesionales" && !view.isStaff ? <ProfessionalsTable rows={view.byProfessional} canMoney={view.canMoney} /> : null}
        {vista === "productos" ? <ProductsTable rows={view.products} canMoney={view.canMoney} isStaff={view.isStaff} /> : null}

        <p className="px-4 pt-2 text-[0.6875rem] text-faint md:px-[20px]">
          Cuenta las citas que empezaban en el periodo. Reservas no incluye las canceladas.
          {view.canMoney ? " Cobrado = lo registrado en el cobro de cada cita (sin anulados); ticket promedio = cobrado ÷ citas cobradas." : ""}
        </p>
      </div>
    </ModuleSurface>
  );
}

function Figure({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-xs text-muted">{label}</div>
      <div className="u-tnum text-lg font-semibold text-foreground">
        {value}
        {sub && sub !== DASH ? <span className="ml-1.5 text-xs font-normal text-muted">{sub}</span> : null}
      </div>
    </div>
  );
}

// ── a small sortable table (keys + values supplied per table) ──────────────────────────────────────
interface Col<R> {
  key: string;
  label: string;
  num?: boolean;
  value: (r: R) => number | string;
  render: (r: R) => ReactNode;
}

function useSorted<R>(rows: R[], cols: Col<R>[], initial: string) {
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: initial, dir: "desc" });
  const sorted = useMemo(() => {
    const col = cols.find((c) => c.key === sort.key) ?? cols[0];
    return [...rows].sort((a, b) => {
      const av = col.value(a), bv = col.value(b);
      const cmp = av < bv ? -1 : av > bv ? 1 : 0;
      return sort.dir === "asc" ? cmp : -cmp;
    });
  }, [rows, cols, sort]);
  return { sort, setSort, sorted };
}

function Head<R>({ cols, sort, setSort }: { cols: Col<R>[]; sort: { key: string; dir: "asc" | "desc" }; setSort: (s: { key: string; dir: "asc" | "desc" }) => void }) {
  return (
    <thead className="sticky top-0 z-10 bg-surface text-muted shadow-[0_1px_0_var(--line)]">
      <tr>
        {cols.map((c, i) => {
          const active = sort.key === c.key;
          const toggle = () => setSort(active ? { key: c.key, dir: sort.dir === "asc" ? "desc" : "asc" } : { key: c.key, dir: c.num ? "desc" : "asc" });
          return (
            <th key={c.key} scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} className={`${TH} ${c.num ? "text-right" : "text-left"} ${i === 0 ? "sticky left-0 bg-surface pl-4 md:pl-[20px]" : ""}`}>
              <button type="button" onClick={toggle} className={`u-focus inline-flex items-center gap-1 hover:text-foreground ${c.num ? "flex-row-reverse" : ""}`}>
                {c.label}
                <span aria-hidden className="text-[0.625rem] text-faint">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
              </button>
            </th>
          );
        })}
      </tr>
    </thead>
  );
}

const FIRST = "sticky left-0 max-w-[14rem] truncate bg-surface px-2.5 py-2 pl-4 text-left font-medium text-foreground md:pl-[20px]";

function countCols<R extends { bookings: number; attended: number; noShows: number }>(): Col<R>[] {
  return [
    { key: "bookings", label: "Reservas", num: true, value: (r) => r.bookings, render: (r) => r.bookings },
    { key: "attended", label: "Asistieron", num: true, value: (r) => r.attended, render: (r) => r.attended },
    { key: "noShows", label: "No llegaron", num: true, value: (r) => r.noShows, render: (r) => (r.noShows ? <span>{r.noShows} <span className="text-faint">{fmtPct(r.noShows, r.bookings)}</span></span> : 0) },
  ];
}
function moneyCols<R extends { money?: { cobrado: number; ticket: number | null } }>(): Col<R>[] {
  return [
    { key: "cobrado", label: "Cobrado", num: true, value: (r) => r.money?.cobrado ?? -1, render: (r) => fmtMoney(r.money?.cobrado) },
    { key: "ticket", label: "Ticket prom.", num: true, value: (r) => r.money?.ticket ?? -1, render: (r) => fmtMoney(r.money?.ticket) },
  ];
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="border-t border-line-soft px-4 py-8 text-center text-sm text-muted md:px-[20px]">{children}</p>;
}

function ServicesTable({ rows, canMoney }: { rows: ServiceSalesRow[]; canMoney: boolean }) {
  const cols = useMemo<Col<ServiceSalesRow>[]>(
    () => [{ key: "service", label: "Servicio", value: (r) => r.service.toLocaleLowerCase("es"), render: (r) => r.service }, ...countCols<ServiceSalesRow>(), ...(canMoney ? moneyCols<ServiceSalesRow>() : [])],
    [canMoney],
  );
  const { sort, setSort, sorted } = useSorted(rows, cols, canMoney ? "cobrado" : "bookings");
  if (rows.length === 0) return <Empty>No hubo citas en este periodo. Prueba con otro mes.</Empty>;
  return (
    <section aria-label="Por servicio" className="overflow-x-auto border-t border-line-soft">
      <table className={`w-full border-collapse text-xs ${canMoney ? "min-w-[40rem]" : "min-w-[26rem]"}`}>
        <Head cols={cols} sort={sort} setSort={setSort} />
        <tbody>
          {sorted.map((r) => (
            <tr key={r.serviceId} className="border-t border-line-soft hover:bg-subtle/50">
              {cols.map((c, i) => (i === 0 ? <th key={c.key} scope="row" className={FIRST}>{c.render(r)}</th> : <td key={c.key} className={`${TD} ${i === 1 || c.key === "cobrado" ? "text-foreground" : "text-muted"}`}>{c.render(r)}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ProfessionalsTable({ rows, canMoney }: { rows: ServiceProSalesRow[]; canMoney: boolean }) {
  const cols = useMemo<Col<ServiceProSalesRow>[]>(
    () => [
      { key: "professional", label: "Profesional", value: (r) => r.professional.toLocaleLowerCase("es"), render: (r) => r.professional },
      { key: "service", label: "Servicio", value: (r) => r.service.toLocaleLowerCase("es"), render: (r) => r.service },
      ...countCols<ServiceProSalesRow>(),
      ...(canMoney ? moneyCols<ServiceProSalesRow>() : []),
    ],
    [canMoney],
  );
  const { sort, setSort, sorted } = useSorted(rows, cols, canMoney ? "cobrado" : "bookings");
  if (rows.length === 0) return <Empty>No hubo citas en este periodo. Prueba con otro mes.</Empty>;
  return (
    <section aria-label="Por profesional" className="overflow-x-auto border-t border-line-soft">
      <table className={`w-full border-collapse text-xs ${canMoney ? "min-w-[48rem]" : "min-w-[34rem]"}`}>
        <Head cols={cols} sort={sort} setSort={setSort} />
        <tbody>
          {sorted.map((r) => (
            <tr key={`${r.staffId}:${r.serviceId}`} className="border-t border-line-soft hover:bg-subtle/50">
              {cols.map((c, i) =>
                i === 0 ? (
                  <th key={c.key} scope="row" className={FIRST}>{c.render(r)}</th>
                ) : i === 1 ? (
                  <td key={c.key} className="max-w-[14rem] truncate px-2.5 py-2 text-left text-foreground">{c.render(r)}</td>
                ) : (
                  <td key={c.key} className={`${TD} ${i === 2 || c.key === "cobrado" ? "text-foreground" : "text-muted"}`}>{c.render(r)}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ProductsTable({ rows, canMoney, isStaff }: { rows: ProductSalesViewRow[]; canMoney: boolean; isStaff: boolean }) {
  const cols = useMemo<Col<ProductSalesViewRow>[]>(
    () => [
      { key: "product", label: "Producto", value: (r) => r.product.toLocaleLowerCase("es"), render: (r) => r.product },
      ...(isStaff ? [] : [{ key: "seller", label: "Vendió", value: (r: ProductSalesViewRow) => r.seller.toLocaleLowerCase("es"), render: (r: ProductSalesViewRow) => r.seller }]),
      { key: "quantity", label: "Unidades", num: true, value: (r) => r.quantity, render: (r) => r.quantity },
      { key: "sales", label: "Ventas", num: true, value: (r) => r.sales, render: (r) => r.sales },
      ...(canMoney ? [{ key: "cobrado", label: "Cobrado", num: true, value: (r: ProductSalesViewRow) => r.money?.cobrado ?? -1, render: (r: ProductSalesViewRow) => fmtMoney(r.money?.cobrado) }] : []),
    ],
    [canMoney, isStaff],
  );
  const { sort, setSort, sorted } = useSorted(rows, cols, canMoney ? "cobrado" : "quantity");
  if (rows.length === 0) return <Empty>No se cobraron productos en las citas de este periodo.</Empty>;
  return (
    <section aria-label="Productos" className="overflow-x-auto border-t border-line-soft">
      <table className="w-full min-w-[28rem] border-collapse text-xs">
        <Head cols={cols} sort={sort} setSort={setSort} />
        <tbody>
          {sorted.map((r) => (
            <tr key={r.key} className="border-t border-line-soft hover:bg-subtle/50">
              {cols.map((c, i) => (i === 0 ? <th key={c.key} scope="row" className={FIRST}>{c.render(r)}</th> : <td key={c.key} className={c.num ? `${TD} text-foreground` : "px-2.5 py-2 text-left text-muted"}>{c.render(r)}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-4 py-2 text-[0.6875rem] text-faint md:px-[20px]">«Ventas» = cobros que incluyeron el producto. «Vendió» = la persona registrada en la línea del cobro.</p>
    </section>
  );
}
