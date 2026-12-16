"use client";

import { useEffect, useRef, useState } from "react";
import s from "./valueDashboard.module.css";
import { cx, InfoIcon, KindTag, TipBox, tipAttr, V } from "./bits";
import { MaiMascot } from "@/components/inbox/MaiMascot";
import { AttentionCard, BotActionsCard, CohortCard, EstimateCard, HealthCard, OutOfHoursCard, ReservationsCard } from "./sections";
import { AssumptionsDialog } from "./AssumptionsDialog";
import { buttonClass } from "@/components/ui/controls";
import { FilterBar, PeriodFilter, ResultsHeader } from "@/components/ui/FilterBar";
import { periodMonthOptions, resolvePeriod as resolveControlPeriod } from "@/lib/pipelinePeriod";
import { useIsOverlayWidth } from "@/components/ui/Overlay";
import {
  dailyBars,
  detailGroups,
  estimateView,
  fmtDay,
  kpis as buildKpis,
  METRIC_TEXT,
  updatedLabel,
  type KpiView,
  type LensKey,
  type MetricId,
  type ModeKey,
  metricLineOf,
} from "@/lib/valueDashboardView";
import { localToday, VALUE_PERIOD_RULES, type ValueDashboardData } from "@worker/analytics/valueDashboardModel.js";

/**
 * VALUE DASHBOARD — the client shell (prototype «Dashboard Valor», spec v3.1).
 *
 * Data: the first period is server-rendered; a period change fetches
 * /api/analytics/{client}/value. Every request carries a sequence number and aborts the one
 * before it, so a slow OLD response can never overwrite the NEW selection. While a period
 * loads, every data-dependent value becomes a neutral placeholder (no stale number, no $0)
 * and bars drop to their base; values return exact, fading in.
 */

/** The period as the URL carries it (the shared params: period, from, to). */
type Sel = { key: string; from: string; to: string };

export function ValueDashboard({
  clientId,
  initial,
  initialError,
}: {
  clientId: string;
  initial: ValueDashboardData | null;
  initialError: string | null;
}) {
  const [data, setData] = useState<ValueDashboardData | null>(initial);
  const [status, setStatus] = useState<"ready" | "loading" | "error">(initial ? "ready" : "error");
  const [errorMsg, setErrorMsg] = useState<string | null>(initialError);
  const [sel, setSel] = useState<Sel>(() =>
    initial ? { key: initial.period.key, from: initial.period.customFrom, to: initial.period.customTo } : { key: "this_month", from: "", to: "" },
  );
  const [lens, setLens] = useState<LensKey>("creadas");
  const [mode, setMode] = useState<ModeKey>("count");
  const [detail, setDetail] = useState<{ open: boolean; metric: MetricId }>({ open: false, metric: "res" });
  const [help, setHelp] = useState<MetricId | null>(null);
  const [dialog, setDialog] = useState<"assumptions" | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [today] = useState(() => localToday(new Date(), initial?.tz ?? "America/Bogota"));
  const narrow = useIsOverlayWidth(1099.98);

  const seq = useRef(0);
  const ctrl = useRef<AbortController | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const helpRef = useRef<HTMLDivElement | null>(null);

  useEffect(
    () => () => {
      ctrl.current?.abort();
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  // Escape and outside-click close the open help.
  useEffect(() => {
    if (!help) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHelp(null);
    };
    const onDown = (e: PointerEvent) => {
      if (helpRef.current?.contains(e.target as Node)) return;
      setHelp(null);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [help]);

  function flash(msg: string) {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  }

  async function load(next: Sel) {
    const id = ++seq.current;
    ctrl.current?.abort();
    const ac = new AbortController();
    ctrl.current = ac;
    setSel(next);
    setStatus("loading");
    const qs = new URLSearchParams({ period: next.key });
    if (next.key === "custom") {
      qs.set("from", next.from);
      qs.set("to", next.to);
    }
    try {
      const res = await fetch(`/api/analytics/${clientId}/value?${qs}`, { signal: ac.signal, cache: "no-store" });
      const json = await res.json();
      if (id !== seq.current) return; // a newer selection owns the screen
      if (!res.ok) {
        setErrorMsg(typeof json?.error === "string" && res.status === 400 ? json.error : null);
        setStatus("error");
        return;
      }
      setData(json as ValueDashboardData);
      setErrorMsg(null);
      setStatus("ready");
      window.history.replaceState(null, "", `${window.location.pathname}?${qs}`);
    } catch {
      if (ac.signal.aborted || id !== seq.current) return;
      setErrorMsg(null);
      setStatus("error");
    }
  }

  /** D2: the shared control picks a key; the server resolves the window with the one resolver. */
  function pickPeriod(key: string, from?: string, to?: string) {
    setHelp(null);
    void load({ key, from: key === "custom" ? from ?? "" : "", to: key === "custom" ? to ?? "" : "" });
  }

  function openMetric(id: MetricId) {
    setHelp(null);
    setDetail((d) => (d.open && d.metric === id ? { ...d, open: false } : { open: true, metric: id }));
  }

  const loading = status === "loading";

  /* ----------------------------------------------------- hard error, no data -- */
  if (!data) {
    return (
      <div className={s.root}>
        <ErrorBlock message={errorMsg} onRetry={() => void load(sel)} retrying={loading} />
      </div>
    );
  }

  const ev = estimateView(data);
  const kpis = buildKpis(data, ev);
  const vk = `${data.period.fromDay}-${data.period.toDay}-${data.generatedAt}`;
  const controlPeriod = resolveControlPeriod({ period: sel.key, from: sel.from, to: sel.to }, new Date(), data.tz, VALUE_PERIOD_RULES);
  const periodMonths = periodMonthOptions(data.schedulingSince ? new Date(data.schedulingSince) : null, new Date(), data.tz);
  const automatedCount = kpis[0].value;
  const noActivity =
    !loading && status !== "error" && automatedCount === "0" && data.health.executions === 0 && totalOf(data) === 0;
  const groups = detailGroups(data, detail.metric, ev);
  const bars = dailyBars(data, detail.metric, ev);
  const maxBar = Math.max(0, ...bars.map((b) => b.v ?? 0));
  const dk = kpis.find((k) => k.id === detail.metric)!;

  return (
    <div className={s.root} aria-busy={loading || undefined}>
      {/* ---------------------------------------------------------- header -- */}
      <ResultsHeader
        title="El valor de tu automatización"
        updated={loading ? "Actualizando…" : updatedLabel(data.generatedAt, data.tz)}
        filters={
          <FilterBar>
            <PeriodFilter period={controlPeriod} months={periodMonths} onPeriod={pickPeriod} label="Periodo" customRules={VALUE_PERIOD_RULES} tz={data.tz} />
          </FilterBar>
        }
      />

      {/* --------------------------------------------------------- banners -- */}
      {!loading && status !== "error" && data.coverage ? (
        <div role="status" className={cx(s.banner, s.bannerWarn)}>
          <WarnIcon />
          <span>
            <strong style={{ fontWeight: 600 }}>Datos parciales.</strong> La agenda registra citas desde el {fmtDay(data.coverage.since, true)}, a mitad del periodo: los
            totales cubren {data.coverage.coveredDays} de {data.period.days} días y no hay comparación con el periodo anterior.
          </span>
        </div>
      ) : null}
      {noActivity ? (
        <div role="status" className={cx(s.banner, s.bannerInfo)}>
          <InfoIcon />
          <span>
            <strong style={{ fontWeight: 600, color: "var(--foreground)" }}>Sin actividad automatizada en este periodo.</strong> No hubo reservas del bot ni de la página
            ni ejecuciones: los ceros son medidos. Prueba con otro periodo o revisa que el asistente y el WhatsApp del negocio estén funcionando.
          </span>
        </div>
      ) : null}

      {status === "error" ? (
        <ErrorBlock message={errorMsg} onRetry={() => void load(sel)} retrying={false} />
      ) : (
        <>
          {/* ------------------------------------------------------- KPIs -- */}
          <section aria-label="Resumen" className={s.kpis}>
            {kpis.map((k, i) => {
              const sel = detail.open && detail.metric === k.id;
              const t = METRIC_TEXT[k.id];
              return (
                <div
                  key={k.id}
                  className={cx(s.kpi, s.enter, k.kind === "estimate" && s.kpiEst, sel && s.kpiSel, help === k.id && s.kpiRaised)}
                  style={{ ["--i" as string]: i }}
                  ref={help === k.id ? helpRef : undefined}
                  // The WHOLE card opens its breakdown. Its own controls (the help button,
                  // the breakdown button, the help popover) handle their clicks themselves;
                  // keyboard users reach the same action through the inner button.
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("button, a, input, [role=dialog]")) return;
                    openMetric(k.id);
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>
                    <span className={s.kpiLabel}>{k.label}</span>
                    <button
                      type="button"
                      className={cx(s.infoBtn, "u-focus u-tap")}
                      aria-label={`Qué mide: ${k.label}`}
                      aria-expanded={help === k.id}
                      onClick={() => {
                        if (narrow) openMetric(k.id);
                        else setHelp(help === k.id ? null : k.id);
                      }}
                    >
                      <InfoIcon />
                    </button>
                  </div>
                  <button type="button" className={s.kpiOpen} onClick={() => openMetric(k.id)} aria-expanded={sel} aria-controls="vd-detail">
                    <span className="sr-only">Ver desglose de </span>
                    <V loading={loading} k={vk} w="6ch" className={cx(s.kpiValue, k.small && s.kpiValueSmall)}>
                      {k.value}
                      {k.unit ? <span className={s.kpiUnit}> {k.unit}</span> : null}
                    </V>
                    <KpiCompare k={k} loading={loading} vk={vk} />
                  </button>
                  {k.split ? <SplitBar {...k.split} loading={loading} /> : null}
                  {k.charges ? <ChargeMeter {...k.charges} loading={loading} /> : null}
                  {k.id === "time" ? (
                    <>
                      {/* «Tiempo liberado» is unchanged (fase-1 C): its line and its note stay; only the chips went. */}
                      <span className={s.kpiLine} data-metric-line={k.id}>
                        {metricLineOf(k.id, data.period)}
                      </span>
                      <div className={s.kpiFoot}>
                        <V loading={loading} k={vk} w="10ch" className={s.note}>
                          {k.note}
                        </V>
                      </div>
                    </>
                  ) : null}
                  {help === k.id && !narrow ? (
                    <div role="dialog" aria-label={`Qué mide: ${k.label}`} className={s.popover} style={{ top: 44, left: 12, right: 12, minWidth: 280 }}>
                      <InPeriod k={k} data={data} />
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>Qué cuenta</span>
                        <span className={s.secondary}>{t.cuenta}</span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>Qué deja fuera</span>
                        <span className={s.secondary}>{t.excluye}</span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>Fecha que usa</span>
                        <span className={s.secondary}>{t.fecha}</span>
                      </div>
                      <span className={s.tertiary}>{t.tipo}</span>
                      <button type="button" onClick={() => openMetric(k.id)} className={buttonClass({ variant: "secondary", size: "sm" })} style={{ alignSelf: "flex-start" }}>
                        Ver desglose
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </section>

          {/* ------------------------------------------------ detail panel -- */}
          <div className={cx(s.collapse, detail.open && s.collapseOpen)} inert={!detail.open}>
            <div className={s.collapseInner}>
              <section id="vd-detail" role="region" aria-labelledby="vd-dt" className={s.detail}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <h2 id="vd-dt" className={s.h2}>
                      {METRIC_TEXT[detail.metric].label}
                    </h2>
                    {dk.kind === "estimate" ? <KindTag kind="estimate" /> : null}
                  </div>
                  <button type="button" onClick={() => setDetail((d) => ({ ...d, open: false }))} className={buttonClass({ variant: "secondary", size: "sm" })} aria-label="Ocultar desglose">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                      <path d="M4 10l4-4 4 4" />
                    </svg>
                    Ocultar
                  </button>
                </div>
                <div className={s.detailCols}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <V
                        loading={loading}
                        k={`${vk}-${detail.metric}`}
                        w="6ch"
                        style={{ fontSize: dk.small ? 22 : 36, fontWeight: 600, letterSpacing: "-0.02em", lineHeight: 1.1 }}
                      >
                        {dk.value}
                      </V>
                      <KpiCompare k={dk} loading={loading} vk={`${vk}-${detail.metric}`} style={{ fontSize: 14 }} />
                    </div>
                    <InPeriod k={dk} data={data} size={13.5} />
                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600 }}>Qué cuenta</span>
                      <span className={s.secondary} style={{ fontSize: 13.5, lineHeight: 1.5 }}>
                        {METRIC_TEXT[detail.metric].cuenta}
                      </span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600 }}>Qué deja fuera</span>
                      <span className={s.secondary} style={{ fontSize: 13.5, lineHeight: 1.5 }}>
                        {METRIC_TEXT[detail.metric].excluye}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
                    {groups.map((g) => (
                      <div key={g.title} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                        <span className={s.overline}>{g.title}</span>
                        {g.rows.map((r) => (
                          <div key={r.label} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            <div style={{ display: "flex", alignItems: "baseline", gap: 10, fontSize: 14 }}>
                              <span className={s.secondary} style={{ flex: 1 }}>
                                {r.label}
                              </span>
                              <V loading={loading} k={`${vk}-${detail.metric}`} w="5ch" style={{ fontWeight: 600 }}>
                                {r.val}
                              </V>
                            </div>
                            {r.widthPct !== null ? (
                              <span className={s.track} style={{ height: 6 }} aria-hidden>
                                <span className={cx(s.fill, s[`t-${r.tone}`])} style={{ width: `${loading ? 0 : r.widthPct}%` }} />
                              </span>
                            ) : null}
                            {r.sub ? <span className={s.note}>{r.sub}</span> : null}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
                    <span className={s.overline}>POR DÍA</span>
                    <TipBox>
                    <div role="img" aria-label={`Distribución diaria: ${METRIC_TEXT[detail.metric].label}`} className={s.days}>
                      {bars.map((b) => (
                        <span
                          key={`${detail.metric}-${b.day}`}
                          {...tipAttr(b.tip, loading)}
                          className={cx(
                            s.dayBar,
                            b.v === null ? s.dayUnknown : b.v === 0 ? s.dayEmpty : detail.metric === "time" ? s["t-time"] : s["t-bot"],
                          )}
                          style={{ height: loading ? "2%" : b.v === null ? "18%" : `${Math.max(maxBar > 0 ? (b.v / maxBar) * 100 : 0, 2)}%` }}
                        />
                      ))}
                    </div>
                    </TipBox>
                    <div className={s.tertiary} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                      <span>{fmtDay(data.period.fromDay)}</span>
                      <span>{fmtDay(data.period.toDay)}</span>
                    </div>
                    {bars.some((b) => b.v === null) ? (
                      <span className={s.note}>
                        {detail.metric === "time" ? "Días rayados: sin supuestos vigentes." : "Días rayados: había citas, pero ninguna con precio guardado."}
                      </span>
                    ) : null}
                    {detail.metric === "time" ? (
                      <button type="button" onClick={() => setDialog("assumptions")} className={buttonClass({ variant: "primary" })} style={{ marginTop: 8, alignSelf: "flex-start" }}>
                        Revisar supuestos
                      </button>
                    ) : null}
                  </div>
                </div>
              </section>
            </div>
          </div>

          {/* --------------------------------------------------------- grid -- */}
          <div className={s.grid}>
            <ReservationsCard data={data} loading={loading} vk={vk} lens={lens} mode={mode} onLens={setLens} onMode={setMode} style={{ ["--i" as string]: 4 }} />
            <OutOfHoursCard data={data} loading={loading} vk={vk} style={{ ["--i" as string]: 5 }} />
            <AttentionCard data={data} loading={loading} vk={vk} style={{ ["--i" as string]: 6 }} />
            <EstimateCard data={data} loading={loading} vk={vk} ev={ev} onOpen={() => setDialog("assumptions")} style={{ ["--i" as string]: 7 }} />
            <CohortCard data={data} loading={loading} vk={vk} style={{ ["--i" as string]: 8 }} />
            <BotActionsCard data={data} loading={loading} vk={vk} style={{ ["--i" as string]: 9 }} />
            {data.health.usesN8n === false ? null : <HealthCard data={data} loading={loading} vk={vk} style={{ ["--i" as string]: 10 }} />}
          </div>
        </>
      )}

      <span className={s.tertiary} style={{ fontSize: 12, textAlign: "center", padding: "4px 0 8px" }}>
        {data.client.name} · Impulsado por M_AI
      </span>

      {dialog === "assumptions" ? (
        <AssumptionsDialog
          clientId={clientId}
          data={data}
          today={today}
          onClose={() => setDialog(null)}
          onSaved={(msg) => {
            setDialog(null);
            flash(msg);
            void load(sel);
          }}
        />
      ) : null}
      {toast ? (
        <div role="status" className={s.toast}>
          {toast}
        </div>
      ) : null}
    </div>
  );
}

function totalOf(d: ValueDashboardData): number {
  const k = d.conversations.classes;
  return k.conIntervencionHumana + k.u2CitaBot + k.enCurso + k.u1RespondidaPorBot + k.conTurnosSinRespuesta;
}

function WarnIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden style={{ flex: "none", marginTop: 2 }}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 4.8v3.8M8 11v.2" />
    </svg>
  );
}

const TONE = { up: "up", down: "down", flat: "flat", reference: "muted" } as const;

/** The ONE line under a value: «▲ 43 % vs oct», the previous value in the hover title. Without a
 *  comparison nothing is written here (the reason is in the ⓘ) — except on «Tiempo liberado»,
 *  which keeps its reasons visible. */
function KpiCompare({ k, loading, vk, style }: { k: KpiView; loading: boolean; vk: string; style?: React.CSSProperties }) {
  if (k.compare) {
    return (
      <V loading={loading} k={vk} w="14ch" className={cx(s.delta, s[TONE[k.compare.tone]])} style={style}>
        <span title={k.compare.title} data-compare={k.compare.tone}>
          {k.compare.text}
          <span className="sr-only"> ({k.compare.title})</span>
        </span>
      </V>
    );
  }
  if (k.id === "time" && k.compareNote) {
    return (
      <V loading={loading} k={vk} w="14ch" className={cx(s.delta, s.muted)} style={style}>
        {k.compareNote}
      </V>
    );
  }
  return null;
}

/** «En este periodo» inside the ⓘ and the breakdown: the dictionary line, the card's figures, and
 *  why there is no comparison — the sentences that used to sit under the value. */
function InPeriod({ k, data, size = 12 }: { k: KpiView; data: ValueDashboardData; size?: number }) {
  const lines = [metricLineOf(k.id, data.period), k.note, k.id !== "time" ? k.compareNote : null].filter(Boolean) as string[];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3 }} data-metric-detail={k.id}>
      <span style={{ fontSize: size === 12 ? 12 : 12.5, fontWeight: 600 }}>En este periodo</span>
      {lines.map((l, i) => (
        <span key={l} className={s.secondary} style={size === 12 ? undefined : { fontSize: size, lineHeight: 1.5 }} data-metric-line={i === 0 ? k.id : undefined}>
          {l}
        </span>
      ))}
    </div>
  );
}

/** «Reservas creadas» by channel: one slim two-part bar and a tiny legend with the numbers. */
function SplitBar({ bot, page, loading }: { bot: number; page: number; loading: boolean }) {
  return (
    <div className={s.split} data-split style={loading ? { visibility: "hidden" } : undefined}>
      <div className={s.splitBar} aria-hidden>
        {bot > 0 ? <span className={s.splitBot} style={{ flexGrow: bot }} /> : null}
        {page > 0 ? <span className={s.splitPage} style={{ flexGrow: page }} /> : null}
      </div>
      <div className={s.splitLegend}>
        <span className={s.splitItem}>
          <MaiMascot size={14} />
          <strong>{bot.toLocaleString("es-CO")}</strong> bot
        </span>
        <span className={s.splitItem}>
          <PageIcon />
          <strong>{page.toLocaleString("es-CO")}</strong> página
        </span>
      </div>
    </div>
  );
}

/** «Valor generado»: of the same appointments, how many have a recorded payment. */
function ChargeMeter({ cobradas, citas, loading }: { cobradas: number; citas: number; loading: boolean }) {
  const pct = citas > 0 ? Math.min(100, (cobradas / citas) * 100) : 0;
  return (
    <div className={s.charge} data-charges style={loading ? { visibility: "hidden" } : undefined}>
      <div className={s.chargeTrack} aria-hidden>
        <span className={s.chargeFill} style={{ width: `${pct}%` }} />
      </div>
      <span className={s.chargeText}>
        <strong>{cobradas.toLocaleString("es-CO")}</strong> de {citas.toLocaleString("es-CO")} {citas === 1 ? "cita cobrada" : "citas cobradas"}
      </span>
    </div>
  );
}

function PageIcon() {
  return (
    <svg className={s.pageIcon} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M2.5 5.75h11M5 8.5h6M5 10.75h4" />
    </svg>
  );
}

function ErrorBlock({ message, onRetry, retrying }: { message: string | null; onRetry: () => void; retrying: boolean }) {
  return (
    <div
      role="alert"
      className={s.card}
      style={{ padding: "40px 24px", alignItems: "center", gap: 10, textAlign: "center" }}
    >
      <span style={{ width: 44, height: 44, borderRadius: "50%", background: "var(--vd-err-bg)", color: "var(--vd-err)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
          <path d="M8 2.2l6.2 11H1.8z" />
          <path d="M8 6.6v3M8 11.4v.2" />
        </svg>
      </span>
      <span style={{ fontSize: 17, fontWeight: 600 }}>No pudimos cargar el dashboard</span>
      <span className={s.secondary} style={{ maxWidth: 420, fontSize: 14, lineHeight: 1.5 }}>
        {message ?? "Tus datos no se perdieron: falló la consulta. Vuelve a intentarlo en unos segundos."}
      </span>
      <button type="button" onClick={onRetry} disabled={retrying} className={buttonClass({ variant: "primary" })} style={{ marginTop: 6 }}>
        {retrying ? "Reintentando…" : "Reintentar"}
      </button>
    </div>
  );
}
