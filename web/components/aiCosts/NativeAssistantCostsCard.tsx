import type { NativeAssistantCostSummary } from '@worker/analytics/nativeAssistantCosts.js';
import s from '@/components/value/valueDashboard.module.css';
import a from './aiCosts.module.css';

const n=(v:number)=>v.toLocaleString('es-CO');
const money=(groups:NativeAssistantCostSummary['whatsapp']['money'])=>groups.length?groups.map(g=>`${g.currency} ${g.amount.toLocaleString('es-CO',{maximumFractionDigits:6})}`).join(' · '):'Sin importe confirmado';

/** Part of Costos: operational evidence, direct charges and shared costs stay distinct. */
export function NativeAssistantCostsCard({data:d}:{data:NativeAssistantCostSummary}) {
  return <section className={`${s.card} ${a.nativeSummary}`} aria-labelledby="native-costs-title">
    <h2 id="native-costs-title" className={s.h2}>Asistente compartido · piloto</h2>
    <p className={s.sub}>Consumo atribuido al negocio y al número del trabajo original. Las reservas de seguridad no son consumo facturado.</p>
    <div className={a.tableWrap}><table className={a.table} role="table">
      <thead><tr><th>Concepto</th><th>Uso del periodo</th><th>Importe y cobertura</th></tr></thead>
      <tbody>
        <tr><td>IA</td><td data-label="Uso del periodo">{n(d.ai.reportedCalls)} llamadas con identificador del proveedor<br/>{n(d.ai.unreportedCalls)} reservas sin resultado confirmado</td><td data-label="Importe y cobertura">{d.ai.estimatedUsd===null?'Sin estimación disponible':`USD ${d.ai.estimatedUsd.toLocaleString('es-CO',{maximumFractionDigits:6})} estimados a tarifa guardada`}{d.ai.unpricedCalls||d.ai.unreportedCalls?' · total incompleto':''}<br/>{n(d.ai.callsMissingQuantities)} llamadas sin tokens completos<br/>Conciliado: {money(d.ai.reconciledMoney)}</td></tr>
        <tr><td>WhatsApp</td><td data-label="Uso del periodo">{n(d.whatsapp.messages)} mensajes · {n(d.whatsapp.delivered)} entregados<br/>{n(d.whatsapp.free)} gratuitos confirmados · {n(d.whatsapp.billable)} con cobro indicado</td><td data-label="Importe y cobertura">Conciliado: {money(d.whatsapp.money)}<br/>Estimación aún no conciliada: {money(d.whatsapp.estimatedMoney)}<br/>{n(d.whatsapp.pricingUnknown)} sin condición de cobro · {n(d.whatsapp.unreconciled)} sin conciliación</td></tr>
        <tr><td>n8n y operación</td><td data-label="Uso del periodo">{n(d.n8n.executions)} ejecuciones principales · {n(d.n8n.subexecutions)} subejecuciones · {n(d.n8n.failed)} con fallos</td><td data-label="Importe y cobertura">{d.n8n.allocationConfigured?d.n8n.money.length?money(d.n8n.money):'La regla cubre un intervalo mayor; no se prorratea automáticamente.':'Costo compartido sin regla de reparto configurada'}</td></tr>
      </tbody>
    </table></div>
    <p className={s.sub}>Un mensaje enviado o un webhook no prueba un cargo. Los importes conciliados conservan su moneda; no se suman monedas distintas. Las subejecuciones no se cuentan como otra llamada a IA cuando repiten la misma solicitud.</p>
    <p className={s.sub}>{n(d.n8n.dispatches)} intentos de despacho al motor. Son diagnóstico de transporte; no acreditan ejecuciones n8n ni consumo de IA.</p>
    {d.sharedRules.length?<details><summary>Reglas de reparto registradas</summary><ul>{d.sharedRules.map((r,i)=><li key={i}>{r.resource} · {r.ruleVersion} · {r.fromDay} a {r.toDay}: {r.description} ({r.currency} {n(r.amount)} para el intervalo completo){r.fullWindow===false?' · fuera del total de este periodo, sin prorrateo':null}</li>)}</ul></details>:null}
    {d.trace.length?<details><summary>Trazabilidad del consumo · hasta 50 solicitudes recientes</summary>
      <ul style={{paddingLeft:20}}>{d.trace.map(t=><li key={t.id} style={{marginBlock:12,overflowWrap:'anywhere'}}><details>
        <summary>{t.occurredAt} · {t.model??'Modelo desconocido'} · {t.estimatedUsd===null?'Sin precio':`USD ${t.estimatedUsd} estimados`}</summary>
        <dl>
          <dt>Trabajo / intento / versión</dt><dd>{t.jobId} / {t.attempt} / {t.assistantVersion}</dd>
          <dt>Negocio / cuenta</dt><dd>{t.clientId} / {t.channelAccountId}</dd>
          <dt>Conversación / mensaje recibido</dt><dd>{t.conversationId} / {t.inboundMessageId}</dd>
          <dt>Mensaje de respuesta</dt><dd>{t.messageIds.join(', ')||'Aún sin envío correlacionado'}</dd>
          <dt>Ejecución / ejecución padre</dt><dd>{t.executionId} / {t.parentExecutionId??'Principal'}</dd>
          <dt>Proveedor / solicitud / respuesta</dt><dd>{t.provider} / {t.requestId??'Sin dato'} / {t.responseId??'Sin dato'}</dd>
          <dt>Tokens entrada / salida / fuente</dt><dd>{t.inputTokens??'Desconocidos'} / {t.outputTokens??'Desconocidos'} / {t.quantitiesSource}</dd>
          <dt>Caché leída / escrita / razonamiento incluido en salida</dt><dd>{t.cachedInputTokens??'Sin dato'} / {t.cacheWriteInputTokens??'Sin dato'} / {t.reasoningOutputTokens??'Sin dato'}</dd>
          <dt>Modalidad servida / motivo de precio pendiente</dt><dd>{t.serviceTier} / {t.pricingReason??'Tarifa aplicable'}</dd>
          <dt>Consumo / tarifa guardada</dt><dd>{t.id} / {t.tariffVersion??'Sin tarifa aplicable'}</dd>
        </dl>
      </details></li>)}</ul>
    </details>:null}
    <p className={s.sub}>{d.commercialPlan.note}</p>
  </section>;
}
