import './pipeline-results.css';

/** Actual server-query Suspense fallback: no fake totals, timestamps or stored result. */
export function PipelineResultsLoading() {
  return <div className="pipeline-results rs-surface" aria-busy="true"><div className="pr-surface"><header className="pr-header"><div className="pr-heading"><h1>Pipeline</h1><p>Leads iniciados en el periodo seleccionado · consultando las fuentes</p></div></header><div className="pr-card pr-loading" role="status"><div className="pr-skeleton"/><div className="pr-skeleton"/><p>Calculando con los datos del periodo…</p></div></div></div>;
}
