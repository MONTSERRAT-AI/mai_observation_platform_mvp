"use client";

import { useState, useTransition, type CSSProperties, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { PeriodControl } from "@/components/ui/PeriodControl";
import { Popover } from "@/components/ui/Popover";
import { fmtMoney } from "@/lib/campaignMetrics";
import type { SalesView } from "@/lib/salesData";
import { salesAttendance, salesCsv, salesMetricValue, SALES_BREAKDOWN, salesResultRows, salesRowsSorted, type SalesMetric, type SalesResultRow, type SalesTab } from "@/lib/salesResults";
import { METRICS, type MetricId, type PeriodPhrases } from "@worker/metrics/dictionary.js";
import { MetricInfo, MetricLine } from "@/components/ui/MetricInfo";
import "./sales-results.css";

const series = (i: number) => Math.min(i, 3);
const color = (i: number) => `var(--sales-series-${series(i)}-bg)`;
const ink = (i: number) => `var(--sales-series-${series(i)}-ink)`;
const plotColor = (i: number) => `var(--sales-plot-${series(i)})`;
const metricName = (m: SalesMetric) => ({ cobrado: "Cobrado", attended: "Atendidas", bookings: "Citas", quantity: "Unidades" })[m];
const metricShort = (m: SalesMetric) => ({ cobrado: "cobrado registrado", attended: "citas atendidas", bookings: "citas", quantity: "unidades" })[m];
const metricFormat = (v: number, m: SalesMetric) => m === "cobrado" ? (v ? fmtMoney(v) : "$0 registrado") : String(v);
const tabTitle = (tab: SalesTab) => tab === "servicios" ? "Servicios" : tab === "productos" ? "Productos" : "Equipo · total por profesional";

function Icon({ name }: { name: "calendar" | "chevron" | "right" | "lock" | "download" | "alert" }) {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {name === "calendar" ? <><rect x="4" y="5.5" width="16" height="14.5" rx="2.5" /><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" /></> : null}
    {name === "chevron" ? <path d="m7 10 5 5 5-5" /> : null}
    {name === "right" ? <path d="m9 6 6 6-6 6" /> : null}
    {name === "lock" ? <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></> : null}
    {name === "download" ? <path d="M12 4v11m-5-4.5 5 5 5-5M5 20h14" /> : null}
    {name === "alert" ? <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5M12 16v.1" /></> : null}
  </svg>;
}

function periodText(view: SalesView) {
  if (view.periodDescription) return view.periodDescription;
  const { fromIso, toIso } = view.period;
  const short = (d: string | number, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("es-CO", { timeZone: view.timezone ?? "America/Bogota", ...opts }).format(new Date(d)).replaceAll(".", "");
  if (fromIso && toIso) return `Citas del ${short(fromIso, { day: "numeric", month: "short" })} al ${short(new Date(toIso).getTime() - 1, { day: "numeric", month: "short", year: "numeric" })}`;
  return fromIso ? `Citas desde el ${short(fromIso, { day: "numeric", month: "short", year: "numeric" })}` : "Citas de todo el historial disponible";
}

function periodButton(view: SalesView) {
  if (/^\d{4}-\d{2}$/.test(view.period.key)) {
    const [year, month] = view.period.key.split("-").map(Number);
    const label = new Intl.DateTimeFormat("es-CO", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1))).replaceAll(".", "");
    return label.charAt(0).toUpperCase() + label.slice(1) + ` ${year}`;
  }
  return view.period.label;
}

/** Reference composition, with server-scoped data and count-only graphs for count-only viewers. */
export function SalesPanel({ view }: { view: SalesView }) {
  const router = useRouter(), pathname = usePathname(), sp = useSearchParams();
  const [pending, startTransition] = useTransition();
  const asked = sp.get("vista");
  const tab: SalesTab = asked === "productos" ? "productos" : asked === "profesionales" && !view.isStaff ? "profesionales" : "servicios";
  const [metricChoice, setMetric] = useState<SalesMetric | null>(null);
  const [selection, setSelection] = useState<Partial<Record<SalesTab, string>>>({});
  const [downloaded, setDownloaded] = useState(false);
  const metrics: SalesMetric[] = [...(view.canMoney ? ["cobrado" as const] : []), ...(tab === "productos" ? ["quantity" as const] : ["attended" as const, "bookings" as const])];
  const metric = metricChoice && metrics.includes(metricChoice) ? metricChoice : metrics[0];
  const raw = salesResultRows(view, tab);
  const rows = salesRowsSorted(raw, metric, view.canMoney);
  const selected = rows.find((r) => r.key === selection[tab]) ?? rows[0];
  const pick = (key: string) => setSelection((s) => ({ ...s, [tab]: key }));
  const state = view.state ?? "normal", loading = state === "loading";
  const empty = state === "empty" || (!loading && !view.dataUnavailable && raw.length === 0);
  const nav = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === "") p.delete(k); else p.set(k, v); }
    startTransition(() => router.push(p.size ? `${pathname}?${p}` : pathname, { scroll: false }));
  };
  const changeTab = (next: SalesTab) => { setMetric(null); nav({ vista: next === "servicios" ? null : next }); };
  const onPeriod = (key: string, from?: string, to?: string) => nav({ period: key === view.defaultPeriodKey ? null : key, from: key === "custom" ? from ?? null : null, to: key === "custom" ? to ?? null : null });
  const description = periodText(view);
  const selectedName = view.professionals.find((p) => p.id === view.selectedPro)?.name ?? (view.isStaff ? "Tu agenda" : "Todos");
  const filterLabel = tab === "productos" ? "Vendedor registrado" : "Profesional de la cita";
  const updated = view.updatedLabel ?? `Actualizado ${new Intl.DateTimeFormat("es-CO", { timeZone: view.timezone ?? "America/Bogota", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(view.asOf))}`;
  const tabs = [
    { key: "servicios" as const, label: "Servicios", count: view.services.length },
    { key: "productos" as const, label: "Productos", count: view.productSummary?.length ?? 0 },
    ...(!view.isStaff ? [{ key: "profesionales" as const, label: "Por profesional", count: new Set(view.byProfessional.map((p) => p.staffId)).size }] : []),
  ];
  const download = () => {
    const href = URL.createObjectURL(new Blob([salesCsv(rows, tab, view.canMoney)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = href; a.download = `ventas-${tab}-${view.period.key}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(href); setDownloaded(true);
  };
  return <main className="rs-surface rs-sales -m-[var(--content-pad)]" aria-label="Ventas" aria-busy={pending || loading}>
    <div className="sales-content">
      <header className="sales-header">
        <div className="sales-heading"><h1>Ventas</h1><div className="sales-description"><strong>{description}</strong><span className="sales-dot">·</span><span>por fecha de la cita, no del pago</span>{state !== "error" ? <><span className="sales-dot">·</span><span>{updated}</span></> : null}</div></div>
        <div className="sales-controls"><div className="sales-control-row">
          <div className="sales-period"><Icon name="calendar" /><PeriodControl period={view.period} months={view.periodMonths} onPeriod={onPeriod} label="Periodo de las citas" triggerLabel={periodButton(view)} highlightKey={view.defaultPeriodKey} showCompare tz={view.timezone} /></div>
          <Popover label={filterLabel} contentWidth={256} sheetOnMobile renderTrigger={({ ref, open, toggle, controls }) => <button ref={ref} type="button" className="sales-button sales-filter" onClick={toggle} aria-expanded={open} aria-controls={controls} aria-haspopup="dialog" disabled={view.isStaff}><span>{filterLabel}</span><strong>{selectedName}</strong><Icon name="chevron" /></button>}>
            {({ close }) => <div className="sales-filter-menu" role="group" aria-label={filterLabel}>
              {!view.isStaff ? <button type="button" aria-pressed={!view.selectedPro} onClick={() => { nav({ pro: null }); close(); }}>Todos</button> : null}
              {view.professionals.map((p) => <button key={p.id} type="button" aria-pressed={view.selectedPro === p.id} onClick={() => { nav({ pro: p.id }); close(); }}>{p.name}</button>)}
            </div>}
          </Popover>
        </div><span className="sales-control-help">Periodo y filtro afectan a toda la pantalla.</span></div>
      </header>
      {state === "error" || state === "partial" ? <div role="status" className={`sales-banner sales-banner-${state}`}><Icon name="alert" /><span><strong>{state === "error" ? view.dataUnavailable ? "No pudimos cargar este cálculo." : "No pudimos actualizar." : "Datos incompletos."}</strong> {state === "error" ? view.dataUnavailable ? "No hay un cálculo guardado disponible. Reintenta para consultar los datos del periodo." : `Ves el último cálculo guardado (${updated.replace(/^Actualizado /, "")}). Puede haber cambiado.` : view.partialReason ?? "Hay cobros sin servicio asignado; el cobrado por servicio es parcial."}</span>{state === "error" ? <button type="button" className="sales-button" onClick={() => view.referenceExample ? nav({ qaState: null }) : startTransition(() => router.refresh())}>Reintentar</button> : null}</div> : null}
      {loading ? <div role="status" aria-label="Cargando" className="sales-loading"><div className="sales-loading-cards"><i /><i /><i /></div><i className="sales-loading-chart" /><span>Calculando con los datos del periodo…</span></div> : null}
      {empty ? <div className="sales-card sales-empty"><strong>{tab === "productos" ? "No se cobraron productos en este periodo" : `No hubo citas en ${periodButton(view).toLowerCase()}`}</strong><span>{tab === "productos" ? "No hay líneas de producto en cobros registrados de las citas con estos filtros." : "El periodo no tiene citas no canceladas con estos filtros."}</span><button className="sales-button" type="button" onClick={() => nav({ period: null, from: null, to: null, pro: null, qaState: null })}>Volver al periodo inicial</button></div> : null}
      {!loading ? <div role="tablist" aria-label="Qué ver" className="sales-tabs">{tabs.map((t, i) => <button key={t.key} id={`sales-tab-${t.key}`} type="button" role="tab" aria-selected={tab === t.key} aria-controls="sales-tabpanel" tabIndex={tab === t.key ? 0 : -1} onClick={() => changeTab(t.key)} onKeyDown={(e) => {
        const next = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
        if (next !== null) { e.preventDefault(); document.getElementById(`sales-tab-${tabs[next].key}`)?.focus(); changeTab(tabs[next].key); }
      }}>{t.label}<span>{view.dataUnavailable ? "—" : t.count}</span></button>)}</div> : null}
      {view.dataUnavailable ? <SalesUnavailable tab={tab} canMoney={view.canMoney} /> : null}
      {!empty && !loading && !view.dataUnavailable ? <div id="sales-tabpanel" role="tabpanel" aria-labelledby={`sales-tab-${tab}`} className="sales-tabpanel">
        <SalesKpis view={view} tab={tab} rows={rows} />
        <div className="sales-grid">
          <section className="sales-card sales-chart" aria-label={`${tabTitle(tab)} · gráfico`}>
            <div className="sales-card-heading"><div><h2>{tabTitle(tab)}</h2><span>{tab === "servicios" ? `Bloques: el tamaño es la parte del total · ${metricShort(metric)}` : metric === "cobrado" ? `Barras: cobrado en ${tab === "productos" ? "productos" : "servicios"} registrado, en pesos` : metric === "attended" ? "Barras: citas atendidas (completadas)" : metric === "bookings" ? "Barras: citas no canceladas" : "Barras: unidades vendidas"}</span></div><div className="sales-metrics" role="group" aria-label="Medida">{metrics.map((m) => <button key={m} type="button" aria-pressed={metric === m} onClick={() => setMetric(m)}>{metricName(m)}</button>)}</div></div>
            {tab === "servicios" ? <ServiceBlocks rows={rows} metric={metric} selected={selected?.key} onSelect={pick} /> : <RankBars rows={rows} metric={metric} selected={selected?.key} onSelect={pick} reference={!!view.referenceExample && tab === "profesionales"} />}
            {tab !== "servicios" ? <div className="sales-chart-footer"><span>Escala de 0 a {metricFormat(Math.max(...rows.map((r) => salesMetricValue(r, metric)), 1), metric)}.</span><span>{tab === "productos" ? "El filtro de esta vista es el vendedor registrado, no necesariamente quien hizo la cita." : "Cobrado en servicios y en productos se muestran por separado."}</span></div> : null}
          </section>
          <SalesDetail row={selected} tab={tab} canMoney={view.canMoney} reference={!!view.referenceExample} />
          <SalesTable rows={rows} selected={selected?.key} onSelect={pick} tab={tab} canMoney={view.canMoney} description={description} reference={!!view.referenceExample} onDownload={download} />
        </div>
      </div> : null}
      {downloaded ? <span role="status" className="sales-download-status">CSV descargado{view.referenceExample ? " · datos de ejemplo" : ""}.</span> : null}
    </div>
  </main>;
}

function SalesUnavailable({ tab, canMoney }: { tab: SalesTab; canMoney: boolean }) {
  const labels = tab === "productos" ? [METRICS.cobrado_productos.label, "Unidades", "Cobros con productos"] : [METRICS.cobrado_servicios.label, METRICS.citas.label, METRICS.atendidas.label, ...(canMoney ? [METRICS.ticket_promedio.label] : [])];
  return <div id="sales-tabpanel" role="tabpanel" aria-labelledby={`sales-tab-${tab}`} className="sales-tabpanel">
    <div className="sales-kpis">{labels.map((label, i) => <Kpi key={label} label={label} value={!canMoney && i === 0 ? null : "—"} sub={!canMoney && i === 0 ? "Tu permiso no incluye importes." : "Cálculo no disponible"} />)}</div>
    <div className="sales-grid"><section className="sales-card sales-chart"><div className="sales-card-heading"><div><h2>{tabTitle(tab)}</h2><span>El gráfico requiere los datos del periodo.</span></div></div><div className="sales-unavailable-chart">Cálculo no disponible</div></section><aside className="sales-card sales-detail"><span className="sales-detail-kicker">DETALLE</span><span>No se pudo consultar el detalle. Usa Reintentar para volver a cargarlo.</span></aside><section className="sales-card sales-table-card"><div className="sales-card-heading"><div><h2>{tabTitle(tab)} · tabla</h2><span>Los datos no están disponibles. No se generará una descarga vacía.</span></div></div></section></div>
  </div>;
}

function SalesKpis({ view, tab, rows }: { view: SalesView; tab: SalesTab; rows: SalesResultRow[] }) {
  const t = view.servicesTotal, total = rows.reduce((s, r) => s + (r.money?.cobrado ?? 0), 0);
  const partial = view.state === "partial" ? "Parcial: faltan datos del periodo" : undefined;
  const c = view.compare, p = view.period;
  const money = <Kpi metric={tab === "productos" ? "cobrado_productos" : "cobrado_servicios"} period={p} value={view.canMoney ? fmtMoney(tab === "productos" ? total : t.money?.cobrado) : null} sub="Tu permiso no incluye importes." detail={view.canMoney ? partial : undefined} compare={tab !== "productos" && c?.total.money ? `${c.label}: ${fmtMoney(c.total.money.cobrado)}` : undefined} />;
  return <div className="sales-kpis">{money}{tab === "productos" ? <>
    <Kpi label="Unidades" value={String(rows.reduce((s, r) => s + r.quantity, 0))} sub={`de ${rows.length} productos`} />
    <Kpi label="Cobros con productos" value={view.productPaymentCount === null ? "Sin dato" : String(view.productPaymentCount)} sub={view.productPaymentCount === null ? "Un cobro puede incluir varios productos; no se obtiene sumando filas" : "Cobros únicos registrados con al menos un producto"} dashed={view.productPaymentCount === null} />
  </> : <>
    <Kpi metric="citas" period={p} value={String(t.bookings)} compare={c ? `${c.label}: ${c.total.bookings}` : undefined} />
    <Kpi metric="atendidas" period={p} value={String(t.attended)} detail={`${salesAttendance(t)} de las citas · ${t.noShows} no llegaron · ${t.unclosed} sin cerrar`} compare={c ? `${c.label}: ${c.total.attended}` : undefined} />
    {view.canMoney ? <Kpi metric="ticket_promedio" period={p} value={fmtMoney(t.money?.ticket)} compare={c?.total.money ? `${c.label}: ${fmtMoney(c.total.money.ticket)}` : undefined} /> : null}
  </>}</div>;
}

/** A number card. With `metric`, its name, its one line (universe · date basis) and its info button
 *  come from the dictionary (data-2 PR D); `sub` is then only the locked/unavailable sentence. Cards
 *  that are not dictionary metrics (Unidades, Cobros con productos) keep their own `label` + `sub`. */
function Kpi({ label, metric, period, value, sub, detail, dashed, compare }: { label?: string; metric?: MetricId; period?: PeriodPhrases; value: string | null; sub?: string; detail?: string; dashed?: boolean; compare?: string }) {
  const name = metric ? METRICS[metric].label : label;
  return <div className={`sales-card sales-kpi ${dashed ? "sales-dashed" : ""}`} data-kpi={metric}><span className="sales-kpi-label"><span>{name}</span>{metric ? <MetricInfo id={metric} /> : null}</span>{value === null ? <strong className="sales-locked"><Icon name="lock" />Sin permiso de importes</strong> : <strong className="sales-kpi-value">{value}</strong>}{metric && period && value !== null && value !== "—" ? <MetricLine id={metric} period={period} className="sales-kpi-sub" /> : <span className="sales-kpi-sub">{sub}</span>}{detail && value !== null ? <span className="sales-kpi-sub sales-kpi-detail">{detail}</span> : null}{compare && value !== null ? <span className="sales-kpi-sub" data-kpi-compare>{compare}</span> : null}</div>;
}

function ServiceBlocks({ rows, metric, selected, onSelect }: { rows: SalesResultRow[]; metric: SalesMetric; selected?: string; onSelect: (key: string) => void }) {
  const total = rows.reduce((n, r) => n + salesMetricValue(r, metric), 0) || 1;
  return <div className="sales-blocks">{rows.map((r, i) => {
    const value = salesMetricValue(r, metric), p = value / total * 100;
    return <button type="button" key={r.key} aria-pressed={selected === r.key} aria-label={`${r.name}: ${metricFormat(value, metric)}, ${Math.round(p)} % del total`} onClick={() => onSelect(r.key)} className={`sales-block ${p > 30 ? "sales-block-major" : ""}`} style={{ flex: `${Math.max(p, 1).toFixed(1)} 1 ${Math.max(p, 8).toFixed(1)}%`, background: color(i), color: ink(i) }}><span>{r.name}</span><strong>{metricFormat(value, metric)}</strong><small>{Math.round(p)} % del total</small></button>;
  })}</div>;
}

function RankBars({ rows, metric, selected, onSelect, reference }: { rows: SalesResultRow[]; metric: SalesMetric; selected?: string; onSelect: (key: string) => void; reference: boolean }) {
  const total = rows.reduce((n, r) => n + salesMetricValue(r, metric), 0) || 1, max = Math.max(...rows.map((r) => salesMetricValue(r, metric)), 1);
  const legend = [...rows.slice(0, 3).map((r, i) => ({ name: r.name, value: salesMetricValue(r, metric), color: plotColor(i) })), ...(rows.length > 3 ? [{ name: "Resto", value: rows.slice(3).reduce((s, r) => s + salesMetricValue(r, metric), 0), color: plotColor(3) }] : [])];
  return <>
    <div className="sales-share"><strong>Reparto del total · {metricShort(metric)}</strong><div className="sales-share-strip">{rows.map((r, i) => {
      const value = salesMetricValue(r, metric), label = `${r.name}: ${Math.round(value / total * 100)} % del total`;
      return <button key={r.key} type="button" aria-label={label} title={label} aria-pressed={selected === r.key} onClick={() => onSelect(r.key)} style={{ width: `${value / total * 100}%`, minWidth: value ? 3 : 0, background: plotColor(i) }} />;
    })}</div><div className="sales-share-legend">{legend.map((l) => <span key={l.name}><i style={{ background: l.color }} />{l.name} <strong>{Math.round(l.value / total * 100)} %</strong></span>)}</div></div>
    {reference ? <span className="sales-example">Cifras de ejemplo: la captura no trae el total por profesional</span> : null}
    <div className="sales-rank">{rows.map((r) => {
      const value = salesMetricValue(r, metric);
      return <button className="sales-rank-row" type="button" key={r.key} aria-pressed={selected === r.key} aria-label={`${r.name}: ${metricFormat(value, metric)}`} onClick={() => onSelect(r.key)}><span className="sales-rank-name">{r.name}</span><span className="sales-rank-track"><i style={{ width: `${value / max * 100}%`, minWidth: value ? 6 : 0, background: selected === r.key ? "var(--sales-rank-active)" : "var(--sales-rank-rest)" }} /></span><strong className="sales-rank-value">{metricFormat(value, metric)}<Icon name="right" /></strong></button>;
    })}</div>
  </>;
}

function SalesDetail({ row, tab, canMoney, reference }: { row?: SalesResultRow; tab: SalesTab; canMoney: boolean; reference: boolean }) {
  const sub = row?.services ? [...row.services].sort((a, b) => canMoney ? (b.money?.cobrado ?? 0) - (a.money?.cobrado ?? 0) : b.attended - a.attended) : [];
  const subMax = Math.max(...sub.map((s) => canMoney ? s.money?.cobrado ?? 0 : s.attended), 1);
  return <aside className="sales-card sales-detail" aria-label="Detalle de la selección" aria-live="polite">{row ? <>
    <span className="sales-detail-kicker">{tab === "servicios" ? "SERVICIO" : tab === "productos" ? "PRODUCTO" : `PROFESIONAL${reference ? " · CIFRAS DE EJEMPLO" : ""}`}</span><h2>{row.name}</h2>
    {tab !== "productos" ? <div className="sales-mix"><span>{row.bookings} {row.bookings === 1 ? "cita" : "citas"} no canceladas</span><div className="sales-mix-bar" aria-hidden="true">{SALES_BREAKDOWN.map((b) => <i key={b.key} style={{ width: `${row.bookings ? row[b.key] / row.bookings * 100 : 0}%`, background: b.color }} />)}</div><div className="sales-mix-legend">{SALES_BREAKDOWN.map((b) => <span key={b.key} data-breakdown={b.key}><i style={{ background: b.color }} /><span>{b.label}</span><strong>{row[b.key]}</strong></span>)}</div></div> : null}
    <div className="sales-facts">
      {tab === "productos" ? <Fact label="Unidades" value={row.quantity} /> : <Fact label="Atendidas" value={`${salesAttendance(row)} de las citas`} />}
      <Fact label={`Cobrado en ${tab === "productos" ? "productos" : "servicios"}`} value={canMoney ? metricFormat(row.money?.cobrado ?? 0, "cobrado") : "Sin permiso de importes"} help={canMoney && !row.money?.cobrado ? "No hay cobros registrados; no significa que fuera gratis." : undefined} />
      {tab === "productos" ? <Fact label="Cobros que lo incluyen" value={row.sales ?? "Sin dato"} help="No se suman entre productos: un cobro puede incluir varios." /> : null}
      {tab === "servicios" && canMoney ? <Fact label="Ticket promedio" value={row.money?.ticket == null ? "Sin cobros" : fmtMoney(row.money.ticket)} help="cobrado ÷ citas con servicio cobrado" /> : null}
    </div>
    {sub.length ? <><strong className="sales-sub-title">Sus servicios</strong>{sub.map((s) => <div key={s.serviceId} className="sales-sub-service"><span>{s.service}<strong>{canMoney ? fmtMoney(s.money?.cobrado) : `${s.attended} atendidas`}</strong></span><i><i style={{ width: `${(canMoney ? s.money?.cobrado ?? 0 : s.attended) / subMax * 100}%` }} /></i></div>)}</> : null}
  </> : <span>Toca una barra para ver su detalle.</span>}</aside>;
}

function Fact({ label, value, help }: { label: string; value: ReactNode; help?: string }) {
  return <div className="sales-fact"><span><span>{label}</span><strong>{value}</strong></span>{help ? <small>{help}</small> : null}</div>;
}

function SalesTable({ rows, selected, onSelect, tab, canMoney, description, reference, onDownload }: { rows: SalesResultRow[]; selected?: string; onSelect: (key: string) => void; tab: SalesTab; canMoney: boolean; description: string; reference: boolean; onDownload: () => void }) {
  type Column = { label: string; cell: (r: SalesResultRow) => ReactNode; key: string };
  const cols: Column[] = [{ key: "name", label: tab === "servicios" ? "Servicio" : tab === "productos" ? "Producto" : `Profesional${reference ? " (ejemplo)" : ""}`, cell: (r) => r.name }, ...(tab === "productos" ? [{ key: "quantity", label: "Unidades", cell: (r: SalesResultRow) => r.quantity }] : [
    { key: "bookings", label: METRICS.citas.label, cell: (r: SalesResultRow) => r.bookings }, { key: "attended", label: "Atendidas", cell: (r: SalesResultRow) => r.attended }, { key: "noShows", label: "No llegaron", cell: (r: SalesResultRow) => r.noShows }, ...(tab === "servicios" ? [{ key: "unclosed", label: "Sin cerrar", cell: (r: SalesResultRow) => r.unclosed }, { key: "upcoming", label: "Próximas", cell: (r: SalesResultRow) => r.upcoming }] : []), { key: "percent", label: "% atendidas", cell: salesAttendance },
  ]), ...(canMoney ? [{ key: "cobrado", label: `Cobrado en ${tab === "productos" ? "productos" : "servicios"}`, cell: (r: SalesResultRow) => fmtMoney(r.money?.cobrado) }, ...(tab === "servicios" ? [{ key: "ticket", label: "Ticket promedio", cell: (r: SalesResultRow) => fmtMoney(r.money?.ticket) }] : [])] : [])];
  const total: SalesResultRow = { key: "total", name: "Total", bookings: 0, attended: 0, noShows: 0, unclosed: 0, upcoming: 0, quantity: 0, sales: null, ...(canMoney ? { money: { cobrado: 0, ticket: null } } : {}) };
  for (const r of rows) { total.bookings += r.bookings; total.attended += r.attended; total.noShows += r.noShows; total.unclosed += r.unclosed; total.upcoming += r.upcoming; total.quantity += r.quantity; if (total.money) total.money.cobrado += r.money?.cobrado ?? 0; }
  const tableStyle = { "--sales-columns": cols.length - 1, ...(tab === "servicios" && canMoney ? { "--sales-template": "var(--sales-first-column) repeat(6,minmax(90px,1fr)) minmax(138px,1.35fr) minmax(122px,1.15fr)" } : {}), minWidth: tab === "servicios" && canMoney ? 950 : 150 + (cols.length - 1) * 96 } as CSSProperties;
  return <section className="sales-card sales-table-card" aria-label={`${tabTitle(tab)} · tabla`}><div className="sales-card-heading"><div><h2>{tabTitle(tab)} · tabla</h2><span>{description} · {rows.length} filas · toca una fila para ver su detalle</span></div><button className="sales-download" type="button" onClick={onDownload}><Icon name="download" />Descargar CSV</button></div>
    <div className="sales-table-scroll"><table className="sales-table" style={tableStyle} aria-label={tabTitle(tab)}><thead><tr>{cols.map((c) => <th key={c.key} scope="col">{c.label}</th>)}</tr></thead><tbody>{rows.map((r) => <tr key={r.key} data-selected={r.key === selected} onClick={() => onSelect(r.key)}><th scope="row"><button type="button" aria-pressed={r.key === selected} onClick={() => onSelect(r.key)}>{r.name}</button></th>{cols.slice(1).map((c) => <td key={c.key} className={c.key === "noShows" && r.noShows ? "sales-no-shows" : undefined}>{c.cell(r)}</td>)}</tr>)}</tbody><tfoot><tr>{cols.map((c) => <td key={c.key}>{c.key === "ticket" ? "—" : c.cell(total)}</td>)}</tr></tfoot></table></div>
    <span className="sales-table-foot">{tab === "productos" ? "Unidades e importes se pueden sumar. Las ventas por producto no: un mismo cobro puede incluir varios productos." : "El ticket promedio no se suma ni se promedia entre filas: es cobrado ÷ citas con servicio cobrado de cada fila."}{!canMoney ? " Sin permiso de importes, la descarga tampoco incluye dinero." : ""}{tab === "servicios" ? " Los bloques pequeños tienen un tamaño mínimo para poder leerlos; los porcentajes muestran la parte exacta del total." : ""}</span>
  </section>;
}
