"use client";

import { METRICS, type PeriodPhrases } from "@worker/metrics/dictionary.js";
import { MetricInfo, MetricLine } from "@/components/ui/MetricInfo";
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Popover } from "@/components/ui/Popover";
import { PeriodControl } from "@/components/ui/PeriodControl";
import { DASH, DEFINITIONS, fmtMoney, fmtPct, fmtRoas, type DataQuality, type MetricsRow } from "@/lib/campaignMetrics";
import type { Period, PeriodOption } from "@/lib/pipelinePeriod";
import type { CampaignResultRow, WeekRow } from "@/lib/campaignResultsData";

/**
 * PHASE 4 §2 — the «Resultados» views. Everything rendered here was computed and permission-
 * filtered on the server (web/lib/campaignResultsData.ts): when `canMoney` is false the rows carry
 * no `money` at all, and no money column is drawn. Numbers are cohort-based — the leads that
 * ENTERED in the period, followed to wherever they got — so the funnel never exceeds 100%.
 */

// ── period (URL-synced, same control as the pipeline) ────────────────────────────────────────────
export function ResultsPeriod({ period, months, defaultKey, tz }: { period: Period; months: PeriodOption[]; defaultKey: string; tz: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const onPeriod = (key: string, from?: string, to?: string) => {
    const p = new URLSearchParams(sp.toString());
    p.delete("from");
    p.delete("to");
    if (key === defaultKey) p.delete("period");
    else p.set("period", key);
    if (key === "custom" && from && to) {
      p.set("from", from);
      p.set("to", to);
    }
    const qs = p.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return (
    <PeriodControl
      period={period}
      months={months}
      onPeriod={onPeriod}
      label="Periodo en que entraron las ventas"
      triggerLabel={`Ventas que entraron: ${period.label}`}
      highlightKey={defaultKey}
      showCompare
      tz={tz}
    />
  );
}

/** D2: the same totals in the comparison window, written out (never a % against an open month). */
export function ResultsCompare({ compare }: { compare: { label: string; total: MetricsRow } | null }) {
  if (!compare) return null;
  const t = compare.total;
  return (
    <p className="text-xs text-muted" data-results-compare>
      {compare.label}: {t.leads} {t.leads === 1 ? "venta entró" : "ventas entraron"} · {t.paid} llegaron a pago
      {t.money ? ` · ${fmtMoney(t.money.ventas)} cobrado` : ""}
    </p>
  );
}

// ── a definition, one tap away (a real button, so it works on touch + keyboard) ──────────────────
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover
      label={label}
      align="left"
      contentWidth={260}
      renderTrigger={({ ref, open, toggle, controls }) => (
        <button
          ref={ref}
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={controls}
          aria-label={`Qué es: ${label}`}
          className="u-focus inline-flex size-[18px] shrink-0 items-center justify-center rounded-full border border-line-strong text-[0.625rem] font-semibold text-muted hover:text-foreground"
        >
          ?
        </button>
      )}
    >
      <p className="p-3 text-xs leading-relaxed text-foreground">{children}</p>
    </Popover>
  );
}

export function DataQualityBanner({ notice }: { notice: DataQuality | null }) {
  if (!notice) return null;
  return (
    <div role="note" className="mx-4 mt-3 rounded-sch-control border border-warn/30 bg-warn-soft px-3.5 py-2.5 md:mx-[20px]">
      <p className="text-sm font-medium text-warn">{notice.title}</p>
      <ul className="mt-0.5 text-xs text-muted">
        {notice.items.map((i) => <li key={i}>{i}</li>)}
      </ul>
      <p className="mt-1 text-xs text-muted">Para comparar con confianza, elige un periodo que empiece después.</p>
    </div>
  );
}

// ── one campaign ─────────────────────────────────────────────────────────────────────────────────
export function CampaignResultsSection({ m, weeks, canMoney, period }: { m: MetricsRow; weeks: WeekRow[]; canMoney: boolean; period: PeriodPhrases & { key: string } }) {
  return (
    <section aria-labelledby="results-title" className="border-t border-line-soft">
      <h2 id="results-title" className="sr-only">Resultados</h2>
      {canMoney && m.money ? <MoneyHeadline m={m} period={period} /> : null}
      <Funnel m={m} period={period} />
      <WeeklyTable weeks={weeks} canMoney={canMoney} />
    </section>
  );
}

function MoneyHeadline({ m, period }: { m: MetricsRow; period: PeriodPhrases & { key: string } }) {
  const money = m.money!;
  return (
    <div className="flex flex-wrap items-end gap-x-8 gap-y-3 px-4 py-4 md:px-[20px]">
      {/* The one bold number: what came back per peso. */}
      <div>
        <div className="flex items-center gap-1.5 text-xs text-muted">Retorno (ROAS) <InfoTip label="Retorno (ROAS)">{DEFINITIONS.roas}</InfoTip></div>
        <div className="u-tnum text-[2.25rem] font-semibold leading-none tracking-[-0.02em] text-foreground">{fmtRoas(money.roas)}</div>
      </div>
      <Stat label="Inversión" value={fmtMoney(money.spend)} tip={DEFINITIONS.spend} />
      {/* data-2 PR D: the cohort's money IS the dictionary's «Cobrado de las ventas que entraron» —
          the same figure, name and definition as the Pipeline's Pagó step. */}
      <div data-kpi="cobrado_cohorte">
        <div className="flex items-center gap-0.5 text-xs text-muted">{METRICS.cobrado_cohorte.label}<MetricInfo id="cobrado_cohorte" /></div>
        <div className="u-tnum text-lg font-semibold text-foreground">{fmtMoney(money.ventas)}</div>
        {period.key !== "all" ? <MetricLine id="cobrado_cohorte" period={period} className="block max-w-[22rem] text-[0.6875rem] leading-snug text-faint" /> : null}
      </div>
      <Stat label="Costo por lead" value={fmtMoney(money.costPerLead)} tip={DEFINITIONS.costPerLead} />
      <Stat label="Costo por cliente que pagó" value={fmtMoney(money.costPerPaid)} tip={DEFINITIONS.costPerPaid} />
    </div>
  );
}

function Stat({ label, value, tip }: { label: string; value: string; tip?: string }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-xs text-muted">{label}{tip ? <InfoTip label={label}>{tip}</InfoTip> : null}</div>
      <div className="u-tnum text-lg font-semibold text-foreground">{value}</div>
    </div>
  );
}

const STEPS: Array<{ key: keyof Pick<MetricsRow, "leads" | "qualified" | "booked" | "attended" | "paid">; label: string }> = [
  { key: "leads", label: "Leads" },
  { key: "qualified", label: "Calificados" },
  { key: "booked", label: "Reservas" },
  { key: "attended", label: "Asistencias" },
  { key: "paid", label: "Pagos" },
];

function Funnel({ m, period }: { m: MetricsRow; period: PeriodPhrases & { key: string } }) {
  return (
    <div className="border-t border-line-soft px-4 py-4 md:px-[20px]">
      <div className="flex items-center gap-0.5" data-kpi="ventas_entraron">
        <h3 className="text-xs font-semibold text-foreground">Embudo de estos leads</h3>
        <MetricInfo id="ventas_entraron" />
      </div>
      {period.key !== "all" ? <MetricLine id="ventas_entraron" period={period} className="block text-[0.6875rem] text-faint" /> : null}
      <ol className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-5">
        {STEPS.map((s) => {
          const n = m[s.key];
          const pct = m.leads > 0 ? n / m.leads : 0;
          return (
            <li key={s.key} className="min-w-0">
              <div className="text-xs text-muted">{s.label}</div>
              <div className="u-tnum text-lg font-semibold text-foreground">{n}</div>
              <div aria-hidden className="mt-1 h-1.5 overflow-hidden rounded-full bg-meter-track">
                <div className="h-full rounded-full bg-meter-fill" style={{ width: `${Math.round(pct * 100)}%` }} />
              </div>
              <div className="u-tnum mt-0.5 text-[0.6875rem] text-faint">{s.key === "leads" ? "base" : `${fmtPct(n, m.leads)} de los leads`}</div>
            </li>
          );
        })}
      </ol>
      <div className="mt-4 flex flex-wrap gap-x-8 gap-y-2 text-xs">
        <span className="flex items-center gap-1.5 text-muted">
          Sin respuesta del negocio <span className="u-tnum font-semibold text-foreground">{fmtPct(m.sinRespuesta, m.leads)}</span>
          <span className="u-tnum text-faint">({m.sinRespuesta})</span>
          <InfoTip label="Sin respuesta del negocio">{DEFINITIONS.sinRespuesta}</InfoTip>
        </span>
        <span className="flex items-center gap-1.5 text-muted">
          Dejaron de responder <span className="u-tnum font-semibold text-foreground">{fmtPct(m.dejaron, m.leads)}</span>
          <span className="u-tnum text-faint">({m.dejaron})</span>
          <InfoTip label="Dejaron de responder">{DEFINITIONS.dejaron}</InfoTip>
        </span>
      </div>
    </div>
  );
}

const TH = "whitespace-nowrap px-2.5 py-1.5 font-medium";
const TD = "u-tnum whitespace-nowrap px-2.5 py-2 text-right";

function WeeklyTable({ weeks, canMoney }: { weeks: WeekRow[]; canMoney: boolean }) {
  if (weeks.length === 0) return null;
  // Spend vs ventas, side by side, on one shared scale so a week's bars compare across weeks.
  const scale = canMoney ? Math.max(1, ...weeks.map((w) => Math.max(w.m.money?.spend ?? 0, w.m.money?.ventas ?? 0))) : 1;
  return (
    <div className="border-t border-line-soft">
      <div className="flex items-center gap-1.5 px-4 pt-4 md:px-[20px]">
        <h3 className="text-xs font-semibold text-foreground">Semana a semana</h3>
        <span className="text-xs text-muted">Cada lead cuenta en la semana en que entró{canMoney ? ", y la inversión en la suya" : ""}.</span>
      </div>
      <div className="mt-2 overflow-x-auto">
        <table className={`w-full border-collapse text-xs ${canMoney ? "min-w-[52rem]" : "min-w-[30rem]"}`}>
          <thead className="text-muted shadow-[0_1px_0_var(--line)]">
            <tr>
              <th scope="col" className={`${TH} sticky left-0 bg-surface pl-4 text-left md:pl-[20px]`}>Semana</th>
              {canMoney ? <th scope="col" className={`${TH} text-right`}>Inversión</th> : null}
              <th scope="col" className={`${TH} text-right`}>Leads</th>
              <th scope="col" className={`${TH} text-right`}>Calif.</th>
              <th scope="col" className={`${TH} text-right`}>Reservas</th>
              <th scope="col" className={`${TH} text-right`}>Asist.</th>
              <th scope="col" className={`${TH} text-right`}>Pagos</th>
              {canMoney ? <th scope="col" className={`${TH} text-right`} title={METRICS.cobrado_cohorte.label}>Cobrado</th> : null}
              {canMoney ? <th scope="col" className={`${TH} text-right`}>ROAS</th> : null}
              {canMoney ? <th scope="col" className={`${TH} text-left`}><span className="sr-only">Inversión frente a lo cobrado</span><Legend /></th> : null}
            </tr>
          </thead>
          <tbody>
            {weeks.map((w) => (
              <tr key={w.week} className="border-t border-line-soft">
                <th scope="row" className="sticky left-0 whitespace-nowrap bg-surface px-2.5 py-2 pl-4 text-left font-medium text-foreground md:pl-[20px]">
                  {w.label}
                  {w.share > 0 && w.share < 1 ? <span className="ml-1.5 font-normal text-faint">{Math.round(w.share * 7)}/7 días</span> : null}
                </th>
                {canMoney ? <td className={`${TD} text-foreground`}>{w.m.money && w.m.money.spend > 0 ? fmtMoney(w.m.money.spend) : DASH}</td> : null}
                <td className={`${TD} text-foreground`}>{w.m.leads}</td>
                <td className={`${TD} text-muted`}>{w.m.qualified}</td>
                <td className={`${TD} text-muted`}>{w.m.booked}</td>
                <td className={`${TD} text-muted`}>{w.m.attended}</td>
                <td className={`${TD} text-muted`}>{w.m.paid}</td>
                {canMoney ? <td className={`${TD} text-foreground`}>{w.m.money && w.m.money.ventas > 0 ? fmtMoney(w.m.money.ventas) : DASH}</td> : null}
                {canMoney ? <td className={`${TD} text-muted`}>{fmtRoas(w.m.money?.roas)}</td> : null}
                {canMoney ? (
                  <td className="w-[9rem] px-2.5 py-2" aria-hidden>
                    <PairBar spend={w.m.money?.spend ?? 0} ventas={w.m.money?.ventas ?? 0} scale={scale} />
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {weeks.some((w) => w.share > 0 && w.share < 1) && canMoney ? (
        <p className="px-4 py-2 text-[0.6875rem] text-faint md:px-[20px]">Una semana partida entre dos periodos aporta aquí solo sus días dentro del periodo.</p>
      ) : null}
    </div>
  );
}

function Legend() {
  return (
    <span className="inline-flex items-center gap-2 font-normal">
      <span className="inline-flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-meter-fill" />Inversión</span>
      <span className="inline-flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-foreground" />Cobrado</span>
    </span>
  );
}

function PairBar({ spend, ventas, scale }: { spend: number; ventas: number; scale: number }) {
  const w = (n: number) => `${Math.max(n > 0 ? 3 : 0, Math.round((n / scale) * 100))}%`;
  return (
    <span className="flex flex-col gap-0.5">
      <span className="h-1.5 rounded-full bg-meter-fill" style={{ width: w(spend) }} />
      <span className="h-1.5 rounded-full bg-foreground" style={{ width: w(ventas) }} />
    </span>
  );
}

// ── the comparison across campaigns ──────────────────────────────────────────────────────────────
type SortKey = "name" | "spend" | "leads" | "qualified" | "booked" | "attended" | "paid" | "ventas" | "cpl" | "cpp" | "roas" | "sinResp";

export function CampaignComparisonTable({ clientId, rows, total, canMoney, query }: { clientId: string; rows: CampaignResultRow[]; total: MetricsRow; canMoney: boolean; query: string }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: canMoney ? "spend" : "leads", dir: "desc" });
  const val = (r: CampaignResultRow): number | string => {
    const mo = r.m.money;
    switch (sort.key) {
      case "name": return r.name.toLocaleLowerCase("es");
      case "spend": return mo?.spend ?? -1;
      case "ventas": return mo?.ventas ?? -1;
      case "cpl": return mo?.costPerLead ?? Number.POSITIVE_INFINITY;
      case "cpp": return mo?.costPerPaid ?? Number.POSITIVE_INFINITY;
      case "roas": return mo?.roas ?? -1;
      case "sinResp": return r.m.leads ? r.m.sinRespuesta / r.m.leads : -1;
      default: return r.m[sort.key];
    }
  };
  const sorted = [...rows].sort((a, b) => {
    const av = val(a), bv = val(b);
    const cmp = av < bv ? -1 : av > bv ? 1 : a.name.localeCompare(b.name, "es");
    return sort.dir === "asc" ? cmp : -cmp;
  });
  const th = (k: SortKey, label: string, left = false) => <SortTh sort={sort} onSort={setSort} k={k} label={label} left={left} />;
  const cells = (m: MetricsRow, strong: boolean) => {
    const c = strong ? "text-foreground font-semibold" : "text-muted";
    return (
      <>
        {canMoney ? <td className={`${TD} ${strong ? c : "text-foreground"}`}>{m.money && m.money.spend > 0 ? fmtMoney(m.money.spend) : DASH}</td> : null}
        <td className={`${TD} ${strong ? c : "text-foreground"}`}>{m.leads}</td>
        <td className={`${TD} ${c}`}>{m.qualified}</td>
        <td className={`${TD} ${c}`}>{m.booked}</td>
        <td className={`${TD} ${c}`}>{m.attended}</td>
        <td className={`${TD} ${c}`}>{m.paid}</td>
        {canMoney ? <td className={`${TD} ${strong ? c : "text-foreground"}`}>{fmtMoney(m.money?.ventas)}</td> : null}
        {canMoney ? <td className={`${TD} ${c}`}>{fmtMoney(m.money?.costPerLead)}</td> : null}
        {canMoney ? <td className={`${TD} ${c}`}>{fmtMoney(m.money?.costPerPaid)}</td> : null}
        {canMoney ? <td className={`${TD} ${strong ? c : "text-foreground"}`}>{fmtRoas(m.money?.roas)}</td> : null}
        <td className={`${TD} ${c}`}>{fmtPct(m.sinRespuesta, m.leads)}</td>
      </>
    );
  };
  return (
    <section aria-label="Comparación de campañas" className="overflow-x-auto border-t border-line-soft">
      <table className={`w-full border-collapse text-xs ${canMoney ? "min-w-[64rem]" : "min-w-[36rem]"}`}>
        <thead className="sticky top-0 z-10 bg-surface text-muted shadow-[0_1px_0_var(--line)]">
          <tr>
            {th("name", "Campaña", true)}
            {canMoney ? th("spend", "Inversión") : null}
            {th("leads", "Leads")}
            {th("qualified", "Calificados")}
            {th("booked", "Reservas")}
            {th("attended", "Asistencias")}
            {th("paid", "Pagos")}
            {canMoney ? th("ventas", "Cobrado") : null}
            {canMoney ? th("cpl", "Costo/lead") : null}
            {canMoney ? th("cpp", "Costo/pago") : null}
            {canMoney ? th("roas", "ROAS") : null}
            {th("sinResp", "Sin resp.")}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.id ?? "none"} className={`border-t border-line-soft hover:bg-subtle/50 ${r.status === "ended" ? "opacity-70" : ""}`}>
              <th scope="row" className="sticky left-0 max-w-[14rem] truncate bg-surface px-2.5 py-2 pl-4 text-left font-medium text-foreground md:pl-[20px]">
                {r.id ? (
                  <Link href={`/clients/${clientId}/campaigns/${r.id}${query}`} className="u-focus hover:underline">{r.name}</Link>
                ) : (
                  <span className="text-muted">{r.name}</span>
                )}
              </th>
              {cells(r.m, false)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-line">
            <th scope="row" className="sticky left-0 bg-surface px-2.5 py-2 pl-4 text-left font-semibold text-foreground md:pl-[20px]">Total</th>
            {cells(total, true)}
          </tr>
        </tfoot>
      </table>
      <p className="px-4 py-2 text-[0.6875rem] text-faint md:px-[20px]">
        Cada fila sigue a los leads que entraron en el periodo con esa campaña como su propio origen.
        {canMoney ? " Pagos y ventas cuentan lo cobrado, aunque se haya cobrado después." : " Pagos cuenta a quienes ya pagaron, aunque hayan pagado después."}
      </p>
    </section>
  );
}

function SortTh({ sort, onSort, k, label, left }: { sort: { key: SortKey; dir: "asc" | "desc" }; onSort: (s: { key: SortKey; dir: "asc" | "desc" }) => void; k: SortKey; label: string; left?: boolean }) {
  const active = sort.key === k;
  const toggle = () => onSort(active ? { key: k, dir: sort.dir === "asc" ? "desc" : "asc" } : { key: k, dir: k === "name" || k === "cpl" || k === "cpp" ? "asc" : "desc" });
  return (
    <th scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} className={`${TH} ${left ? "sticky left-0 bg-surface pl-4 text-left md:pl-[20px]" : "text-right"}`}>
      <button type="button" onClick={toggle} className={`u-focus inline-flex items-center gap-1 hover:text-foreground ${left ? "" : "flex-row-reverse"}`}>
        {label}
        <span aria-hidden className="text-[0.625rem] text-faint">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
      </button>
    </th>
  );
}
